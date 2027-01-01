// memory. API — Cloudflare Worker + KV
// 現像前はサーバー側で写真データを返さない（lock: なし / blur: 極小サムネのみ / none: 表示可）
const ALLOWED_ORIGINS = ["https://ryoya0320.github.io"];
let CORS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGINS[0],
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Vary": "Origin",
};
function corsFor(req) {
  const o = req.headers.get("Origin") || "";
  const ok = ALLOWED_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  return { ...CORS, "Access-Control-Allow-Origin": ok ? o : ALLOWED_ORIGINS[0] };
}
const validDevice = (d) => typeof d === "string" && /^[A-Za-z0-9-]{8,64}$/.test(d);
const cleanText = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
async function readJson(req) {
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > 3500000) throw Object.assign(new Error("データが大きすぎます"), { status: 413 });
  let text;
  try { text = await req.text(); }
  catch { throw Object.assign(new Error("リクエストが不正です"), { status: 400 }); }
  if (text.length > 3500000) throw Object.assign(new Error("データが大きすぎます"), { status: 413 });
  let data;
  try { data = JSON.parse(text); }
  catch { throw Object.assign(new Error("リクエストが不正です"), { status: 400 }); }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Object.assign(new Error("リクエストが不正です"), { status: 400 });
  return data;
}
const isJpegDataUrl = (v, maxLen) =>
  typeof v === "string" && v.length < maxLen &&
  /^data:image\/jpeg;base64,\/9j\//.test(v);
const TTL = 60 * 60 * 24 * 180; // 180日で自動削除
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", ...CORS } });
const err = (msg, status = 400) => json({ ok: false, error: msg }, status);
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function makeCode() {
  let s = "";
  const a = new Uint8Array(8); crypto.getRandomValues(a);
  for (const n of a) s += CODE_CHARS[n % CODE_CHARS.length];
  return s;
}
const isDeveloped = (f) => !!f.developedAt || Date.now() >= f.developAt;
function jstDayKey(ts) { return new Date(ts + 9 * 3600000).toISOString().slice(0, 10); }
const COLORS = ["#111111","#ff5c8a","#ff8a3d","#f5b301","#34c759","#0a84ff","#7d5cff","#ff375f"];
const safeColor = (c, dflt) => COLORS.includes(c) ? c : (dflt || COLORS[0]);
function publicFilm(f, deviceId) {
  const dev = isDeveloped(f);
  const me = f.participants.find((p) => p.deviceId === deviceId);
  const counts = {};
  for (const ph of f.photos) counts[ph.deviceId] = (counts[ph.deviceId] || 0) + 1;
  return {
    ok: true, code: f.code, title: f.title, titleColor: safeColor(f.titleColor),
    filter: f.filter, gallery: f.gallery, viewPerm: f.viewPerm || "all",
    maxPeople: f.maxPeople, shotsPerPerson: f.shotsPerPerson,
    dailyLimit: f.dailyLimit || null,
    myTodayShots: f.photos.filter((ph) => ph.deviceId === deviceId && jstDayKey(ph.ts) === jstDayKey(Date.now())).length,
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
      const canView = !!me && (f.viewPerm !== "owner" || f.creatorId === deviceId);
      if (canView && (dev || f.gallery === "none")) base.url = `/api/photo/${f.code}/${ph.id}?d=${encodeURIComponent(deviceId)}`;
      else if (canView && f.gallery === "blur" && !dev) base.thumb = ph.thumb || null;
      return base;
    }),
  };
}
async function loadFilm(env, code) {
  if (!/^[A-Z0-9]{6,8}$/.test(code || "")) return null;
  const raw = await env.MINNA.get("film:" + code, { cacheTtl: 30 });
  if (!raw) return null;
  let f;
  try { f = JSON.parse(raw); } catch { return null; }
  if (!f || typeof f !== "object") return null;
  if (!Array.isArray(f.participants)) f.participants = [];
  if (!Array.isArray(f.photos)) f.photos = [];
  let dirty = false;
  for (const p of f.participants) if (!p.id) { p.id = crypto.randomUUID().slice(0, 8); dirty = true; }
  if (dirty) { try { await saveFilm(env, f); } catch (e) {} }
  return f;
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
// 本家仕様（2027-01-01 画面録画で確認）：料金は参加人数と1人あたり枚数の組み合わせ。
// 人数分：5人まで0、10人200、20人500、30人900、40人1,400、50人2,000、60人2,700、100人6,500
//   → 0.5p^2+15p を100刻み切り下げ（p<=5 は0）
// 枚数分：10枚まで0、20枚200、100枚1,000、365枚3,600、500枚5,000
//   → 枚数×10を100刻み切り下げ（10枚以下は0）
function peopleCost(p) { p = Math.round(p); return p <= 5 ? 0 : Math.floor((0.5 * p * p + 15 * p) / 100) * 100; }
function shotsCost(s) { s = Math.round(s); return s <= 10 ? 0 : Math.floor(s * 10 / 100) * 100; }
function filmCost(shotsPerPerson, maxPeople) {
  return shotsCost(shotsPerPerson) + peopleCost(maxPeople || 2);
}
// パッケージ価格（本家スクショで確定。設定が一致する場合のみ適用）
const PACKAGES = {
  trip:       { people: 5,   shots: 20,  dailyLimit: 5,    price: 200 },
  friends:    { people: 5,   shots: 50,  dailyLimit: 3,    price: 500 },
  graduation: { people: 20,  shots: 10,  dailyLimit: null, price: 600 },
  couple:     { people: 2,   shots: 365, dailyLimit: 1,    price: 3600 },
  wedding:    { people: 100, shots: 5,   dailyLimit: null, price: 6500 },
};
function packageCost(packageId, shotsPerPerson, maxPeople, dailyLimit) {
  const pk = PACKAGES[packageId];
  if (!pk) return null;
  if (pk.people !== maxPeople || pk.shots !== shotsPerPerson || pk.dailyLimit !== dailyLimit) return null;
  return pk.price;
}
const FILTER_IDS = ["none","portra400","pro400h","800t","ektar100","superia400","trix400","ultramax400","c200","hp5plus",
  "standard","retro","mono","warm","cool","fade"];
async function loadWallet(env, deviceId) {
  const raw = await env.MINNA.get("coin:" + deviceId, { cacheTtl: 30 });
  let w = null;
  try { w = raw ? JSON.parse(raw) : null; } catch { w = null; }
  let dirty = false;
  if (!w || typeof w !== "object") {
    // アカウント削除済みIDでは初回ボーナスを再付与しない（墓標）
    const tomb = await env.MINNA.get("deleted:" + deviceId, { cacheTtl: 30 });
    w = tomb
      ? { balance: 0, history: [], lastLoginDay: jstDay(), streak: 0,
          daily: { day: jstDay(), photo: 0, join: 0, develop: 0 }, deleted: true }
      : { balance: 200, history: [{ ts: Date.now(), delta: 200, reason: "初回ボーナス" }],
          lastLoginDay: null, streak: 0, daily: { day: null, photo: 0, join: 0, develop: 0 } };
    dirty = true;
  }
  if (typeof w.balance !== "number" || !isFinite(w.balance)) { w.balance = 0; dirty = true; }
  if (!Array.isArray(w.history)) { w.history = []; dirty = true; }
  if (w._loginReward) { delete w._loginReward; dirty = true; }
  if (!w.daily) { w.daily = { day: null, photo: 0, join: 0, develop: 0 }; dirty = true; }
  const today = jstDay();
  let loginReward = 0;
  if (w.daily.day !== today) { w.daily = { day: today, photo: 0, join: 0, develop: 0 }; dirty = true; }
  if (w.lastLoginDay !== today) {
    const yesterday = new Date(Date.now() + 9 * 3600000 - 86400000).toISOString().slice(0, 10);
    w.streak = w.lastLoginDay === yesterday ? (w.streak || 1) + 1 : 1;
    w.lastLoginDay = today;
    const reward = Math.min(30, 19 + w.streak); // 1日目+20、連続で+1ずつ、最大+30
    w.balance += reward;
    w.history.unshift({ ts: Date.now(), delta: reward, reason: `毎日のログイン（${w.streak}日連続）` });
    dirty = true;
    loginReward = reward;
  }
  w.history = w.history.slice(0, 50);
  if (dirty) await saveWallet(env, deviceId, w);
  if (loginReward) await addNotif(env, deviceId, "coin", `毎日のログインで +${loginReward}コイン`, null);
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
  if (actual > 0) await addNotif(env, deviceId, "coin", `${reason}で +${actual}コイン`, null);
  return w;
}
const publicWallet = (w) => ({ balance: w.balance, history: w.history });

/* ---------- おみくじ ---------- */
const OMIKUJI_DEFAULT = [
  { key: "daikichi", label: "大吉", coins: 50, weight: 3, msg: "最高の一日。いい写真が撮れる予感！" },
  { key: "chukichi", label: "中吉", coins: 30, weight: 10, msg: "かなりいい運勢。シャッターチャンスを逃さないで" },
  { key: "shokichi", label: "小吉", coins: 20, weight: 20, msg: "小さな幸せが見つかる日" },
  { key: "kichi", label: "吉", coins: 10, weight: 32, msg: "穏やかにいい一日になりそう" },
  { key: "suekichi", label: "末吉", coins: 5, weight: 25, msg: "これから運気が上がっていくよ" },
  { key: "kyo", label: "凶", coins: 0, weight: 10, msg: "今日は無理せず、明日に期待しよう" },
];
async function loadOmikujiConfig(env) {
  try {
    const raw = await env.MINNA.get("config:omikuji", { cacheTtl: 30 });
    if (raw) {
      const cfg = JSON.parse(raw);
      if (Array.isArray(cfg) && cfg.length) {
        const clean = cfg.filter((c) => c && typeof c === "object").map((c) => ({
          key: cleanText(c.key, 20) || "prize", label: cleanText(c.label, 10) || "吉",
          coins: Math.max(0, Math.min(1000, Math.round(Number(c.coins) || 0))),
          weight: Math.max(0, Math.min(1000, Number(c.weight) || 0)),
          msg: cleanText(c.msg, 80) }));
        if (clean.length && clean.reduce((a, c) => a + c.weight, 0) > 0) return clean;
      }
    }
  } catch (e) {}
  return OMIKUJI_DEFAULT;
}


/* ---------- アカウント（ID＋パスワード、メール不要） ----------
   アカウントの正体は作成時の端末ID（canonical deviceId）。
   残高・フィルム・通知・問い合わせ・プロフィールは従来通りそのIDに紐づくため、
   アカウント作成で今のゲストデータがそのまま引き継がれ、別端末ログインでも同じものが見える。
   パスワードはPBKDF2-SHA256＋ソルト、セッショントークンはハッシュ化して保存する。 */
const PBKDF2_ITER = 60000;
const SESSION_TTL = 60 * 60 * 24 * 90; // 90日
const validUserId = (v) => typeof v === "string" && /^[A-Za-z0-9_.-]{3,20}$/.test(v);
const RESERVED_IDS = ["admin","memory","system","support","official","root","null","undefined"];
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const unb64url = (str) => Uint8Array.from(atob(String(str).replace(/-/g,"+").replace(/_/g,"/")), (c) => c.charCodeAt(0));
async function pbkdf2Hex(password, saltB64, iter) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64url(saltB64), iterations: iter }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function makePasswordRecord(password) {
  const salt = new Uint8Array(16); crypto.getRandomValues(salt);
  const saltB64 = b64url(salt);
  return { salt: saltB64, hash: await pbkdf2Hex(password, saltB64, PBKDF2_ITER), iter: PBKDF2_ITER };
}
function timingSafeEqual(a, b) {
  let diff = String(a).length ^ String(b).length;
  for (let i = 0; i < Math.min(String(a).length, String(b).length); i++)
    diff |= String(a).charCodeAt(i) ^ String(b).charCodeAt(i);
  return diff === 0;
}
async function readFresh(env, key) {
  const raw = await env.MINNA.get(key, { cacheTtl: 30 }); // 認証系は最小キャッシュで読む
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
/* 認証状態（アカウント・失敗回数・ロック・セッション）はDurable Objectで強整合に管理する。
   KVは結果整合性のため、ロックやセッション無効化が最大60秒遅れてしまうため。 */
async function authDO(env, lower, op, payload = {}) {
  const stub = env.AUTH.get(env.AUTH.idFromName(lower));
  const res = await stub.fetch("https://auth.internal/", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op, ...payload }) });
  return res.json();
}
const loadAccount = async (env, lower) => (await authDO(env, lower, "get")).account || null;
// KV側は管理画面の一覧表示用ミラー（認証の正はDO）
const saveAccountMirror = (env, acct) =>
  env.MINNA.put("account:" + acct.userId.toLowerCase(),
    JSON.stringify({ userId: acct.userId, deviceId: acct.deviceId, createdAt: acct.createdAt }));
async function issueSession(env, acct) {
  const raw = new Uint8Array(32); crypto.getRandomValues(raw);
  const token = acct.userId.toLowerCase() + "~" + b64url(raw);
  const th = await sha256Hex(token);
  await authDO(env, acct.userId.toLowerCase(), "sessionCreate",
    { tokenHash: th, exp: Date.now() + SESSION_TTL * 1000 });
  return token;
}
async function authFromRequest(env, req, bodyToken) {
  const header = req.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : (typeof bodyToken === "string" ? bodyToken : "");
  if (!token || token.length > 200 || !token.includes("~")) return null;
  const lower = token.slice(0, token.indexOf("~"));
  if (!validUserId(lower)) return null;
  const th = await sha256Hex(token);
  const r = await authDO(env, lower, "sessionCheck", { tokenHash: th });
  if (!r.ok || !r.account) return null;
  return { token, tokenHash: th, userId: r.account.userId, deviceId: r.account.deviceId };
}
async function userFilmCodes(env, deviceId) {
  const idx = await readRaw(env, "userfilms:" + deviceId);
  return Array.isArray(idx) ? idx.filter((c) => /^[A-Z0-9]{6,8}$/.test(c)).slice(0, 100) : [];
}
async function addUserFilm(env, deviceId, code) {
  try {
    const idx = await userFilmCodes(env, deviceId);
    if (!idx.includes(code)) {
      idx.unshift(code);
      await env.MINNA.put("userfilms:" + deviceId, JSON.stringify(idx.slice(0, 100)), { expirationTtl: TTL });
    }
  } catch (e) {}
}
async function removeUserFilm(env, deviceId, code) {
  try {
    const idx = await userFilmCodes(env, deviceId);
    if (idx.includes(code))
      await env.MINNA.put("userfilms:" + deviceId, JSON.stringify(idx.filter((c) => c !== code)), { expirationTtl: TTL });
  } catch (e) {}
}
async function syncUserFilms(env, deviceId, codes) {
  // クライアントが知っているコードのうち、実際に参加しているものだけ索引に入れる（既存データの移行用）
  if (Array.isArray(codes)) {
    for (const raw of codes.slice(0, 100)) {
      const code = String(raw || "").toUpperCase();
      if (!/^[A-Z0-9]{6,8}$/.test(code)) continue;
      const f = await loadFilm(env, code);
      if (f && f.participants.some((x) => x.deviceId === deviceId)) await addUserFilm(env, deviceId, code);
    }
  }
  return userFilmCodes(env, deviceId);
}
async function accountPayload(env, acct, token) {
  const w = await loadWallet(env, acct.deviceId);
  const profile = await loadProfile(env, acct.deviceId);
  const codes = await userFilmCodes(env, acct.deviceId);
  return { ok: true, token, userId: acct.userId, deviceId: acct.deviceId,
    wallet: publicWallet(w), profile, codes };
}

/* ---------- 管理者 ---------- */
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function checkAdmin(env, code) {
  if (!env.ADMIN_CODE_HASH || typeof code !== "string" || !code) return false;
  const h = await sha256Hex(code);
  let diff = h.length ^ env.ADMIN_CODE_HASH.length;
  for (let i = 0; i < Math.min(h.length, env.ADMIN_CODE_HASH.length); i++)
    diff |= h.charCodeAt(i) ^ env.ADMIN_CODE_HASH.charCodeAt(i);
  return diff === 0;
}
async function listKeys(env, prefix, cap = 200) {
  const out = []; let cursor;
  while (out.length < cap) {
    const r = await env.MINNA.list({ prefix, cursor, limit: Math.min(1000, cap - out.length) });
    out.push(...r.keys.map((k) => k.name));
    if (r.list_complete || !r.cursor) break;
    cursor = r.cursor;
  }
  return out;
}
async function readRaw(env, key) {
  const raw = await env.MINNA.get(key, { cacheTtl: 30 });
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// フィルター選択のサンプル写真（生成画像を576×768 JPEGに最適化）。GitHub pushがバイナリ不可のためWorkerから配信
const FILTER_SAMPLE = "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";

// ホーム画面用アイコン（黒地に白セリフ「m.」）。GitHub pushがバイナリ不可のためWorkerから配信
const ICONS = {
  "/icon-180.png": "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",
  "/icon-192.png": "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",
  "/icon-512.png": "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAgGUlEQVR4nO3de3BU5fnA8ffsOZsLSwgBYoAgtRiwgaBSUG5qp5a2jPU2HQu2WqxasXQ6tuB0arXT0amXKlOcTmtb68iAVlGrtTNq0SIYGeUSEPBCUJRLgARIgQRy3z2X3x/PL2dWbibs7ns2e76fP5wQd/c9z2b3ed73Pe95j1IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABArxlBHwD6MMPo0efH87xMH4kePYk3Z4JFGFAA0COS+yKRiGEYhmG4ruu6bg+TXSQSiUQiSikvSWYPNzUSrNFNKeV5Xg/jNQxD3iWllDwly4NFmFEAcEp+LnMc51RZzDRNy7JM05RHWpbluq483nGcRCLhOM5Jn2hZVs+zqgaS6yORiBz5qR5mmmY0GjVNUx5smqbUQsdxbNtOJBInhmMYhmmaWRUsICgAZ8IwDM/zejgBooccT1ryiySs45J+fn5+aWnpmDFjRo4cWV5ePnz48KFDhw7s1q9fP8uyotGo9PQTiUQikWhvb29qampubj58+PDevXsbGhrq6upqa2t3797d3t5++ua0kTyulDou6cdisbPPPruiokKCHT58eGlpaXFxscRbUFAQjUaj0ah8Bmzb7ujoaGlpaW5ubmxs3L9//549e3bv3r1169bPPvustbXVf1nTNFX3yEBvoMBJZFEKQ+D8/r78s7S0dOrUqRdddNH5559fWVk5YsSIwsLCFJtIJBKHDh366KOPampqampq1q1b19jYmNy6tuQohce2bflnfn5+VVXV1KlTx48fX1lZOXr06EGDBuXl5aXShOM4hw4d2rRpU01Nzdtvv71+/Xq/8lmWFVTNA4DPkWwoP5eUlMyZM+fFF188fPiwdwKZ2EkkErZt27btOI7jOO7JyP+Sh8lT/DlxX1NT08svv/yTn/xk5MiR/sFYlpXR0VVysHl5eTNnznzsscc+/fRT27aPOzzXdf2D73m88njJ78nq6ur+9re/zZw5MxqNSusylZS5SIHT48PXaw888MC0adMSiYRMHWQJz/NM0zx48OBNN90Uj8d79VyZgVFKjR49eu7cud///vfLy8v9l3UcJ/l0aIoJS/q8UgmS019LS8urr766bNmy1157zXXd5KNKI5nwkZctLy//4Q9/eOONN44bN85/gGRt/yxuGoO1LMv//QcffPDUU089/fTTMvrJRKQA0kzSwcqVK0/sF2ePc889VynVw+LkZ7ry8vJHH320paVFXkR6sid22NNOutjJXe/169fPmTNH+sj+BH1a+L3+ESNGPPzww4cOHfKPQTrsGY1XRgnJw6CGhob77ruvtLQ07ZECSD/Jla+88opt211dXXaWkSx29dVXq6Rkdxr+Y26//fb6+nrJSiedqNFAKoHf9KZNm6699trjjjMV8iKWZc2fP3///v3Sim3bJ07UaCD1VX6uq6u7/fbb0xgpgIyQAvDaa69J7tCfOE5P1iDeddddSqnkCYeTklxTUVHx+uuv+08PJPUfR2bS5edXXnmloqJCpZYZ/c71tGnT1q5dK69saxnfnJ7UPPl51apVF154oeKsAJC1+kQBWLp0qfqiKSDJp1dddZX0hbMhGx7HLwMHDhy48cYbVdJsVa/478OvfvWreDzuZV+wfhk4evTovHnzjjtsANkiywuAZMyNGzdK+jhVupTsf8cdd8izpGxkJ/9Nfvjhh+Xge5UZ5cGxWOzZZ5897gWzjX9gf//73wsKCnobKYCMy/ICIB3b5ubmwYMHq1MUAMn+d999tzw+kBnwXvGny5977rn8/PxTxXUiSaCDBw9+6623vKyZ4DoNfyiwYsWKIUOGKGoAkFX6RAFwXXfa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",
};

export class AuthStore {
  constructor(state, env) { this.state = state; }
  async fetch(req) {
    const b = await req.json().catch(() => ({}));
    const store = this.state.storage;
    const reply = (obj) => new Response(JSON.stringify(obj),
      { headers: { "Content-Type": "application/json" } });
    if (b.op === "get") {
      return reply({ ok: true, account: (await store.get("account")) || null });
    }
    if (b.op === "create") {
      if (await store.get("account")) return reply({ ok: false, error: "exists" });
      await store.put("account", b.account);
      await store.put("sessions", {});
      return reply({ ok: true });
    }
    if (b.op === "fail") {
      const acct = await store.get("account");
      if (!acct) return reply({ ok: false });
      acct.failCount = (acct.failCount || 0) + 1;
      let locked = false;
      if (acct.failCount >= 5) {
        acct.lockedUntil = Date.now() + 15 * 60000;
        acct.failCount = 0;
        locked = true;
      }
      await store.put("account", acct);
      return reply({ ok: true, locked, lockedUntil: acct.lockedUntil || 0 });
    }
    if (b.op === "success") {
      const acct = await store.get("account");
      if (acct) { acct.failCount = 0; acct.lockedUntil = 0; await store.put("account", acct); }
      return reply({ ok: true });
    }
    if (b.op === "sessionCreate") {
      const sessions = (await store.get("sessions")) || {};
      const now = Date.now();
      for (const k of Object.keys(sessions)) if (sessions[k] < now) delete sessions[k];
      sessions[b.tokenHash] = b.exp;
      const keys = Object.keys(sessions);
      if (keys.length > 10) for (const k of keys.slice(0, keys.length - 10)) delete sessions[k];
      await store.put("sessions", sessions);
      return reply({ ok: true });
    }
    if (b.op === "sessionCheck") {
      const acct = await store.get("account");
      if (!acct) return reply({ ok: false });
      const sessions = (await store.get("sessions")) || {};
      const exp = sessions[b.tokenHash];
      if (!exp || exp < Date.now()) return reply({ ok: false });
      return reply({ ok: true, account: { userId: acct.userId, deviceId: acct.deviceId } });
    }
    if (b.op === "sessionDelete") {
      const sessions = (await store.get("sessions")) || {};
      delete sessions[b.tokenHash];
      await store.put("sessions", sessions);
      return reply({ ok: true });
    }
    if (b.op === "passwordSet") {
      const acct = await store.get("account");
      if (!acct) return reply({ ok: false });
      acct.salt = b.salt; acct.hash = b.hash; acct.iter = b.iter;
      acct.failCount = 0; acct.lockedUntil = 0;
      await store.put("account", acct);
      await store.put("sessions", {});
      return reply({ ok: true });
    }
    if (b.op === "delete") {
      await store.deleteAll();
      return reply({ ok: true });
    }
    return reply({ ok: false, error: "unknown op" });
  }
}

export default {
  async fetch(req, env) {
    const res = await handle(req, env);
    // 並行リクエストでCORSが混ざらないよう、応答時にこのリクエストのOriginで上書きする
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(corsFor(req))) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
async function handle(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    CORS = corsFor(req);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      if (path === "/filter-sample.jpg") {
        const bin = atob(FILTER_SAMPLE);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800, immutable", ...CORS } });
      }
      if (ICONS[path]) {
        const bin = atob(ICONS[path]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800", ...CORS } });
      }
      if (path === "/" || path === "/api/health") return json({ ok: true, app: "memory", version: "2.3.8" });

      if (path === "/api/wallet" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!validDevice(deviceId)) return err("端末IDが必要です");
        const w = await loadWallet(env, deviceId);
        return json({ ok: true, wallet: publicWallet(w) });
      }

      if (path === "/api/profile" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!validDevice(deviceId)) return err("端末IDが必要です");
        return json({ ok: true, profile: await loadProfile(env, deviceId) });
      }
      if (path === "/api/profile" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const pr = await loadProfile(env, b.deviceId);
        if (typeof b.name === "string") pr.name = cleanText(b.name, 20);
        if (b.color) pr.color = safeColor(b.color, pr.color);
        if (typeof b.notifOn === "boolean") pr.notifOn = b.notifOn;
        if (typeof b.analytics === "boolean") pr.analytics = b.analytics;
        if (["ja","en"].includes(b.lang)) pr.lang = b.lang;
        await saveProfile(env, b.deviceId, pr);
        return json({ ok: true, profile: pr });
      }
      if (path === "/api/notifications" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!validDevice(deviceId)) return err("端末IDが必要です");
        const raw = await env.MINNA.get("notif:" + deviceId, { cacheTtl: 30 });
        const list = raw ? JSON.parse(raw) : [];
        return json({ ok: true, notifications: list, unread: list.filter((n) => !n.read).length });
      }
      if (path === "/api/notifications/read" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const raw = await env.MINNA.get("notif:" + b.deviceId, { cacheTtl: 30 });
        const list = raw ? JSON.parse(raw) : [];
        for (const n of list) n.read = true;
        await env.MINNA.put("notif:" + b.deviceId, JSON.stringify(list), { expirationTtl: TTL });
        return json({ ok: true, unread: 0 });
      }
      if (path === "/api/feedback" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const text = cleanText(b.text, 1000);
        if (!text) return err("内容を入れてね");
        await env.MINNA.put("feedback:" + Date.now() + ":" + crypto.randomUUID().slice(0, 6),
          JSON.stringify({ deviceId: b.deviceId || "", text, ts: Date.now() }), { expirationTtl: TTL });
        return json({ ok: true });
      }
      if (path === "/api/omikuji" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!validDevice(deviceId)) return err("端末IDが必要です");
        const w = await loadWallet(env, deviceId);
        const cfg = await loadOmikujiConfig(env);
        return json({ ok: true, drawnToday: w.omikujiDay === jstDay(),
          last: w.omikujiLast || null,
          prizes: cfg.map((c) => ({ label: c.label, coins: c.coins })) });
      }
      if (path === "/api/omikuji/draw" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const w = await loadWallet(env, b.deviceId);
        const today = jstDay();
        if (w.omikujiDay === today)
          return json({ ok: false, error: "今日のおみくじはもう引いたよ。また明日！",
            last: w.omikujiLast || null }, 429);
        const cfg = await loadOmikujiConfig(env);
        const totalW = cfg.reduce((a, c) => a + Math.max(0, Number(c.weight) || 0), 0) || 1;
        const rnd = new Uint32Array(1); crypto.getRandomValues(rnd);
        let roll = (rnd[0] / 4294967296) * totalW, prize = cfg[cfg.length - 1];
        for (const c of cfg) { roll -= Math.max(0, Number(c.weight) || 0); if (roll < 0) { prize = c; break; } }
        const coins = Math.max(0, Math.min(1000, Math.round(Number(prize.coins) || 0)));
        w.omikujiDay = today;
        w.omikujiLast = { label: prize.label, coins, day: today, ts: Date.now() };
        if (coins > 0) {
          w.balance += coins;
          w.history.unshift({ ts: Date.now(), delta: coins, reason: `おみくじ「${prize.label}」` });
          w.history = w.history.slice(0, 50);
        }
        await saveWallet(env, b.deviceId, w);
        return json({ ok: true, label: prize.label, coins, msg: prize.msg || "",
          wallet: publicWallet(w) });
      }

      if (path === "/api/inquiries" && req.method === "GET") {
        const deviceId = url.searchParams.get("d") || "";
        if (!validDevice(deviceId)) return err("端末IDが必要です");
        const idx = await readRaw(env, "inquiry-index:" + deviceId);
        const mine = [];
        if (Array.isArray(idx)) {
          for (const id of idx.slice(0, 50)) {
            const q = await readRaw(env, "inquiry:" + id);
            if (q && q.deviceId === deviceId) mine.push(q);
          }
        }
        mine.sort((a, b2) => b2.ts - a.ts);
        return json({ ok: true, inquiries: mine.slice(0, 50).map((q) => ({
          id: q.id, category: q.category, text: q.text, ts: q.ts, status: q.status,
          accountId: q.accountId || "", clue: q.clue || "",
          replies: q.replies || [] })) });
      }
      if (path === "/api/inquiries" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const category = ["不具合", "要望", "コイン", "パスワード再設定", "その他"].includes(b.category) ? b.category : "その他";
        const isReset = category === "パスワード再設定";
        const accountId = cleanText(b.accountId, 20);
        const clue = cleanText(b.clue, 500);
        if (accountId && !validUserId(accountId)) return err("IDの形式を確認してね");
        if (isReset && !accountId && !clue)
          return err("忘れたIDか、本人確認の手がかり（表示名・フィルム名など）を入れてね");
        const text = cleanText(b.text, 1000) || (isReset ? "パスワード再設定の依頼" : "");
        if (!text) return err("内容を入れてね");
        // 連投・スパム防止：端末とIP（ハッシュのみ保存）の両方で直近1時間を制限
        const ip = req.headers.get("CF-Connecting-IP")
          || (req.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
        const ipHash = ip ? (await sha256Hex("inq:" + ip)).slice(0, 16) : "";
        const keys = await listKeys(env, "inquiry:", 300);
        let recentDevice = 0, recentIp = 0, recentResetDevice = 0, recentResetIp = 0;
        for (const k of keys) {
          const q = await readRaw(env, k);
          if (!q || Date.now() - q.ts >= 3600000) continue;
          if (q.deviceId === b.deviceId) {
            recentDevice++;
            if (q.category === "パスワード再設定") recentResetDevice++;
          }
          if (ipHash && q.ipHash === ipHash) {
            recentIp++;
            if (q.category === "パスワード再設定") recentResetIp++;
          }
        }
        if (recentDevice >= 5 || recentIp >= 10
          || (isReset && (recentResetDevice >= 3 || recentResetIp >= 5)))
          return err("問い合わせが多すぎるよ。少し待ってね", 429);
        const id = crypto.randomUUID().slice(0, 12);
        const q = { id, deviceId: b.deviceId, name: cleanText(b.name, 20),
          category, text, accountId, clue, ipHash,
          ts: Date.now(), status: "open", replies: [] };
        await env.MINNA.put("inquiry:" + id, JSON.stringify(q), { expirationTtl: TTL });
        const idx0 = await readRaw(env, "inquiry-index:" + b.deviceId);
        const idx = Array.isArray(idx0) ? idx0 : [];
        idx.unshift(id);
        await env.MINNA.put("inquiry-index:" + b.deviceId, JSON.stringify(idx.slice(0, 50)), { expirationTtl: TTL });
        return json({ ok: true, inquiry: { id, category, text, accountId, clue, ts: q.ts, status: "open", replies: [] } });
      }


      if (path.startsWith("/api/auth/") && req.method === "POST") {
        const act = path.slice("/api/auth/".length);
        if (act === "register") {
          const b = await readJson(req);
          const userId = typeof b.userId === "string" ? b.userId.trim() : "";
          const password = typeof b.password === "string" ? b.password : "";
          if (!validUserId(userId))
            return err("IDは半角英数字と _-. で3〜20文字にしてね");
          if (RESERVED_IDS.includes(userId.toLowerCase()))
            return err("そのIDは使えません。別のIDにしてね");
          if (password.length < 6 || password.length > 100)
            return err("パスワードは6文字以上にしてね");
          if (!validDevice(b.deviceId)) return err("端末IDが必要です");
          const lower = userId.toLowerCase();
          if (await loadAccount(env, lower))
            return err("このIDはもう使われています。別のIDにするか、ログインしてね", 409);
          const linked = await env.MINNA.get("account-by-device:" + b.deviceId);
          if (linked)
            return err(`この端末はすでにアカウント「${linked}」に紐づいています。ログインしてね`, 409);
          const tomb = await env.MINNA.get("deleted:" + b.deviceId, { cacheTtl: 30 });
          if (tomb) return err("この端末のデータは削除済みです。開き直してから作ってね", 409);
          const pw = await makePasswordRecord(password);
          const acct = { userId, deviceId: b.deviceId, ...pw,
            createdAt: Date.now(), failCount: 0, lockedUntil: 0 };
          const created = await authDO(env, lower, "create", { account: acct });
          if (!created.ok)
            return err("このIDはもう使われています。別のIDにするか、ログインしてね", 409);
          await saveAccountMirror(env, acct);
          await env.MINNA.put("account-by-device:" + b.deviceId, userId);
          // 今のゲストデータ（残高・フィルム・履歴）をそのまま引き継ぐ
          if (cleanText(b.name, 20) || b.color) {
            const pr = await loadProfile(env, b.deviceId);
            if (cleanText(b.name, 20)) pr.name = cleanText(b.name, 20);
            if (b.color) pr.color = safeColor(b.color, pr.color);
            await saveProfile(env, b.deviceId, pr);
          }
          await syncUserFilms(env, b.deviceId, b.codes);
          const token = await issueSession(env, acct);
          await addNotif(env, b.deviceId, "announce", `アカウント「${userId}」を作成したよ。別の端末でもログインできるよ`, null);
          return json(await accountPayload(env, acct, token));
        }
        if (act === "login") {
          const b = await readJson(req);
          const userId = typeof b.userId === "string" ? b.userId.trim() : "";
          const password = typeof b.password === "string" ? b.password : "";
          if (!validUserId(userId) || !password)
            return err("IDまたはパスワードが違います", 401);
          const acct = await loadAccount(env, userId.toLowerCase());
          if (!acct) {
            // IDの有無をタイミングで漏らさないよう、ダミーのハッシュ計算をする
            await pbkdf2Hex(password, b64url(new Uint8Array(16)), PBKDF2_ITER).catch(() => {});
            return err("IDまたはパスワードが違います", 401);
          }
          if (acct.lockedUntil && acct.lockedUntil > Date.now()) {
            const min = Math.max(1, Math.ceil((acct.lockedUntil - Date.now()) / 60000));
            return err(`ログイン失敗が続いたため一時的にロック中です。あと約${min}分待ってね`, 429);
          }
          const hash = await pbkdf2Hex(password, acct.salt, acct.iter || PBKDF2_ITER);
          if (!timingSafeEqual(hash, acct.hash)) {
            const r = await authDO(env, userId.toLowerCase(), "fail");
            if (r.locked)
              return err("ログイン失敗が続いたため15分間ロックしました。少し待ってから試してね", 429);
            return err("IDまたはパスワードが違います", 401);
          }
          await authDO(env, userId.toLowerCase(), "success");
          await syncUserFilms(env, acct.deviceId, b.codes);
          const token = await issueSession(env, acct);
          return json(await accountPayload(env, acct, token));
        }
        if (act === "me") {
          const auth = await authFromRequest(env, req, (await readJson(req).catch(() => ({}))).token);
          if (!auth) return err("ログインの有効期限が切れました。もう一度ログインしてね", 401);
          const acct = await loadAccount(env, String(auth.userId || "").toLowerCase());
          if (!acct || acct.deviceId !== auth.deviceId)
            return err("ログインの有効期限が切れました。もう一度ログインしてね", 401);
          return json(await accountPayload(env, acct, auth.token));
        }
        if (act === "logout") {
          const b = await readJson(req).catch(() => ({}));
          const auth = await authFromRequest(env, req, b.token);
          if (auth) {
            await authDO(env, String(auth.userId).toLowerCase(), "sessionDelete",
              { tokenHash: auth.tokenHash });
          }
          return json({ ok: true });
        }
        if (act === "password") {
          const b = await readJson(req);
          const auth = await authFromRequest(env, req, b.token);
          if (!auth) return err("ログインの有効期限が切れました。もう一度ログインしてね", 401);
          const acct = await loadAccount(env, String(auth.userId || "").toLowerCase());
          if (!acct) return err("アカウントが見つかりません", 404);
          const current = typeof b.currentPassword === "string" ? b.currentPassword : "";
          const next = typeof b.newPassword === "string" ? b.newPassword : "";
          if (next.length < 6 || next.length > 100) return err("新しいパスワードは6文字以上にしてね");
          const hash = await pbkdf2Hex(current, acct.salt, acct.iter || PBKDF2_ITER);
          if (!timingSafeEqual(hash, acct.hash)) return err("今のパスワードが違います", 401);
          const pw = await makePasswordRecord(next);
          // 他の端末のセッションは全部無効化し、この端末だけ新しいトークンを出す
          await authDO(env, String(auth.userId).toLowerCase(), "passwordSet", pw);
          Object.assign(acct, pw);
          const token = await issueSession(env, acct);
          return json({ ok: true, token, userId: acct.userId });
        }
        return err("not found", 404);
      }
      if (path === "/api/myfilms/sync" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const codes = await syncUserFilms(env, b.deviceId, b.codes);
        return json({ ok: true, codes });
      }

      if (path.startsWith("/api/admin/") && req.method === "POST") {
        const b = await readJson(req);
        if (!(await checkAdmin(env, b.code))) {
          await new Promise((r) => setTimeout(r, 400));
          return err("管理者コードが違います", 403);
        }
        const act = path.slice("/api/admin/".length);
        if (act === "overview") {
          const [coinKeys, filmKeys, inqKeys, profKeys] = await Promise.all([
            listKeys(env, "coin:"), listKeys(env, "film:"), listKeys(env, "inquiry:"), listKeys(env, "profile:")]);
          const users = [];
          const filmCount = {};
          const films = [];
          for (const k of filmKeys) {
            const f = await readRaw(env, k);
            if (!f) continue;
            filmCount[f.creatorId] = (filmCount[f.creatorId] || 0) + 1;
            films.push({ code: f.code, title: f.title, creatorId: f.creatorId,
              people: f.participants.length, maxPeople: f.maxPeople,
              photos: f.photos.length, shotsPerPerson: f.shotsPerPerson,
              developed: isDeveloped(f), developAt: f.developAt, createdAt: f.createdAt });
          }
          films.sort((a, b2) => b2.createdAt - a.createdAt);
          const profMap = {};
          for (const k of profKeys) { const pr = await readRaw(env, k); if (pr) profMap[k.slice(8)] = pr; }
          const acctKeys = await listKeys(env, "account:", 500);
          const userIdByDevice = {};
          for (const k of acctKeys) {
            if (k.startsWith("account-by-device:")) continue;
            const a = await readRaw(env, k);
            if (a && a.deviceId) userIdByDevice[a.deviceId] = a.userId;
          }
          for (const k of coinKeys) {
            const w = await readRaw(env, k);
            if (!w) continue;
            const id = k.slice(5);
            users.push({ deviceId: id, userId: userIdByDevice[id] || null,
              name: (profMap[id] && profMap[id].name) || "",
              balance: w.balance, films: filmCount[id] || 0,
              lastLoginDay: w.lastLoginDay || null, streak: w.streak || 0 });
          }
          users.sort((a, b2) => b2.balance - a.balance);
          const inquiries = [];
          for (const k of inqKeys) {
            const q = await readRaw(env, k);
            if (!q) continue;
            // 管理画面で本人確認の判断ができるよう、送信元と依頼先アカウントの情報を付ける
            q.senderUserId = userIdByDevice[q.deviceId] || null;
            q.senderName = (profMap[q.deviceId] && profMap[q.deviceId].name) || q.name || "";
            if (q.accountId) {
              const target = await readRaw(env, "account:" + String(q.accountId).toLowerCase());
              q.targetExists = !!target;
              q.targetUserId = target ? target.userId : null;
              q.targetSameDevice = !!(target && target.deviceId === q.deviceId);
              q.targetName = target
                ? ((profMap[target.deviceId] && profMap[target.deviceId].name) || "") : "";
            }
            inquiries.push(q);
          }
          inquiries.sort((a, b2) => b2.ts - a.ts);
          const cfg = await loadOmikujiConfig(env);
          return json({ ok: true, users: users.slice(0, 200), films: films.slice(0, 200),
            inquiries: inquiries.slice(0, 100), omikuji: cfg });
        }
        if (act === "coins") {
          if (!validDevice(b.deviceId)) return err("対象ユーザーが不正です");
          const delta = Math.round(Number(b.delta) || 0);
          if (!delta || Math.abs(delta) > 100000) return err("金額が不正です");
          const reason = cleanText(b.reason, 40) || "管理者からの付与";
          const w = await loadWallet(env, b.deviceId);
          const before = w.balance;
          w.balance = Math.max(0, w.balance + delta);
          const actualDelta = w.balance - before;
          w.history.unshift({ ts: Date.now(), delta: actualDelta, reason: `管理者：${reason}` });
          w.history = w.history.slice(0, 50);
          await saveWallet(env, b.deviceId, w);
          await addNotif(env, b.deviceId, "coin",
            actualDelta > 0 ? `管理者から +${actualDelta}コイン（${reason}）` : `コインが ${actualDelta} 調整されました（${reason}）`, null);
          return json({ ok: true, balance: w.balance });
        }
        if (act === "film-delete" || act === "film-develop") {
          const f = await loadFilm(env, String(b.filmCode || "").toUpperCase());
          if (!f) return err("フィルムが見つかりません", 404);
          if (act === "film-delete") {
            for (const x of f.participants) await removeUserFilm(env, x.deviceId, f.code);
            for (const ph of f.photos) await deletePhotoData(env, f, ph);
            await env.MINNA.delete("cover:" + f.code);
            await env.MINNA.delete("film:" + f.code);
            await notifyMany(env, f.participants.map((x) => x.deviceId), "delete",
              `「${f.title}」が管理者により削除されました`, null);
            return json({ ok: true, deleted: f.code });
          }
          if (!isDeveloped(f)) {
            f.developedAt = Date.now();
            await saveFilm(env, f);
            if (!f.developNotified) {
              f.developNotified = true;
              await saveFilm(env, f);
              await notifyMany(env, f.participants.map((x) => x.deviceId), "develop",
                `「${f.title}」が現像されたよ`, f.code);
            }
          }
          return json({ ok: true, developed: f.code });
        }
        if (act === "inquiry-reply") {
          const q = await readRaw(env, "inquiry:" + String(b.inquiryId || ""));
          if (!q) return err("問い合わせが見つかりません", 404);
          const text = cleanText(b.text, 1000);
          if (!text) return err("返信を入れてね");
          q.replies = q.replies || [];
          q.replies.push({ from: "admin", text, ts: Date.now() });
          q.status = "answered";
          await env.MINNA.put("inquiry:" + q.id, JSON.stringify(q), { expirationTtl: TTL });
          await addNotif(env, q.deviceId, "inquiry", "問い合わせに返信が届いたよ", null);
          return json({ ok: true, inquiry: q });
        }
        if (act === "omikuji-config") {
          if (!Array.isArray(b.config) || !b.config.length || b.config.length > 12)
            return err("設定が不正です");
          const cfg = b.config.map((c) => ({
            key: cleanText(c.key, 20) || "prize", label: cleanText(c.label, 10) || "吉",
            coins: Math.max(0, Math.min(1000, Math.round(Number(c.coins) || 0))),
            weight: Math.max(0, Math.min(1000, Number(c.weight) || 0)),
            msg: cleanText(c.msg, 80) }));
          if (cfg.reduce((a, c) => a + c.weight, 0) <= 0) return err("確率の合計が0です");
          await env.MINNA.put("config:omikuji", JSON.stringify(cfg)); // 設定はTTLなし
          return json({ ok: true, omikuji: cfg });
        }
        if (act === "inquiry-password-reset") {
          // パスワード再設定依頼へ、仮パスワード発行＋問い合わせ返信を一度に行う
          const q = await readRaw(env, "inquiry:" + String(b.inquiryId || ""));
          if (!q) return err("問い合わせが見つかりません", 404);
          if (q.category !== "パスワード再設定" || !q.accountId)
            return err("この問い合わせには依頼IDがありません。返信で確認してね");
          const acct = await loadAccount(env, String(q.accountId).toLowerCase());
          if (!acct) return err("そのIDのアカウントが見つかりません", 404);
          const chars = "abcdefghjkmnpqrstuvwxyz23456789";
          const rnd = new Uint8Array(10); crypto.getRandomValues(rnd);
          const temp = [...rnd].map((n) => chars[n % chars.length]).join("");
          const pw = await makePasswordRecord(temp);
          await authDO(env, String(q.accountId).toLowerCase(), "passwordSet", pw);
          const replyText = `パスワードをリセットしました。\nID：${acct.userId}\n仮パスワード：${temp}\nこの仮パスワードでログインして、設定から自分のパスワードに変更してね。仮パスワードは他の人に教えないでね。`;
          q.replies = q.replies || [];
          q.replies.push({ from: "admin", text: replyText, ts: Date.now() });
          q.status = "answered";
          await env.MINNA.put("inquiry:" + q.id, JSON.stringify(q), { expirationTtl: TTL });
          await addNotif(env, q.deviceId, "inquiry", "問い合わせに返信が届いたよ", null);
          await addNotif(env, acct.deviceId, "announce",
            "管理者がパスワードをリセットしました。仮パスワードでログインして、設定から変更してね", null);
          return json({ ok: true, userId: acct.userId, tempPassword: temp, inquiry: q });
        }
        if (act === "password-reset") {
          // deviceId指定に加え、userId指定でもリセットできる
          if (b.userId && validUserId(String(b.userId).trim())) {
            const acct0 = await loadAccount(env, String(b.userId).trim().toLowerCase());
            if (!acct0) return err("アカウントが見つかりません", 404);
            b.deviceId = acct0.deviceId;
          }
          if (!validDevice(b.deviceId)) return err("対象ユーザーが不正です");
          const linked = await env.MINNA.get("account-by-device:" + b.deviceId);
          if (!linked) return err("このユーザーはアカウント未作成です", 404);
          const acct = await loadAccount(env, String(linked).toLowerCase());
          if (!acct) return err("アカウントが見つかりません", 404);
          const chars = "abcdefghjkmnpqrstuvwxyz23456789";
          const rnd = new Uint8Array(10); crypto.getRandomValues(rnd);
          const temp = [...rnd].map((n) => chars[n % chars.length]).join("");
          const pw = await makePasswordRecord(temp);
          await authDO(env, String(linked).toLowerCase(), "passwordSet", pw);
          await addNotif(env, acct.deviceId, "announce",
            "管理者がパスワードをリセットしました。仮パスワードでログインして、設定から変更してね", null);
          return json({ ok: true, userId: acct.userId, tempPassword: temp });
        }
        if (act === "announce") {
          const text = cleanText(b.text, 200);
          if (!text) return err("お知らせを入れてね");
          const profKeys = await listKeys(env, "profile:", 500);
          const coinKeys = await listKeys(env, "coin:", 500);
          const ids = [...new Set([...profKeys.map((k) => k.slice(8)),
            ...coinKeys.map((k) => k.slice(5))])].filter(validDevice);
          await notifyMany(env, ids, "announce", `📢 ${text}`, null);
          return json({ ok: true, sent: ids.length });
        }
        return err("not found", 404);
      }

      if (path === "/api/account/delete" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const linkedId = await env.MINNA.get("account-by-device:" + b.deviceId);
        if (linkedId) {
          const auth = await authFromRequest(env, req, b.token);
          if (!auth || auth.deviceId !== b.deviceId)
            return err("アカウント削除にはログインが必要です。ログインしてから試してね", 401);
        }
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
        // 問い合わせと索引も消し、同じIDでの初回ボーナス再取得を防ぐ墓標を残す
        try {
          const idx = await readRaw(env, "inquiry-index:" + b.deviceId);
          if (Array.isArray(idx)) for (const id of idx.slice(0, 50))
            await env.MINNA.delete("inquiry:" + id);
          await env.MINNA.delete("inquiry-index:" + b.deviceId);
        } catch (e) {}
        await env.MINNA.delete("userfilms:" + b.deviceId);
        if (linkedId) {
          await authDO(env, String(linkedId).toLowerCase(), "delete");
          await env.MINNA.delete("account:" + String(linkedId).toLowerCase());
          await env.MINNA.delete("account-by-device:" + b.deviceId);
        }
        await env.MINNA.put("deleted:" + b.deviceId, "1", { expirationTtl: TTL });
        return json({ ok: true });
      }
      const mCover = path.match(/^\/api\/cover\/([A-Z0-9]{6,8})$/);
      if (mCover && req.method === "GET") {
        const f = await loadFilm(env, mCover[1]);
        if (!f || !f.hasCover) return err("not found", 404);
        const deviceId = url.searchParams.get("d") || "";
        if (!f.participants.some((x) => x.deviceId === deviceId)) return err("参加者だけが見られます", 403);
        if (f.viewPerm === "owner" && f.creatorId !== deviceId) return err("主催者だけが見られます", 403);
        const data = await env.MINNA.get("cover:" + f.code);
        if (!data) return err("not found", 404);
        const bin = Uint8Array.from(atob(data.split(",")[1]), (c) => c.charCodeAt(0));
        return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff", ...CORS } });
      }

      if (path === "/api/films" && req.method === "POST") {
        const b = await readJson(req);
        if (!validDevice(b.deviceId) || !cleanText(b.title, 40)) return err("タイトルと端末IDが必要です");
        const now = Date.now();
        // 二重作成防止：同じ作成キーなら既存フィルムを返し、再課金しない
        const createKey = typeof b.createKey === "string" && /^[A-Za-z0-9-]{8,64}$/.test(b.createKey) ? b.createKey : null;
        if (createKey) {
          const prev = await env.MINNA.get(`create:${b.deviceId}:${createKey}`, { cacheTtl: 30 });
          if (prev) {
            const pf = await loadFilm(env, prev);
            if (pf) {
              const w0 = await loadWallet(env, b.deviceId);
              return json({ ...publicFilm(pf, b.deviceId), coinCost: 0, wallet: publicWallet(w0), duplicated: true });
            }
          }
        }
        const maxPeople = Math.min(100, Math.max(2, Math.round(Number(b.maxPeople) || 10)));
        const shotsPerPerson = Math.min(500, Math.max(1, Math.round(Number(b.shotsPerPerson) || 10)));
        const dailyLimit = [1, 3, 5, 10].includes(Number(b.dailyLimit)) ? Number(b.dailyLimit) : null;
        const developAt = Math.min(now + 2 * 365 * 86400000,
          Math.max(now + 60 * 1000, Number(b.developAt) || now + 86400000));
        const pkgCost = packageCost(b.packageId, shotsPerPerson, maxPeople, dailyLimit);
        const cost = pkgCost !== null ? pkgCost : filmCost(shotsPerPerson, maxPeople);
        const wallet = await loadWallet(env, b.deviceId);
        if (wallet.balance < cost) {
          return json({ ok: false, error: `コインが足りません（必要 ${cost} / 残高 ${wallet.balance}）`,
            need: cost, balance: wallet.balance }, 402);
        }
        let code = makeCode();
        for (let i = 0; i < 10 && (await loadFilm(env, code)); i++) code = makeCode();
        if (await loadFilm(env, code)) return err("作成に失敗しました。もう一度試してね", 500);
        const film = {
          code, title: cleanText(b.title, 40), titleColor: safeColor(b.titleColor),
          creatorId: b.deviceId,
          maxPeople, shotsPerPerson, dailyLimit, developAt,
          filter: FILTER_IDS.includes(b.filter) ? b.filter : "portra400",
          gallery: ["lock","blur","none"].includes(b.gallery) ? b.gallery : "lock",
          viewPerm: b.viewPerm === "owner" ? "owner" : "all",
          allowUpload: b.allowUpload !== false, joinClosed: false, hasCover: false,
          createdAt: now, developedAt: null, joinRewardCount: 0, developRewarded: false, developNotified: false,
          coinCost: cost, rewardedJoiners: [],
          participants: [{ id: crypto.randomUUID().slice(0, 8), deviceId: b.deviceId,
            name: cleanText(b.name, 20) || "名無し", color: safeColor(b.color), joinedAt: now }],
          photos: [],
        };
        if (isJpegDataUrl(b.coverDataUrl, 600000)) {
          await env.MINNA.put("cover:" + code, b.coverDataUrl, { expirationTtl: TTL });
          film.hasCover = true;
        }
        await saveFilm(env, film);
        await addUserFilm(env, b.deviceId, code);
        if (createKey)
          await env.MINNA.put(`create:${b.deviceId}:${createKey}`, code, { expirationTtl: 86400 });
        // 作成が成功してから減算する（失敗時は減らさない）
        wallet.balance -= cost;
        wallet.history.unshift({ ts: now, delta: -cost, reason: `フィルム作成「${film.title}」` });
        wallet.history = wallet.history.slice(0, 50);
        await saveWallet(env, b.deviceId, wallet);
        return json({ ...publicFilm(film, b.deviceId), coinCost: cost,
          peopleCost: peopleCost(maxPeople), shotsCost: shotsCost(shotsPerPerson),
          wallet: publicWallet(wallet) });
      }

      const mFilm = path.match(/^\/api\/films\/([A-Z0-9]{6,8})$/);
      if (mFilm && req.method === "GET") {
        const f = await loadFilm(env, mFilm[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        // 期間終了で現像された場合も作成者に報酬（1回だけ）
        if (isDeveloped(f) && !f.developRewarded) {
          f.developRewarded = true;
          await saveFilm(env, f);
          if (f.coinCost === undefined || f.coinCost > 0)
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


      // 写真のバッチ追加（複数選択用）。multipartで最大12枚を一度に受け、
      // フィルム保存・コイン付与・通知はバッチごとに1回だけ行う。
      // 写真はbase64でなくバイナリのままKVへ保存する（記録にbin:1）。
      const mBatch = path.match(/^\/api\/films\/([A-Z0-9]{6,8})\/photos\/batch$/);
      if (mBatch && req.method === "POST") {
        const f = await loadFilm(env, mBatch[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        const len = Number(req.headers.get("Content-Length") || 0);
        if (len > 26000000) return err("データが大きすぎます", 413);
        let form;
        try { form = await req.formData(); }
        catch { return err("リクエストが不正です", 400); }
        const deviceId = String(form.get("deviceId") || "");
        if (!validDevice(deviceId)) return err("端末IDが必要です");
        const me = f.participants.find((x) => x.deviceId === deviceId);
        if (!me) return err("先にフィルムに参加してね", 403);
        const source = form.get("source") === "camera" ? "camera" : "upload";
        if (source === "upload" && f.allowUpload === false)
          return err("このフィルムはカメラロールからの追加が禁止されています", 403);
        if (isDeveloped(f)) return err("もう現像済みなので撮れません");
        let clientIds = [];
        try { clientIds = JSON.parse(String(form.get("clientIds") || "[]")); } catch { clientIds = []; }
        if (!Array.isArray(clientIds)) clientIds = [];
        const photoFiles = form.getAll("photo").slice(0, 12);
        const thumbFiles = form.getAll("thumb");
        if (!photoFiles.length) return err("写真がありません");
        const mine = f.photos.filter((x) => x.deviceId === deviceId).length;
        const todayCount = f.photos.filter((x) => x.deviceId === deviceId &&
          jstDayKey(x.ts) === jstDayKey(Date.now())).length;
        let room = Math.min(f.shotsPerPerson - mine,
          f.dailyLimit ? f.dailyLimit - todayCount : Infinity,
          f.maxPeople * f.shotsPerPerson - f.photos.length);
        const existing = new Set(f.photos.filter((x) => x.deviceId === deviceId && x.clientId)
          .map((x) => x.clientId));
        const jobs = [];
        let duplicated = 0, rejected = 0;
        for (let i = 0; i < photoFiles.length; i++) {
          const cid = typeof clientIds[i] === "string" && /^[A-Za-z0-9-]{8,64}$/.test(clientIds[i])
            ? clientIds[i] : null;
          if (cid && existing.has(cid)) { duplicated++; continue; }
          if (room <= 0) { rejected++; continue; }
          const file = photoFiles[i];
          if (!file || typeof file.arrayBuffer !== "function" || file.size > 2200000) { rejected++; continue; }
          room--;
          if (cid) existing.add(cid);
          jobs.push({ file, thumb: thumbFiles[i], cid });
        }
        const records = [];
        await Promise.all(jobs.map(async (job) => {
          const buf = await job.file.arrayBuffer();
          const head = new Uint8Array(buf.slice(0, 3));
          if (head[0] !== 0xff || head[1] !== 0xd8) { rejected++; return; }
          let thumb = null;
          try {
            if (job.thumb && typeof job.thumb.arrayBuffer === "function" && job.thumb.size <= 8000) {
              const tb = new Uint8Array(await job.thumb.arrayBuffer());
              if (tb[0] === 0xff && tb[1] === 0xd8) {
                let bin = "";
                for (let i = 0; i < tb.length; i += 8192)
                  bin += String.fromCharCode.apply(null, tb.subarray(i, i + 8192));
                thumb = "data:image/jpeg;base64," + btoa(bin);
              }
            }
          } catch (e) { thumb = null; }
          const id = crypto.randomUUID().slice(0, 12);
          await env.MINNA.put(`photo:${f.code}:${id}`, buf, { expirationTtl: TTL });
          records.push({ id, clientId: job.cid, deviceId, name: me.name,
            color: safeColor(me.color), ts: Date.now(), thumb, bin: 1 });
        }));
        let wallet;
        if (records.length) {
          // 送信順を保つ（Promise.allの完了順で並びが崩れないようclientIds順に並べ直す）
          const order = new Map(jobs.map((j, i) => [j.cid, i]));
          records.sort((a, b) => (order.get(a.clientId) ?? 0) - (order.get(b.clientId) ?? 0));
          f.photos.push(...records);
          await saveFilm(env, f);
          wallet = await grantCoins(env, deviceId, 2 * records.length, "撮影", "photo", 20);
          await notifyMany(env, f.participants.filter((x) => x.deviceId !== deviceId).map((x) => x.deviceId),
            "photo", records.length > 1
              ? `${me.name} が「${f.title}」で${records.length}枚撮影したよ`
              : `${me.name} が「${f.title}」で撮影したよ`, f.code);
        } else {
          wallet = await loadWallet(env, deviceId);
        }
        const myNow = f.photos.filter((x) => x.deviceId === deviceId);
        return json({ ok: true, added: records.length, duplicated, rejected,
          myShots: myNow.length,
          myTodayShots: myNow.filter((x) => jstDayKey(x.ts) === jstDayKey(Date.now())).length,
          photoCount: f.photos.length, wallet: publicWallet(wallet) });
      }

      const mAct = path.match(/^\/api\/films\/([A-Z0-9]{6,8})\/(join|photos|develop|extend|close|leave|remove|delete|update|deletePhoto)$/);
      if (mAct && req.method === "POST") {
        const f = await loadFilm(env, mAct[1]);
        if (!f) return err("フィルムが見つかりません。コードを確認してね", 404);
        const b = await readJson(req);
        if (!validDevice(b.deviceId)) return err("端末IDが必要です");
        const action = mAct[2];

        if (action === "join") {
          ensureIds(f);
          if (!f.participants.some((p) => p.deviceId === b.deviceId)) {
            if (f.joinClosed) return err("このフィルムは参加を締め切っています", 403);
            if (isDeveloped(f)) return err("もう現像済みのフィルムです");
            if (f.participants.length >= f.maxPeople) return err("このフィルムは満員です");
            const name = cleanText(b.name, 20) || "名無し";
            f.participants.push({ id: crypto.randomUUID().slice(0, 8), deviceId: b.deviceId,
              name, color: safeColor(b.color), joinedAt: Date.now() });
            if (!Array.isArray(f.rewardedJoiners)) f.rewardedJoiners = [];
            const reward = b.deviceId !== f.creatorId && (f.joinRewardCount || 0) < 10
              && !f.rewardedJoiners.includes(b.deviceId);
            if (reward) { f.joinRewardCount = (f.joinRewardCount || 0) + 1; f.rewardedJoiners.push(b.deviceId); }
            await saveFilm(env, f);
            await addUserFilm(env, b.deviceId, f.code);
            if (reward) await grantCoins(env, f.creatorId, 10, `友達が参加「${f.title}」`, "join", 50);
            await addNotif(env, f.creatorId, "join", `${name} が「${f.title}」に参加したよ`, f.code);
          } else {
            const me = f.participants.find((p) => p.deviceId === b.deviceId);
            if (b.name) me.name = cleanText(b.name, 20) || me.name;
            if (b.color) me.color = safeColor(b.color, me.color);
            await saveFilm(env, f);
          }
          return json(publicFilm(f, b.deviceId));
        }

        if (action === "photos") {
          const me = f.participants.find((p) => p.deviceId === b.deviceId);
          if (!me) return err("先にフィルムに参加してね", 403);
          // 冪等再送は上限チェックより先に返す（成功済み写真の再送でエラーにしない）
          const clientId = typeof b.clientId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(b.clientId) ? b.clientId : null;
          if (clientId && f.photos.some((x) => x.clientId === clientId && x.deviceId === b.deviceId)) {
            const w0 = await loadWallet(env, b.deviceId);
            return json({ ...publicFilm(f, b.deviceId), wallet: publicWallet(w0), duplicated: true });
          }
          if (isDeveloped(f)) return err("もう現像済みなので撮れません");
          const mine = f.photos.filter((p) => p.deviceId === b.deviceId).length;
          if (mine >= f.shotsPerPerson) return err("撮影枚数の上限に達しました");
          if (f.dailyLimit) {
            const todayCount = f.photos.filter((p) => p.deviceId === b.deviceId &&
              jstDayKey(p.ts) === jstDayKey(Date.now())).length;
            if (todayCount >= f.dailyLimit)
              return err(`今日の撮影上限（1日${f.dailyLimit}枚）に達しました。また明日撮ってね`, 429);
          }
          if (b.source === "upload" && f.allowUpload === false) return err("このフィルムはカメラロールからの追加が禁止されています", 403);
          if (!isJpegDataUrl(b.dataUrl, 2800000)) return err("写真データが不正です");
          if (f.photos.length >= f.maxPeople * f.shotsPerPerson) return err("フィルムの撮影上限に達しました");
          const id = crypto.randomUUID().slice(0, 12);
          await env.MINNA.put(`photo:${f.code}:${id}`, b.dataUrl, { expirationTtl: TTL });
          f.photos.push({ id, clientId, deviceId: b.deviceId, name: me.name, color: safeColor(me.color), ts: Date.now(),
            thumb: isJpegDataUrl(b.thumb, 8000) ? b.thumb : null });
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
            const reward = !f.developRewarded && (f.coinCost === undefined || f.coinCost > 0);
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
            await removeUserFilm(env, target.deviceId, f.code);
            await addNotif(env, target.deviceId, "remove", `「${f.title}」から外されました`, f.code);
            return json(publicFilm(f, b.deviceId));
          }
          if (action === "delete") {
            const others = f.participants.filter((x) => x.deviceId !== b.deviceId).map((x) => x.deviceId);
            for (const x of f.participants) await removeUserFilm(env, x.deviceId, f.code);
            for (const ph of f.photos) await deletePhotoData(env, f, ph);
            await env.MINNA.delete("cover:" + f.code);
            await env.MINNA.delete("film:" + f.code);
            await notifyMany(env, others, "delete", `「${f.title}」が削除されました`, null);
            return json({ ok: true, deleted: true, code: f.code });
          }
          // update
          if (typeof b.title === "string" && b.title.trim()) f.title = cleanText(b.title, 40);
          if (b.titleColor) f.titleColor = safeColor(b.titleColor, f.titleColor);
          if (["lock","blur","none"].includes(b.gallery) && !isDeveloped(f)) f.gallery = b.gallery;
          if (["all","owner"].includes(b.viewPerm)) f.viewPerm = b.viewPerm;
          if (typeof b.allowUpload === "boolean") f.allowUpload = b.allowUpload;
          if (typeof b.joinClosed === "boolean") f.joinClosed = b.joinClosed;
          if (isJpegDataUrl(b.coverDataUrl, 600000)) {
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
          await removeUserFilm(env, b.deviceId, f.code);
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
        if (f.viewPerm === "owner" && f.creatorId !== deviceId) return err("主催者だけが見られます", 403);
        if (!isDeveloped(f) && f.gallery !== "none") return err("現像まで見られません", 403);
        if (!f.photos.some((ph) => ph.id === mPhoto[2])) return err("not found", 404);
        const rec = f.photos.find((ph) => ph.id === mPhoto[2]);
        let bin;
        if (rec && rec.bin) {
          const buf = await env.MINNA.get(`photo:${f.code}:${mPhoto[2]}`, { type: "arrayBuffer" });
          if (!buf) return err("not found", 404);
          bin = new Uint8Array(buf);
        } else {
          const data = await env.MINNA.get(`photo:${f.code}:${mPhoto[2]}`);
          if (!data) return err("not found", 404);
          bin = Uint8Array.from(atob(data.split(",")[1]), (c) => c.charCodeAt(0));
        }
        return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff", ...CORS } });
      }

      return err("not found", 404);
    } catch (e) {
      if (e && e.status) return err(e.message, e.status);
      return err("サーバーエラーが発生しました。少し待って試してね", 500);
    }
}
