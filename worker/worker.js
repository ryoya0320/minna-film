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
      if (ICONS[path]) {
        const bin = atob(ICONS[path]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800", ...CORS } });
      }
      if (path === "/" || path === "/api/health") return json({ ok: true, app: "memory", version: "2.3.0" });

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
        const data = await env.MINNA.get(`photo:${f.code}:${mPhoto[2]}`);
        if (!data) return err("not found", 404);
        const bin = Uint8Array.from(atob(data.split(",")[1]), (c) => c.charCodeAt(0));
        return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff", ...CORS } });
      }

      return err("not found", 404);
    } catch (e) {
      if (e && e.status) return err(e.message, e.status);
      return err("サーバーエラーが発生しました。少し待って試してね", 500);
    }
}
