// みんなフィルム API — Cloudflare Worker + KV
// 現像前はサーバー側で写真データを返さない（lock: なし / blur: 極小サムネのみ / none: 表示可）
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const TTL = 60 * 60 * 24 * 180; // 180日で自動削除
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
const err = (msg, status = 400) => json({ ok: false, error: msg }, status);
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function makeCode() {
  let s = "";
  const a = new Uint8Array(6); crypto.getRandomValues(a);
  for (const n of a) s += CODE_CHARS[n % CODE_CHARS.length];
  return s;
}
const isDeveloped = (f) => !!f.developedAt || Date.now() >= f.developAt;
function publicFilm(f, deviceId) {
  const dev = isDeveloped(f);
  const me = f.participants.find((p) => p.deviceId === deviceId);
  const counts = {};
  for (const ph of f.photos) counts[ph.deviceId] = (counts[ph.deviceId] || 0) + 1;
  return {
    ok: true, code: f.code, title: f.title, filter: f.filter, gallery: f.gallery,
    maxPeople: f.maxPeople, shotsPerPerson: f.shotsPerPerson,
    createdAt: f.createdAt, developAt: f.developAt, developed: dev,
    isCreator: f.creatorId === deviceId, joined: !!me,
    myShots: counts[deviceId] || 0,
    participants: f.participants.map((p) => ({ name: p.name, shots: counts[p.deviceId] || 0, isCreator: p.deviceId === f.creatorId })),
    photoCount: f.photos.length,
    photos: f.photos.map((ph) => {
      const base = { id: ph.id, name: ph.name, ts: ph.ts };
      if (dev || f.gallery === "none") base.url = `/api/photo/${f.code}/${ph.id}?d=${encodeURIComponent(deviceId)}`;
      else if (f.gallery === "blur") base.thumb = ph.thumb || null;
      return base;
    }),
  };
}
async function loadFilm(env, code) {
  if (!/^[A-Z0-9]{6}$/.test(code || "")) return null;
  const raw = await env.MINNA.get("film:" + code);
  return raw ? JSON.parse(raw) : null;
}
const saveFilm = (env, f) => env.MINNA.put("film:" + f.code, JSON.stringify(f), { expirationTtl: TTL });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      if (path === "/" || path === "/api/health") return json({ ok: true, app: "minna-film", version: "1.0.0" });

      if (path === "/api/films" && req.method === "POST") {
        const b = await req.json();
        if (!b.deviceId || !b.title) return err("タイトルと端末IDが必要です");
        let code = makeCode();
        for (let i = 0; i < 5 && (await loadFilm(env, code)); i++) code = makeCode();
        const now = Date.now();
        const film = {
          code, title: String(b.title).slice(0, 40),
          creatorId: b.deviceId,
          maxPeople: Math.min(100, Math.max(2, Number(b.maxPeople) || 10)),
          shotsPerPerson: Math.min(100, Math.max(1, Number(b.shotsPerPerson) || 10)),
          developAt: Math.max(now + 60 * 1000, Number(b.developAt) || now + 86400000),
          filter: ["standard","retro","mono","warm","cool","fade"].includes(b.filter) ? b.filter : "retro",
          gallery: ["lock","blur","none"].includes(b.gallery) ? b.gallery : "lock",
          createdAt: now, developedAt: null,
          participants: [{ deviceId: b.deviceId, name: String(b.name || "名無し").slice(0, 20), joinedAt: now }],
          photos: [],
        };
        await saveFilm(env, film);
        return json(publicFilm(film, b.deviceId));
      }

      const mFilm = path.match(/^\/api\/films\/([A-Z0-9]{6})$/);
      if (mFilm && req.method === "GET") {
        const f = await loadFilm(env, mFilm[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        return json(publicFilm(f, url.searchParams.get("d") || ""));
      }

      const mAct = path.match(/^\/api\/films\/([A-Z0-9]{6})\/(join|photos|develop|extend)$/);
      if (mAct && req.method === "POST") {
        const f = await loadFilm(env, mAct[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        const b = await req.json();
        if (!b.deviceId) return err("端末IDが必要です");
        const action = mAct[2];

        if (action === "join") {
          if (!f.participants.some((p) => p.deviceId === b.deviceId)) {
            if (f.participants.length >= f.maxPeople) return err("このフィルムは満員です");
            f.participants.push({ deviceId: b.deviceId, name: String(b.name || "名無し").slice(0, 20), joinedAt: Date.now() });
            await saveFilm(env, f);
          } else if (b.name) {
            f.participants.find((p) => p.deviceId === b.deviceId).name = String(b.name).slice(0, 20);
            await saveFilm(env, f);
          }
          return json(publicFilm(f, b.deviceId));
        }

        if (action === "photos") {
          const me = f.participants.find((p) => p.deviceId === b.deviceId);
          if (!me) return err("先にフィルムに参加してね", 403);
          if (isDeveloped(f)) return err("もう現像済みなので撮れません");
          const mine = f.photos.filter((p) => p.deviceId === b.deviceId).length;
          if (mine >= f.shotsPerPerson) return err("撮影枚数の上限に達しました");
          if (!b.dataUrl || !String(b.dataUrl).startsWith("data:image/jpeg;base64,")) return err("写真データが不正です");
          if (b.dataUrl.length > 2800000) return err("写真が大きすぎます");
          const id = crypto.randomUUID().slice(0, 12);
          await env.MINNA.put(`photo:${f.code}:${id}`, b.dataUrl, { expirationTtl: TTL });
          f.photos.push({ id, deviceId: b.deviceId, name: me.name, ts: Date.now(),
            thumb: (typeof b.thumb === "string" && b.thumb.length < 20000) ? b.thumb : null });
          await saveFilm(env, f);
          return json(publicFilm(f, b.deviceId));
        }

        if (action === "develop" || action === "extend") {
          if (f.creatorId !== b.deviceId) return err("作成者だけができる操作です", 403);
          if (action === "develop") f.developedAt = Date.now();
          else {
            if (isDeveloped(f)) return err("現像済みなので延長できません");
            f.developAt = Math.max(f.developAt, Date.now()) + Math.min(30, Math.max(1, Number(b.days) || 1)) * 86400000;
          }
          await saveFilm(env, f);
          return json(publicFilm(f, b.deviceId));
        }
      }

      const mPhoto = path.match(/^\/api\/photo\/([A-Z0-9]{6})\/([a-z0-9-]{6,20})$/);
      if (mPhoto && req.method === "GET") {
        const f = await loadFilm(env, mPhoto[1]);
        if (!f) return err("not found", 404);
        const deviceId = url.searchParams.get("d") || "";
        if (!f.participants.some((p) => p.deviceId === deviceId)) return err("参加者だけが見られます", 403);
        if (!isDeveloped(f) && f.gallery !== "none") return err("現像まで見られません", 403);
        const data = await env.MINNA.get(`photo:${f.code}:${mPhoto[2]}`);
        if (!data) return err("not found", 404);
        const bin = Uint8Array.from(atob(data.split(",")[1]), (c) => c.charCodeAt(0));
        return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600", ...CORS } });
      }

      return err("not found", 404);
    } catch (e) {
      return err("サーバーエラー: " + (e && e.message ? e.message : e), 500);
    }
  },
};
