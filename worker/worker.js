// memory. API — Cloudflare Worker + KV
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
  const a = new Uint8Array(8); crypto.getRandomValues(a);
  for (const n of a) s += CODE_CHARS[n % CODE_CHARS.length];
  return s;
}
const isDeveloped = (f) => !!f.developedAt || Date.now() >= f.developAt;
const COLORS = ["#111111","#ff5c8a","#ff8a3d","#f5b301","#34c759","#0a84ff","#7d5cff","#ff375f"];
const safeColor = (c, dflt) => COLORS.includes(c) ? c : (dflt || COLORS[0]);
function publicFilm(f, deviceId) {
  const dev = isDeveloped(f);
  const me = f.participants.find((p) => p.deviceId === deviceId);
  const counts = {};
  for (const ph of f.photos) counts[ph.deviceId] = (counts[ph.deviceId] || 0) + 1;
  return {
    ok: true, code: f.code, title: f.title, titleColor: safeColor(f.titleColor),
    filter: f.filter, gallery: f.gallery,
    maxPeople: f.maxPeople, shotsPerPerson: f.shotsPerPerson,
    createdAt: f.createdAt, developAt: f.developAt, developed: dev,
    isCreator: f.creatorId === deviceId, joined: !!me,
    joinClosed: !!f.joinClosed, allowUpload: f.allowUpload !== false,
    coverUrl: (me && f.hasCover) ? `/api/cover/${f.code}?d=${encodeURIComponent(deviceId)}` : null,
    myShots: counts[deviceId] || 0,
    participants: f.participants.map((p, i) => ({
      id: p.id || ("i" + i), name: p.name, color: safeColor(p.color),
      shots: counts[p.deviceId] || 0,
      isCreator: p.deviceId === f.creatorId, isMe: p.deviceId === deviceId,
    })),
    photoCount: f.photos.length,
    photos: f.photos.map((ph) => {
      const base = { id: ph.id, name: ph.name, color: safeColor(ph.color), ts: ph.ts, mine: ph.deviceId === deviceId };
      if (dev || f.gallery === "none") base.url = `/api/photo/${f.code}/${ph.id}?d=${encodeURIComponent(deviceId)}`;
      else if (f.gallery === "blur") base.thumb = ph.thumb || null;
      return base;
    }),
  };
}
async function loadFilm(env, code) {
  if (!/^[A-Z0-9]{6,8}$/.test(code || "")) return null;
  const raw = await env.MINNA.get("film:" + code, { cacheTtl: 30 });
  return raw ? JSON.parse(raw) : null;
}
const saveFilm = (env, f) => env.MINNA.put("film:" + f.code, JSON.stringify(f), { expirationTtl: TTL });
async function loadProfile(env, deviceId) {
  const raw = await env.MINNA.get("profile:" + deviceId, { cacheTtl: 30 });
  return raw ? JSON.parse(raw) : { name: "", color: COLORS[0], notifOn: true, analytics: true };
}
const saveProfile = (env, deviceId, pr) =>
  env.MINNA.put("profile:" + deviceId, JSON.stringify(pr), { expirationTtl: TTL });
async function addNotif(env, deviceId, type, text, code) {
  try {
    const pr = await loadProfile(env, deviceId);
    if (pr.notifOn === false) return;
    const raw = await env.MINNA.get("notif:" + deviceId, { cacheTtl: 30 });
    const list = raw ? JSON.parse(raw) : [];
    list.unshift({ id: crypto.randomUUID().slice(0, 8), ts: Date.now(), type, text, code: code || null, read: false });
    await env.MINNA.put("notif:" + deviceId, JSON.stringify(list.slice(0, 50)), { expirationTtl: TTL });
  } catch (e) { /* 通知失敗で本処理を止めない */ }
}
const notifyMany = (env, ids, type, text, code) =>
  Promise.all([...new Set(ids)].map((id) => addNotif(env, id, type, text, code)));
function ensureIds(f) {
  let dirty = false;
  for (const p of f.participants) if (!p.id) { p.id = crypto.randomUUID().slice(0, 8); dirty = true; }
  return dirty;
}
async function deletePhotoData(env, f, ph) {
  await env.MINNA.delete(`photo:${f.code}:${ph.id}`);
}


/* ---------- アプリ内コイン（現金購入なし） ---------- */
const jstDay = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
// 本家はフィルム価格が参加人数に応じて100円刻みで変わる（100〜7,500円）。
// Web版コインも人数×100（下限200・上限7,500）にする。
function filmCost(maxPeople) {
  return Math.min(7500, Math.max(200, Math.round(maxPeople) * 100));
}
async function loadWallet(env, deviceId) {
  const raw = await env.MINNA.get("coin:" + deviceId, { cacheTtl: 30 });
  let w = raw ? JSON.parse(raw) : null;
  let dirty = false;
  if (!w) {
    w = { balance: 200, history: [{ ts: Date.now(), delta: 200, reason: "初回ボーナス" }],
      lastLoginDay: null, streak: 0, daily: { day: null, photo: 0, join: 0, develop: 0 } };
    dirty = true;
  }
  if (!w.daily) { w.daily = { day: null, photo: 0, join: 0, develop: 0 }; dirty = true; }
  const today = jstDay();
  if (w.daily.day !== today) { w.daily = { day: today, photo: 0, join: 0, develop: 0 }; dirty = true; }
  if (w.lastLoginDay !== today) {
    const yesterday = new Date(Date.now() + 9 * 3600000 - 86400000).toISOString().slice(0, 10);
    w.streak = w.lastLoginDay === yesterday ? (w.streak || 1) + 1 : 1;
    w.lastLoginDay = today;
    const reward = Math.min(30, 19 + w.streak); // 1日目+20、連続で+1ずつ、最大+30
    w.balance += reward;
    w.history.unshift({ ts: Date.now(), delta: reward, reason: `毎日のログイン（${w.streak}日連続）` });
    dirty = true;
    w._loginReward = reward;
  }
  w.history = w.history.slice(0, 50);
  if (dirty) await saveWallet(env, deviceId, w);
  if (w._loginReward) { const r = w._loginReward; delete w._loginReward;
    await addNotif(env, deviceId, "coin", `毎日のログインで 🪙+${r} コイン`, null); }
  return w;
}
const saveWallet = (env, deviceId, w) =>
  env.MINNA.put("coin:" + deviceId, JSON.stringify(w), { expirationTtl: TTL });
async function grantCoins(env, deviceId, delta, reason, capKey, capPerDay) {
  const w = await loadWallet(env, deviceId);
  let actual = delta;
  if (capKey && capPerDay) {
    actual = Math.max(0, Math.min(delta, capPerDay - (w.daily[capKey] || 0)));
    w.daily[capKey] = (w.daily[capKey] || 0) + actual;
  }
  if (actual > 0) {
    w.balance += actual;
    w.history.unshift({ ts: Date.now(), delta: actual, reason });
    w.history = w.history.slice(0, 50);
  }
  await saveWallet(env, deviceId, w);
  if (actual > 0) await addNotif(env, deviceId, "coin", `${reason}で 🪙+${actual} コイン`, null);
  return w;
}
const publicWallet = (w) => ({ balance: w.balance, history: w.history });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      if (path === "/" || path === "/api/health") return json({ ok: true, app: "memory", version: "2.0.0" });

      if (path === "/api/wallet" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!deviceId) return err("端末IDが必要です");
        const w = await loadWallet(env, deviceId);
        return json({ ok: true, wallet: publicWallet(w) });
      }

      if (path === "/api/profile" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!deviceId) return err("端末IDが必要です");
        return json({ ok: true, profile: await loadProfile(env, deviceId) });
      }
      if (path === "/api/profile" && req.method === "POST") {
        const b = await req.json();
        if (!b.deviceId) return err("端末IDが必要です");
        const pr = await loadProfile(env, b.deviceId);
        if (typeof b.name === "string") pr.name = b.name.slice(0, 20);
        if (b.color) pr.color = safeColor(b.color, pr.color);
        if (typeof b.notifOn === "boolean") pr.notifOn = b.notifOn;
        if (typeof b.analytics === "boolean") pr.analytics = b.analytics;
        await saveProfile(env, b.deviceId, pr);
        return json({ ok: true, profile: pr });
      }
      if (path === "/api/notifications" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!deviceId) return err("端末IDが必要です");
        const raw = await env.MINNA.get("notif:" + deviceId, { cacheTtl: 30 });
        const list = raw ? JSON.parse(raw) : [];
        return json({ ok: true, notifications: list, unread: list.filter((n) => !n.read).length });
      }
      if (path === "/api/notifications/read" && req.method === "POST") {
        const b = await req.json();
        if (!b.deviceId) return err("端末IDが必要です");
        const raw = await env.MINNA.get("notif:" + b.deviceId, { cacheTtl: 30 });
        const list = raw ? JSON.parse(raw) : [];
        for (const n of list) n.read = true;
        await env.MINNA.put("notif:" + b.deviceId, JSON.stringify(list), { expirationTtl: TTL });
        return json({ ok: true, unread: 0 });
      }
      if (path === "/api/feedback" && req.method === "POST") {
        const b = await req.json();
        const text = String(b.text || "").trim().slice(0, 1000);
        if (!text) return err("内容を入れてね");
        await env.MINNA.put("feedback:" + Date.now() + ":" + crypto.randomUUID().slice(0, 6),
          JSON.stringify({ deviceId: b.deviceId || "", text, ts: Date.now() }), { expirationTtl: TTL });
        return json({ ok: true });
      }
      if (path === "/api/account/delete" && req.method === "POST") {
        const b = await req.json();
        if (!b.deviceId) return err("端末IDが必要です");
        for (const code of (Array.isArray(b.codes) ? b.codes.slice(0, 50) : [])) {
          const f = await loadFilm(env, String(code).toUpperCase());
          if (!f) continue;
          if (f.creatorId === b.deviceId) {
            for (const ph of f.photos) await deletePhotoData(env, f, ph);
            await env.MINNA.delete("cover:" + f.code);
            await env.MINNA.delete("film:" + f.code);
          } else if (f.participants.some((x) => x.deviceId === b.deviceId)) {
            for (const ph of f.photos.filter((x) => x.deviceId === b.deviceId)) await deletePhotoData(env, f, ph);
            f.photos = f.photos.filter((x) => x.deviceId !== b.deviceId);
            f.participants = f.participants.filter((x) => x.deviceId !== b.deviceId);
            await saveFilm(env, f);
          }
        }
        await env.MINNA.delete("coin:" + b.deviceId);
        await env.MINNA.delete("profile:" + b.deviceId);
        await env.MINNA.delete("notif:" + b.deviceId);
        return json({ ok: true });
      }
      const mCover = path.match(/^\/api\/cover\/([A-Z0-9]{6,8})$/);
      if (mCover && req.method === "GET") {
        const f = await loadFilm(env, mCover[1]);
        if (!f || !f.hasCover) return err("not found", 404);
        const deviceId = url.searchParams.get("d") || "";
        if (!f.participants.some((x) => x.deviceId === deviceId)) return err("参加者だけが見られます", 403);
        const data = await env.MINNA.get("cover:" + f.code);
        if (!data) return err("not found", 404);
        const bin = Uint8Array.from(atob(data.split(",")[1]), (c) => c.charCodeAt(0));
        return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600", ...CORS } });
      }

      if (path === "/api/films" && req.method === "POST") {
        const b = await req.json();
        if (!b.deviceId || !b.title) return err("タイトルと端末IDが必要です");
        const now = Date.now();
        const maxPeople = Math.min(100, Math.max(2, Number(b.maxPeople) || 10));
        const shotsPerPerson = Math.min(100, Math.max(1, Number(b.shotsPerPerson) || 10));
        const developAt = Math.max(now + 60 * 1000, Number(b.developAt) || now + 86400000);
        const cost = filmCost(maxPeople);
        const wallet = await loadWallet(env, b.deviceId);
        if (wallet.balance < cost) {
          return json({ ok: false, error: `コインが足りません（必要 ${cost} / 残高 ${wallet.balance}）`,
            need: cost, balance: wallet.balance }, 402);
        }
        let code = makeCode();
        for (let i = 0; i < 5 && (await loadFilm(env, code)); i++) code = makeCode();
        const film = {
          code, title: String(b.title).slice(0, 40), titleColor: safeColor(b.titleColor),
          creatorId: b.deviceId,
          maxPeople, shotsPerPerson, developAt,
          filter: ["standard","retro","mono","warm","cool","fade"].includes(b.filter) ? b.filter : "retro",
          gallery: ["lock","blur","none"].includes(b.gallery) ? b.gallery : "lock",
          allowUpload: b.allowUpload !== false, joinClosed: false, hasCover: false,
          createdAt: now, developedAt: null, joinRewardCount: 0, developRewarded: false, developNotified: false,
          participants: [{ id: crypto.randomUUID().slice(0, 8), deviceId: b.deviceId,
            name: String(b.name || "名無し").slice(0, 20), color: safeColor(b.color), joinedAt: now }],
          photos: [],
        };
        if (typeof b.coverDataUrl === "string" && b.coverDataUrl.startsWith("data:image/jpeg;base64,")
            && b.coverDataUrl.length < 600000) {
          await env.MINNA.put("cover:" + code, b.coverDataUrl, { expirationTtl: TTL });
          film.hasCover = true;
        }
        await saveFilm(env, film);
        // 作成が成功してから減算する（失敗時は減らさない）
        wallet.balance -= cost;
        wallet.history.unshift({ ts: now, delta: -cost, reason: `フィルム作成「${film.title}」` });
        wallet.history = wallet.history.slice(0, 50);
        await saveWallet(env, b.deviceId, wallet);
        return json({ ...publicFilm(film, b.deviceId), coinCost: cost, wallet: publicWallet(wallet) });
      }

      const mFilm = path.match(/^\/api\/films\/([A-Z0-9]{6,8})$/);
      if (mFilm && req.method === "GET") {
        const f = await loadFilm(env, mFilm[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        // 期間終了で現像された場合も作成者に報酬（1回だけ）
        if (isDeveloped(f) && !f.developRewarded) {
          f.developRewarded = true;
          await saveFilm(env, f);
          await grantCoins(env, f.creatorId, 30, `現像完了「${f.title}」`, "develop", 60);
        }
        if (isDeveloped(f) && !f.developNotified) {
          f.developNotified = true;
          await saveFilm(env, f);
          await notifyMany(env, f.participants.map((x) => x.deviceId),
            "develop", `「${f.title}」が現像されたよ`, f.code);
        }
        return json(publicFilm(f, url.searchParams.get("d") || ""));
      }

      const mAct = path.match(/^\/api\/films\/([A-Z0-9]{6,8})\/(join|photos|develop|extend|close|leave|remove|delete|update|deletePhoto)$/);
      if (mAct && req.method === "POST") {
        const f = await loadFilm(env, mAct[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        const b = await req.json();
        if (!b.deviceId) return err("端末IDが必要です");
        const action = mAct[2];

        if (action === "join") {
          ensureIds(f);
          if (!f.participants.some((p) => p.deviceId === b.deviceId)) {
            if (f.joinClosed) return err("このフィルムは参加を締め切っています", 403);
            if (isDeveloped(f)) return err("もう現像済みのフィルムです");
            if (f.participants.length >= f.maxPeople) return err("このフィルムは満員です");
            const name = String(b.name || "名無し").slice(0, 20);
            f.participants.push({ id: crypto.randomUUID().slice(0, 8), deviceId: b.deviceId,
              name, color: safeColor(b.color), joinedAt: Date.now() });
            const reward = b.deviceId !== f.creatorId && (f.joinRewardCount || 0) < 10;
            if (reward) f.joinRewardCount = (f.joinRewardCount || 0) + 1;
            await saveFilm(env, f);
            if (reward) await grantCoins(env, f.creatorId, 10, `友達が参加「${f.title}」`, "join", 50);
            await addNotif(env, f.creatorId, "join", `${name} が「${f.title}」に参加したよ`, f.code);
          } else {
            const me = f.participants.find((p) => p.deviceId === b.deviceId);
            if (b.name) me.name = String(b.name).slice(0, 20);
            if (b.color) me.color = safeColor(b.color, me.color);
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
          if (b.source === "upload" && f.allowUpload === false) return err("このフィルムはカメラロールからの追加が禁止されています", 403);
          if (!b.dataUrl || !String(b.dataUrl).startsWith("data:image/jpeg;base64,")) return err("写真データが不正です");
          if (b.dataUrl.length > 2800000) return err("写真が大きすぎます");
          const id = crypto.randomUUID().slice(0, 12);
          await env.MINNA.put(`photo:${f.code}:${id}`, b.dataUrl, { expirationTtl: TTL });
          f.photos.push({ id, deviceId: b.deviceId, name: me.name, color: safeColor(me.color), ts: Date.now(),
            thumb: (typeof b.thumb === "string" && b.thumb.length < 20000) ? b.thumb : null });
          await saveFilm(env, f);
          const w = await grantCoins(env, b.deviceId, 2, "撮影", "photo", 20);
          await notifyMany(env, f.participants.filter((x) => x.deviceId !== b.deviceId).map((x) => x.deviceId),
            "photo", `${me.name} が「${f.title}」で撮影したよ`, f.code);
          return json({ ...publicFilm(f, b.deviceId), wallet: publicWallet(w) });
        }

        if (action === "develop" || action === "extend" || action === "close" ||
            action === "remove" || action === "delete" || action === "update") {
          if (f.creatorId !== b.deviceId) return err("作成者だけができる操作です", 403);
          if (action === "develop") {
            f.developedAt = Date.now();
            const reward = !f.developRewarded;
            f.developRewarded = true; f.developNotified = true;
            await saveFilm(env, f);
            const w = reward
              ? await grantCoins(env, f.creatorId, 30, `現像完了「${f.title}」`, "develop", 60)
              : await loadWallet(env, b.deviceId);
            await notifyMany(env, f.participants.filter((x) => x.deviceId !== b.deviceId).map((x) => x.deviceId),
              "develop", `「${f.title}」が現像されたよ`, f.code);
            return json({ ...publicFilm(f, b.deviceId), wallet: publicWallet(w) });
          }
          if (action === "extend") {
            if (isDeveloped(f)) return err("現像済みなので延長できません");
            f.developAt = Math.max(f.developAt, Date.now()) + Math.min(365, Math.max(1, Number(b.days) || 1)) * 86400000;
            await saveFilm(env, f);
            await notifyMany(env, f.participants.filter((x) => x.deviceId !== b.deviceId).map((x) => x.deviceId),
              "extend", `「${f.title}」の現像が延びたよ`, f.code);
            return json(publicFilm(f, b.deviceId));
          }
          if (action === "close") {
            f.joinClosed = !!b.closed;
            await saveFilm(env, f);
            return json(publicFilm(f, b.deviceId));
          }
          if (action === "remove") {
            ensureIds(f);
            const target = f.participants.find((x) => x.id === b.participantId);
            if (!target) return err("参加者が見つかりません", 404);
            if (target.deviceId === f.creatorId) return err("作成者は削除できません");
            for (const ph of f.photos.filter((x) => x.deviceId === target.deviceId)) await deletePhotoData(env, f, ph);
            f.photos = f.photos.filter((x) => x.deviceId !== target.deviceId);
            f.participants = f.participants.filter((x) => x.deviceId !== target.deviceId);
            await saveFilm(env, f);
            await addNotif(env, target.deviceId, "remove", `「${f.title}」から外されました`, f.code);
            return json(publicFilm(f, b.deviceId));
          }
          if (action === "delete") {
            const others = f.participants.filter((x) => x.deviceId !== b.deviceId).map((x) => x.deviceId);
            for (const ph of f.photos) await deletePhotoData(env, f, ph);
            await env.MINNA.delete("cover:" + f.code);
            await env.MINNA.delete("film:" + f.code);
            await notifyMany(env, others, "delete", `「${f.title}」が削除されました`, null);
            return json({ ok: true, deleted: true, code: f.code });
          }
          // update
          if (typeof b.title === "string" && b.title.trim()) f.title = b.title.trim().slice(0, 40);
          if (b.titleColor) f.titleColor = safeColor(b.titleColor, f.titleColor);
          if (["lock","blur","none"].includes(b.gallery)) f.gallery = b.gallery;
          if (typeof b.allowUpload === "boolean") f.allowUpload = b.allowUpload;
          if (typeof b.coverDataUrl === "string" && b.coverDataUrl.startsWith("data:image/jpeg;base64,")
              && b.coverDataUrl.length < 600000) {
            await env.MINNA.put("cover:" + f.code, b.coverDataUrl, { expirationTtl: TTL });
            f.hasCover = true;
          }
          if (b.removeCover) { await env.MINNA.delete("cover:" + f.code); f.hasCover = false; }
          await saveFilm(env, f);
          return json(publicFilm(f, b.deviceId));
        }

        if (action === "leave") {
          if (f.creatorId === b.deviceId) return err("作成者は退出できません。フィルムを削除してね");
          const me = f.participants.find((x) => x.deviceId === b.deviceId);
          if (!me) return err("参加していません", 403);
          for (const ph of f.photos.filter((x) => x.deviceId === b.deviceId)) await deletePhotoData(env, f, ph);
          f.photos = f.photos.filter((x) => x.deviceId !== b.deviceId);
          f.participants = f.participants.filter((x) => x.deviceId !== b.deviceId);
          await saveFilm(env, f);
          await addNotif(env, f.creatorId, "leave", `${me.name} が「${f.title}」から退出したよ`, f.code);
          return json({ ok: true, left: true, code: f.code });
        }

        if (action === "deletePhoto") {
          const ph = f.photos.find((x) => x.id === b.photoId);
          if (!ph) return err("写真が見つかりません", 404);
          if (ph.deviceId !== b.deviceId && f.creatorId !== b.deviceId)
            return err("自分の写真だけ削除できます", 403);
          await deletePhotoData(env, f, ph);
          f.photos = f.photos.filter((x) => x.id !== ph.id);
          await saveFilm(env, f);
          return json(publicFilm(f, b.deviceId));
        }
      }

      const mPhoto = path.match(/^\/api\/photo\/([A-Z0-9]{6,8})\/([a-z0-9-]{6,20})$/);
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
