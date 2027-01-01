import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { addDays, km } from './public/logic.js';
import { COLLS, OpError, applyOps, normalizeEmail, isValidEmail, safePhotoUrl, searchCandidates, firstFreeMemberId, countFreeSlots, resolveLoginAllowlist } from './lib/authz.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(ROOT, 'public');
const SEED_FILE = path.join(ROOT, 'seed', 'trip.json');
const CONFIG_FILE = path.join(ROOT, 'firebase-applet-config.json');

const IS_CLOUD = Boolean(process.env.K_SERVICE);
const PORT = +(process.env.PORT || (IS_CLOUD ? 8080 : 5180));
const HOST = IS_CLOUD ? '0.0.0.0' : (process.env.HOST || '127.0.0.1');

const fileCfg = fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {};
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || fileCfg.projectId || '';
const FIRESTORE_DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || fileCfg.firestoreDatabaseId || '';
const PUBLIC_FIREBASE_CONFIG = {
  apiKey: process.env.FIREBASE_API_KEY || fileCfg.apiKey || '',
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || fileCfg.authDomain || '',
  projectId: FIREBASE_PROJECT_ID,
  appId: process.env.FIREBASE_APP_ID || fileCfg.appId || '',
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || fileCfg.messagingSenderId || '',
};

const BOOTSTRAP_ADMIN_EMAIL = normalizeEmail(process.env.ADMIN_EMAIL || '');
if (IS_CLOUD && (!FIREBASE_PROJECT_ID || !FIRESTORE_DATABASE_ID || !BOOTSTRAP_ADMIN_EMAIL)) {
  console.error('缺少必要的雲端環境變數（FIREBASE_PROJECT_ID、FIRESTORE_DATABASE_ID、ADMIN_EMAIL）。');
  process.exit(1);
}

const allowedHosts = new Set(
  (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map(x => x.trim().toLowerCase())
    .filter(Boolean)
);
const localHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
if (!IS_CLOUD) {
  for (const h of localHosts) allowedHosts.add(h);
}

const COOKIE_NAME = 'hk_session';
const SESSION_TTL_MS = 45 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SEC = Math.floor(SESSION_TTL_MS / 1000);
const CACHE_TTL_MS = 30 * 1000;
const MAX_STATE_BYTES = 900_000;
const BACKUP_KEEP_DAYS = 14;
const DISABLE_TRANSITOUS = process.env.ENABLE_TRANSITOUS !== '1';

const firebaseApp = initializeApp({
  credential: applicationDefault(),
  projectId: FIREBASE_PROJECT_ID,
});
const auth = getAuth(firebaseApp);
const db = getFirestore(firebaseApp, FIRESTORE_DATABASE_ID);

const stateRef = db.collection('app').doc('state');
const allowlistRef = db.collection('private').doc('allowlist');
const backupsCol = db.collection('backups');
const sessionsCol = db.collection('sessions');
const legsRef = db.collection('cache').doc('legs');

const sha256Hex = s => crypto.createHash('sha256').update(s).digest('hex');
const todayKey = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Hong_Kong' });

function fresh() {
  const start = '2027-01-29';
  const s = { rev: 1, trip: { title: '香港家庭旅行', start, rate: null } };
  for (const c of COLLS) s[c] = {};
  for (let i = 1; i <= 6; i++) s.members['m' + i] = { name: '成員' + i, order: i };
  s.places.airport = { name: '香港國際機場', lat: 22.3157, lng: 113.9366, area: '離島', cat: 'transport', prio: 'want', stay: 0, by: null, at: 0 };
  for (let i = 1; i <= 6; i++) s.days['d' + i] = { date: addDays(start, i - 1), startTime: '09:30', startId: i === 1 ? 'airport' : null, endId: i === 6 ? 'airport' : null, stops: [] };
  return s;
}

function loadSeed() {
  if (fs.existsSync(SEED_FILE)) {
    const raw = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
    if (raw && raw.trip && COLLS.every(c => raw[c] && typeof raw[c] === 'object')) return raw;
  }
  return fresh();
}

let state = null;
let legCache = {};
let initPromise = null;
let allowCache = { entries: null, openJoin: false, at: 0 };
const sessionCache = new Map();
let lastBackupDay = '';
let legSaveTimer = null;

async function ensureDailyBackup(s) {
  const dayStr = todayKey();
  if (lastBackupDay === dayStr) return;
  lastBackupDay = dayStr;
  try {
    const ref = backupsCol.doc(`backup-${dayStr}`);
    const snap = await ref.get();
    if (!snap.exists) {
      await ref.set({ json: JSON.stringify(s), rev: s.rev, at: Date.now() });
      // Prune backups older than BACKUP_KEEP_DAYS.
      const all = await backupsCol.listDocuments();
      const ids = all.map(d => d.id).filter(id => /^backup-\d{4}-\d{2}-\d{2}$/.test(id)).sort();
      const excess = ids.slice(0, Math.max(0, ids.length - BACKUP_KEEP_DAYS));
      await Promise.all(excess.map(id => backupsCol.doc(id).delete().catch(() => {})));
    }
  } catch (e) {
    lastBackupDay = '';
    console.error('backup', e.message);
  }
}

async function init() {
  if (!initPromise) {
    initPromise = (async () => {
      // Seed only when app/state does not exist; never overwrite existing data on redeploy.
      const loaded = await db.runTransaction(async tx => {
        const snap = await tx.get(stateRef);
        if (snap.exists) {
          const data = snap.data();
          const parsed = JSON.parse(data.json);
          parsed.rev = data.rev ?? parsed.rev ?? 1;
          return parsed;
        }
        const seed = loadSeed();
        seed.rev = Number.isInteger(seed.rev) ? seed.rev : 1;
        tx.create(stateRef, { json: JSON.stringify(seed), rev: seed.rev, updatedAt: Date.now() });
        return seed;
      });
      state = loaded;

      try {
        const lsnap = await legsRef.get();
        if (lsnap.exists && typeof lsnap.data()?.json === 'string') {
          legCache = JSON.parse(lsnap.data().json);
        }
      } catch (e) {
        console.error('legCache load', e.message);
      }

      if (BOOTSTRAP_ADMIN_EMAIL) {
        await ensureBootstrapAdmin(loaded.members);
      }
      ensureDailyBackup(state).catch(() => {});
    })().catch(e => {
      initPromise = null;
      throw e;
    });
  }
  return initPromise;
}

async function ensureBootstrapAdmin(members) {
  if (!BOOTSTRAP_ADMIN_EMAIL) return;
  await db.runTransaction(async tx => {
    const snap = await tx.get(allowlistRef);
    const data = snap.exists ? snap.data() : {};
    const entries = data?.entries && typeof data.entries === 'object' ? { ...data.entries } : {};
    const openJoin = Boolean(data?.openJoin);
    if (entries[BOOTSTRAP_ADMIN_EMAIL]) {
      if (entries[BOOTSTRAP_ADMIN_EMAIL].role !== 'admin') {
        entries[BOOTSTRAP_ADMIN_EMAIL] = { ...entries[BOOTSTRAP_ADMIN_EMAIL], role: 'admin' };
        tx.set(allowlistRef, { entries, openJoin, updatedAt: Date.now() });
      }
      allowCache = { entries, openJoin, at: Date.now() };
      return;
    }
    const memberId = firstFreeMemberId(members, entries);
    if (!memberId) return;
    entries[BOOTSTRAP_ADMIN_EMAIL] = { memberId, role: 'admin', addedAt: Date.now(), addedBy: 'bootstrap' };
    const nextOpenJoin = openJoin && Boolean(firstFreeMemberId(members, entries));
    tx.set(allowlistRef, { entries, openJoin: nextOpenJoin, updatedAt: Date.now() });
    allowCache = { entries, openJoin: nextOpenJoin, at: Date.now() };
  });
}

async function getAllowlistDoc(force = false) {
  if (!force && allowCache.entries && Date.now() - allowCache.at < CACHE_TTL_MS) {
    return { entries: allowCache.entries, openJoin: allowCache.openJoin };
  }
  const snap = await allowlistRef.get();
  const data = snap.exists ? snap.data() : {};
  const entries = data?.entries && typeof data.entries === 'object' ? data.entries : {};
  const openJoin = Boolean(data?.openJoin);
  allowCache = { entries, openJoin, at: Date.now() };
  return { entries, openJoin };
}

async function getAllowlist(force = false) {
  return (await getAllowlistDoc(force)).entries;
}

function resolveAccess(email, entries) {
  const e = normalizeEmail(email);
  if (!e) return null;
  const hit = entries[e];
  if (e === BOOTSTRAP_ADMIN_EMAIL) {
    return {
      email: e,
      memberId: hit?.memberId || 'm1',
      role: 'admin',
      isAdmin: true,
    };
  }
  if (!hit || !hit.memberId) return null;
  return {
    email: e,
    memberId: hit.memberId,
    role: hit.role === 'admin' ? 'admin' : 'member',
    isAdmin: hit.role === 'admin',
  };
}

function scheduleLegCacheSave() {
  if (legSaveTimer) return;
  legSaveTimer = setTimeout(() => {
    legSaveTimer = null;
    const json = JSON.stringify(legCache);
    if (Buffer.byteLength(json) < MAX_STATE_BYTES) {
      legsRef.set({ json, updatedAt: Date.now() }).catch(e => console.error('legCache save', e.message));
    }
  }, 5000);
  legSaveTimer.unref?.();
}

// ---- SSE ----
const clients = new Set();
function dropClient(c) {
  clients.delete(c);
  try { c.res.end(); } catch {}
}
function dropSessionClients(sessionHash) {
  for (const c of [...clients]) {
    if (c.sessionHash === sessionHash) dropClient(c);
  }
}
function dropEmailClients(email) {
  const target = normalizeEmail(email);
  for (const c of [...clients]) {
    if (c.email === target) dropClient(c);
  }
}
const cast = () => {
  const m = `data: ${JSON.stringify(state)}\n\n`;
  for (const c of [...clients]) {
    try { c.res.write(m); } catch { dropClient(c); }
  }
};
setInterval(() => {
  for (const c of [...clients]) {
    try { c.res.write(': ping\n\n'); } catch { dropClient(c); }
  }
}, 25000).unref();

// ---- Session / Cookies ----
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isSecureReq(req) {
  return IS_CLOUD || req.headers['x-forwarded-proto'] === 'https';
}

function sessionCookieHeader(req, value, maxAgeSec) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecureReq(req)) parts.push('Secure');
  return parts.join('; ');
}

async function revokeSessionsByEmail(email) {
  const target = normalizeEmail(email);
  for (const [k, v] of sessionCache.entries()) {
    if (v.email === target) sessionCache.delete(k);
  }
  dropEmailClients(target);
  const snap = await sessionsCol.where('email', '==', target).get();
  await Promise.all(snap.docs.map(d => d.ref.delete().catch(() => {})));
}

async function requireSession(req, res) {
  const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!raw || raw.length > 200) {
    json(res, 401, { error: '請先登入', code: 'UNAUTHENTICATED' });
    return null;
  }
  const sessionHash = sha256Hex(raw);
  let sess = sessionCache.get(sessionHash);
  if (!sess || Date.now() - sess._cachedAt > CACHE_TTL_MS) {
    const snap = await sessionsCol.doc(sessionHash).get();
    if (!snap.exists) {
      sessionCache.delete(sessionHash);
      json(res, 401, { error: '請先登入', code: 'UNAUTHENTICATED' }, { 'Set-Cookie': sessionCookieHeader(req, '', 0) });
      return null;
    }
    sess = { ...snap.data(), _cachedAt: Date.now() };
    sessionCache.set(sessionHash, sess);
  }
  if (!sess.expiresAt || sess.expiresAt <= Date.now()) {
    sessionCache.delete(sessionHash);
    dropSessionClients(sessionHash);
    sessionsCol.doc(sessionHash).delete().catch(() => {});
    json(res, 401, { error: '登入已逾期，請重新登入', code: 'UNAUTHENTICATED' }, { 'Set-Cookie': sessionCookieHeader(req, '', 0) });
    return null;
  }
  const entries = await getAllowlist();
  const access = resolveAccess(sess.email, entries);
  if (!access || !state.members[access.memberId]) {
    sessionCache.delete(sessionHash);
    dropSessionClients(sessionHash);
    sessionsCol.doc(sessionHash).delete().catch(() => {});
    json(res, 403, { error: '這個 Google 帳號不在家庭名單內，請聯繫管理者加入。', code: 'NOT_ALLOWED' }, { 'Set-Cookie': sessionCookieHeader(req, '', 0) });
    return null;
  }
  return {
    sessionHash,
    uid: sess.uid,
    email: access.email,
    memberId: access.memberId,
    role: access.role,
    isAdmin: access.isAdmin,
  };
}

// ---- External Services ----
const UA = `hk-family-trip/0.2.0 (${process.env.APP_CONTACT || 'pending-public-repo'})`;
async function get(url, ms = 12000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const memo = new Map();
async function cached(key, ttl, fn) {
  const h = memo.get(key);
  if (h && h.t > Date.now()) return h.v;
  const v = await fn();
  if (memo.size > 500) memo.clear();
  memo.set(key, { v, t: Date.now() + ttl });
  return v;
}
// Serialize requests per external service with a minimum spacing.
const lane = gap => {
  let tail = Promise.resolve();
  return fn => {
    const p = tail.then(fn);
    tail = p.catch(() => {}).then(() => new Promise(r => setTimeout(r, gap)));
    return p;
  };
};
const osm = lane(1100);
const transit = lane(150);

const searchOnce = term => osm(async () => (
  await get('https://nominatim.openstreetmap.org/search?format=jsonv2&extratags=1&limit=8&bounded=1&viewbox=113.25,22.88,114.65,22.05&accept-language=zh-HK&q=' + encodeURIComponent(term))
).map(h => ({
  name: h.name || h.display_name.split(',')[0],
  addr: h.display_name.split(', ').slice(1, 4).join('、'),
  lat: +h.lat,
  lng: +h.lon,
  kind: `${h.category}/${h.type}`,
  oh: h.extratags?.opening_hours || '',
})));

const search = q => cached('s:' + q, 864e5, async () => {
  for (const term of searchCandidates(q)) {
    const hits = await searchOnce(term);
    if (hits.length) return hits;
  }
  return [];
});

const norm = s => String(s).toLowerCase().replace(/香港|澳門|珠海|深圳|[\s()（）·・\-]/g, '');
const hours = (name, lat, lng) => cached(['h', name, lat, lng].join('|'), 864e5, () => osm(async () => {
  const d = 0.003, q = norm(name);
  const j = await get(`https://nominatim.openstreetmap.org/search?format=jsonv2&extratags=1&namedetails=1&limit=10&bounded=1&viewbox=${lng - d},${lat + d},${lng + d},${lat - d}&accept-language=zh-HK&q=${encodeURIComponent(name)}`);
  const m = j.filter(h => h.extratags?.opening_hours && q && [h.name, ...Object.values(h.namedetails || {})].some(n => { const x = norm(n); return x && (x.includes(q) || q.includes(x)); }))
    .sort((a, b) => km({ lat, lng }, { lat: +a.lat, lng: +a.lon }) - km({ lat, lng }, { lat: +b.lat, lng: +b.lon }))[0];
  return { oh: m?.extratags.opening_hours || '' };
}));

const LINE = { TWL: '荃灣綫', KTL: '觀塘綫', ISL: '港島綫', TKL: '將軍澳綫', TCL: '東涌綫', AEL: '機場快綫', EAL: '東鐵綫', TML: '屯馬綫', SIL: '南港島綫', DRL: '迪士尼綫' };
const WORD = { BUS: '巴士', SUBWAY: '港鐵', METRO: '港鐵', RAIL: '鐵路', TRAM: '電車', FERRY: '渡輪', FUNICULAR: '纜車', AERIAL_LIFT: '纜車', CABLE_CAR: '纜車' };
const legOut = l => ({
  mode: l.mode,
  min: Math.round(l.duration / 60),
  name: l.mode === 'WALK' ? '步行' : LINE[l.routeShortName] || `${/minibus/i.test(l.agencyName || '') ? '小巴' : WORD[l.mode] || ''} ${(l.routeShortName || '').replace(/^(HKI|KLN|NT)-/, '')}`.trim(),
  from: l.from?.name,
  to: l.to?.name,
  geo: l.legGeometry?.points || '',
  prec: l.legGeometry?.precision ?? 6,
});

async function route({ from, to, mode, date, time }) {
  if (DISABLE_TRANSITOUS) return null;
  const f = p => `${(+p.lat).toFixed(5)},${(+p.lng).toFixed(5)}`;
  const [h, m] = time.split(':').map(Number);
  const slot = `${String(h).padStart(2, '0')}:${m < 30 ? '00' : '30'}`;
  const key = [f(from), f(to), mode === 'taxi' ? 'taxi' : 'pt', date, slot].join('|');
  let v = legCache[key];
  if (!v) {
    const t0 = Date.parse(`${date}T${slot}:00+08:00`);
    const j = await transit(() => get(`https://api.transitous.org/api/v5/plan?fromPlace=${f(from)}&toPlace=${f(to)}&time=${new Date(t0).toISOString()}&language=zh&directModes=${mode === 'taxi' ? 'CAR&transitModes=' : 'WALK'}`));
    const pack = (i, wait) => ({
      min: Math.max(1, Math.round((wait ? Date.parse(i.endTime) - t0 : i.duration * 1000) / 60000)),
      legs: i.legs.map(legOut).filter(l => l.min > 0),
    });
    const direct = (j.direct || []).map(i => pack(i, false)).sort((a, b) => a.min - b.min)[0] || null;
    const rides = x => x.legs.filter(l => l.mode !== 'WALK').length;
    const pt = (j.itineraries || []).filter(i => i.legs.some(l => l.mode !== 'WALK')).map(i => pack(i, true)).filter(i => i.min <= 240)
      .sort((a, b) => a.min + 5 * rides(a) - b.min - 5 * rides(b))[0] || null;
    v = { direct, pt };
    if (!direct && !pt) return null;
    legCache[key] = v;
    const ks = Object.keys(legCache);
    if (ks.length > 3000) for (const k of ks.slice(0, 500)) delete legCache[k];
    scheduleLegCacheSave();
  }
  if (mode === 'taxi') return v.direct && { ...v.direct, min: v.direct.min + 5, mode: 'taxi' };
  if (mode === 'walk') return v.direct && { ...v.direct, mode: 'walk' };
  if (mode === 'transit') return v.pt && { ...v.pt, mode: 'transit' };
  if (v.direct && (!v.pt || v.direct.min <= Math.max(12, v.pt.min + 3))) return { ...v.direct, mode: 'walk' };
  return v.pt && { ...v.pt, mode: 'transit' };
}

const rate = () => cached('rate', 6 * 36e5, async () => {
  const j = await get('https://open.er-api.com/v6/latest/HKD');
  return { twd: j.rates.TWD, cny: j.rates.CNY, mop: j.rates.MOP, at: j.time_last_update_unix * 1000 };
});
const weather = () => cached('wx', 36e5, async () => Object.fromEntries(
  (await get('https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=fnd&lang=tc')).weatherForecast
    .map(d => [d.forecastDate.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3'), { lo: d.forecastMintemp.value, hi: d.forecastMaxtemp.value, text: d.forecastWeather }])
));

// ---- HTTP Helpers ----
const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
const TEXT_EXT = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.txt', '.json', '.webmanifest']);

const json = (res, code, v, extraHeaders = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(v));
};

async function body(req) {
  const b = [];
  let n = 0;
  for await (const c of req) {
    if ((n += c.length) > 3e6) throw new OpError('資料太大', 413);
    b.push(c);
  }
  const text = Buffer.concat(b).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function normalizeHostHeader(h) {
  return String(h || '').trim().toLowerCase().replace(/:443$/, '');
}

function isHostAllowed(hostHeader) {
  const h = normalizeHostHeader(hostHeader);
  return allowedHosts.has(h);
}

function isOriginAllowed(originHeader) {
  try {
    const u = new URL(originHeader);
    if (u.protocol === 'https:') return allowedHosts.has(normalizeHostHeader(u.host));
    if (!IS_CLOUD && u.protocol === 'http:') return localHosts.has(normalizeHostHeader(u.host));
    return false;
  } catch {
    return false;
  }
}

async function applyStateTransaction(fn) {
  const result = await db.runTransaction(async tx => {
    const snap = await tx.get(stateRef);
    const current = snap.exists ? JSON.parse(snap.data().json) : loadSeed();
    current.rev = snap.exists ? (snap.data().rev ?? current.rev ?? 1) : (current.rev ?? 1);
    const out = fn(current);
    if (!out || out.unchanged) return { changed: false, state: current, extra: out?.extra };
    const next = out.next;
    next.rev = current.rev + 1;
    const serialized = JSON.stringify(next);
    if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) {
      throw new OpError('行程資料超過雲端單筆上限，請先備份並精簡內容', 413);
    }
    tx.set(stateRef, { json: serialized, rev: next.rev, updatedAt: Date.now() });
    return { changed: true, state: next, extra: out?.extra };
  });
  if (result.changed) {
    if (!state || result.state.rev >= state.rev) {
      state = result.state;
      cast();
    }
    ensureDailyBackup(result.state).catch(() => {});
  } else if (!state) {
    state = result.state;
  }
  return result;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isHostAllowed(req.headers.host)) return json(res, 403, { error: '網址來源不符' });
    const u = new URL(req.url, 'https://x');
    const p = u.pathname;

    if (p === '/healthz' && req.method === 'GET') {
      return json(res, 200, { ok: true });
    }

    // Public client config for Firebase Google Sign-In (contains no secrets or emails).
    if (p === '/api/config' && req.method === 'GET') {
      return json(res, 200, PUBLIC_FIREBASE_CONFIG);
    }

    if (req.method === 'POST') {
      if ((req.headers.origin && !isOriginAllowed(req.headers.origin)) || !/^application\/json/i.test(req.headers['content-type'] || '')) {
        return json(res, 403, { error: '來源不符' });
      }
      await init();

      if (p === '/api/login') {
        const b = await body(req);
        const idToken = typeof b?.idToken === 'string' ? b.idToken : '';
        if (!idToken || idToken.length > 10000) return json(res, 400, { error: '缺少登入憑證' });
        let decoded;
        try {
          decoded = await auth.verifyIdToken(idToken);
        } catch {
          return json(res, 401, { error: 'Google 登入憑證無效或已過期，請重試。', code: 'INVALID_TOKEN' });
        }
        const email = normalizeEmail(decoded.email);
        if (!email || decoded.email_verified !== true) {
          return json(res, 403, { error: 'Google 帳號信箱未通過驗證。', code: 'NOT_ALLOWED' });
        }

        let loginOutcome = null;
        await db.runTransaction(async tx => {
          const snap = await tx.get(allowlistRef);
          const data = snap.exists ? snap.data() : {};
          const entries = data?.entries && typeof data.entries === 'object' ? data.entries : {};
          const openJoin = Boolean(data?.openJoin);
          loginOutcome = resolveLoginAllowlist({
            email,
            entries,
            openJoin,
            members: state.members,
            bootstrapAdminEmail: BOOTSTRAP_ADMIN_EMAIL,
            now: Date.now(),
          });
          if (loginOutcome.changed) {
            tx.set(allowlistRef, { entries: loginOutcome.entries, openJoin: loginOutcome.openJoin, updatedAt: Date.now() });
          }
        });
        allowCache = { entries: loginOutcome.entries, openJoin: loginOutcome.openJoin, at: Date.now() };
        if (!loginOutcome.allowed) {
          const msg = loginOutcome.reason === 'FULL'
            ? '家庭成員名額已滿，請聯繫管理者確認。'
            : '這個 Google 帳號不在家庭名單內，請聯繫管理者加入或開啟自動加入。';
          return json(res, 403, { error: msg, code: 'NOT_ALLOWED' });
        }
        const access = loginOutcome.access;

        const gName = String(decoded.name || '').trim().slice(0, 12);
        const gPhoto = safePhotoUrl(decoded.picture || '');

        const txRes = await applyStateTransaction(cur => {
          const m = cur.members[access.memberId];
          if (!m) return { unchanged: true };
          let changed = false;
          if (gPhoto && m.photo !== gPhoto) {
            m.photo = gPhoto;
            changed = true;
          }
          const isPlaceholder = !m.name || /^成員\d+$/.test(m.name);
          if (gName && !m.nameCustom && isPlaceholder && m.name !== gName) {
            m.name = gName;
            changed = true;
          }
          return changed ? { next: cur } : { unchanged: true };
        });

        const rawToken = crypto.randomBytes(32).toString('base64url');
        const sessionHash = sha256Hex(rawToken);
        const now = Date.now();
        const sessDoc = {
          uid: decoded.uid,
          email,
          memberId: access.memberId,
          role: access.role,
          createdAt: now,
          expiresAt: now + SESSION_TTL_MS,
        };
        await sessionsCol.doc(sessionHash).set(sessDoc);
        sessionCache.set(sessionHash, { ...sessDoc, _cachedAt: now });

        const member = txRes.state.members[access.memberId];
        return json(
          res,
          200,
          {
            me: { id: access.memberId, isAdmin: access.isAdmin, name: member?.name || '', photo: safePhotoUrl(member?.photo) },
            transitEnabled: !DISABLE_TRANSITOUS,
            ...(access.isAdmin ? { openJoin: loginOutcome.openJoin, freeSlots: countFreeSlots(txRes.state.members, loginOutcome.entries) } : {}),
          },
          { 'Set-Cookie': sessionCookieHeader(req, rawToken, SESSION_TTL_SEC) }
        );
      }

      if (p === '/api/logout') {
        const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
        if (raw && raw.length <= 200) {
          const sessionHash = sha256Hex(raw);
          sessionCache.delete(sessionHash);
          dropSessionClients(sessionHash);
          await sessionsCol.doc(sessionHash).delete().catch(() => {});
        }
        return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookieHeader(req, '', 0) });
      }

      // All remaining POST /api/* endpoints require an allowlisted session.
      const session = await requireSession(req, res);
      if (!session) return;

      const b = await body(req);

      if (p === '/api/ops') {
        try {
          const result = await applyStateTransaction(cur => ({
            next: applyOps(cur, b, { memberId: session.memberId, isAdmin: session.isAdmin }),
          }));
          return json(res, 200, result.state);
        } catch (e) {
          if (e instanceof OpError) return json(res, e.status, { error: e.message, code: e.code });
          throw e;
        }
      }

      if (p === '/api/route') {
        const num = x => x && Number.isFinite(x.lat) && Number.isFinite(x.lng);
        if (!num(b.from) || !num(b.to) || !/^\d{4}-\d\d-\d\d$/.test(b.date) || !/^\d\d:\d\d$/.test(b.time) || !['auto', 'walk', 'transit', 'taxi'].includes(b.mode)) {
          return json(res, 400, { error: '路線參數不對' });
        }
        try {
          return json(res, 200, await route(b));
        } catch (e) {
          console.error('route', e.message);
          return json(res, 502, { error: '路線服務沒有回應' });
        }
      }

      if (p === '/api/admin/allowlist') {
        if (!session.isAdmin) return json(res, 403, { error: '只有管理者可以管理家人名單', code: 'FORBIDDEN_OP' });
        const action = b?.action;

        if (action === 'setOpenJoin') {
          const wantOpen = b?.openJoin === true;
          let updatedEntries = null;
          let finalOpen = wantOpen;
          try {
            await db.runTransaction(async tx => {
              const snap = await tx.get(allowlistRef);
              const entries = snap.exists && snap.data()?.entries ? { ...snap.data().entries } : {};
              if (wantOpen && !firstFreeMemberId(state.members, entries)) {
                throw new OpError('目前成員名額都已綁定，無法開啟自動加入；如需更換請先移除舊帳號。', 400);
              }
              tx.set(allowlistRef, { entries, openJoin: wantOpen, updatedAt: Date.now() });
              updatedEntries = entries;
              finalOpen = wantOpen;
            });
          } catch (e) {
            if (e instanceof OpError) return json(res, e.status, { error: e.message, code: e.code });
            throw e;
          }
          allowCache = { entries: updatedEntries, openJoin: finalOpen, at: Date.now() };
          return json(res, 200, formatAllowlist(updatedEntries, finalOpen));
        }

        const email = normalizeEmail(b?.email);
        if (!isValidEmail(email)) return json(res, 400, { error: 'Email 格式不對' });

        if (action === 'upsert') {
          const memberId = String(b?.memberId || '').trim();
          const role = b?.role === 'admin' ? 'admin' : 'member';
          if (!Object.hasOwn(state.members, memberId)) return json(res, 400, { error: '成員代號不存在' });
          let prevEntry = null;
          let updatedEntries = null;
          let updatedOpen = false;
          try {
            await db.runTransaction(async tx => {
              const snap = await tx.get(allowlistRef);
              const data = snap.exists ? snap.data() : {};
              const entries = data?.entries && typeof data.entries === 'object' ? { ...data.entries } : {};
              for (const [k, v] of Object.entries(entries)) {
                if (k !== email && v.memberId === memberId) {
                  throw new OpError('這個成員位置已綁定其他 Gmail，請先移除舊的再新增。', 400);
                }
              }
              prevEntry = entries[email] || null;
              entries[email] = {
                memberId,
                role: email === BOOTSTRAP_ADMIN_EMAIL ? 'admin' : role,
                addedAt: prevEntry?.addedAt || Date.now(),
                addedBy: session.memberId,
              };
              const nextOpen = Boolean(data?.openJoin) && Boolean(firstFreeMemberId(state.members, entries));
              tx.set(allowlistRef, { entries, openJoin: nextOpen, updatedAt: Date.now() });
              updatedEntries = entries;
              updatedOpen = nextOpen;
            });
          } catch (e) {
            if (e instanceof OpError) return json(res, e.status, { error: e.message, code: e.code });
            throw e;
          }
          allowCache = { entries: updatedEntries, openJoin: updatedOpen, at: Date.now() };
          if (prevEntry && (prevEntry.memberId !== memberId || prevEntry.role !== updatedEntries[email].role)) {
            await revokeSessionsByEmail(email);
          }
          return json(res, 200, formatAllowlist(updatedEntries, updatedOpen));
        }

        if (action === 'remove') {
          if (email === BOOTSTRAP_ADMIN_EMAIL) return json(res, 400, { error: '不能移除預設管理者帳號' });
          if (email === session.email) return json(res, 400, { error: '不能移除自己目前登入的帳號' });
          let updatedEntries = null;
          let updatedOpen = false;
          await db.runTransaction(async tx => {
            const snap = await tx.get(allowlistRef);
            const data = snap.exists ? snap.data() : {};
            const entries = data?.entries && typeof data.entries === 'object' ? { ...data.entries } : {};
            delete entries[email];
            updatedOpen = Boolean(data?.openJoin);
            tx.set(allowlistRef, { entries, openJoin: updatedOpen, updatedAt: Date.now() });
            updatedEntries = entries;
          });
          allowCache = { entries: updatedEntries, openJoin: updatedOpen, at: Date.now() };
          await revokeSessionsByEmail(email);
          return json(res, 200, formatAllowlist(updatedEntries, updatedOpen));
        }

        return json(res, 400, { error: '不認得的名單操作' });
      }

      return json(res, 404, { error: '找不到' });
    }

    // ---- GET /api/* (all protected except /healthz and /api/config above) ----
    if (p.startsWith('/api/')) {
      await init();
      const session = await requireSession(req, res);
      if (!session) return;

      if (p === '/api/me') {
        const m = state.members[session.memberId];
        let adminMeta = {};
        if (session.isAdmin) {
          const doc = await getAllowlistDoc();
          adminMeta = { openJoin: doc.openJoin, freeSlots: countFreeSlots(state.members, doc.entries) };
        }
        return json(res, 200, {
          id: session.memberId,
          isAdmin: session.isAdmin,
          name: m?.name || '',
          photo: safePhotoUrl(m?.photo),
          transitEnabled: !DISABLE_TRANSITOUS,
          ...adminMeta,
        });
      }

      if (p === '/api/state') {
        return json(res, 200, state);
      }

      if (p === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          'Connection': 'keep-alive',
        });
        const client = { res, sessionHash: session.sessionHash, memberId: session.memberId, email: session.email };
        try {
          res.write(`data: ${JSON.stringify(state)}\n\n`);
        } catch {
          return;
        }
        clients.add(client);
        req.on('close', () => clients.delete(client));
        return;
      }

      if (p === '/api/admin/allowlist') {
        if (!session.isAdmin) return json(res, 403, { error: '只有管理者可以檢視家人名單', code: 'FORBIDDEN_OP' });
        const doc = await getAllowlistDoc(true);
        return json(res, 200, formatAllowlist(doc.entries, doc.openJoin));
      }

      if (p === '/api/search' || p === '/api/rate' || p === '/api/weather' || p === '/api/hours') {
        try {
          const q = (u.searchParams.get('q') || '').trim().slice(0, 100);
          if (p === '/api/hours') {
            const lat = +u.searchParams.get('lat');
            const lng = +u.searchParams.get('lng');
            return q && Number.isFinite(lat) && Number.isFinite(lng) && lat && lng
              ? json(res, 200, await hours(q, lat, lng))
              : json(res, 400, { error: '參數不對' });
          }
          return json(res, 200, p === '/api/rate' ? await rate() : p === '/api/weather' ? await weather() : q ? await search(q) : []);
        } catch (e) {
          console.error(p, e.message);
          return json(res, 502, { error: '外部服務沒有回應' });
        }
      }

      return json(res, 404, { error: '找不到' });
    }

    // ---- Static files ----
    const cleanPath = decodeURIComponent(p === '/' ? '/index.html' : p);
    const f = path.join(PUB, path.normalize(cleanPath));
    if (f.startsWith(PUB + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      const ext = path.extname(f).toLowerCase();
      const baseMime = MIME[ext] || 'application/octet-stream';
      const contentType = TEXT_EXT.has(ext) ? `${baseMime}; charset=utf-8` : baseMime;
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
      return fs.createReadStream(f).pipe(res);
    }

    json(res, 404, { error: '找不到' });
  } catch (e) {
    if (e instanceof OpError) {
      if (!res.headersSent) return json(res, e.status, { error: e.message, code: e.code });
    }
    console.error('server error:', e.message);
    if (!res.headersSent) json(res, 500, { error: '請求處理失敗' });
  }
});

function formatAllowlist(entries, openJoin = false) {
  const list = Object.entries(entries || {})
    .map(([email, v]) => ({
      email,
      memberId: v.memberId,
      role: email === BOOTSTRAP_ADMIN_EMAIL ? 'admin' : (v.role === 'admin' ? 'admin' : 'member'),
      isBootstrap: email === BOOTSTRAP_ADMIN_EMAIL,
      autoJoined: v.addedBy === 'auto-join',
    }))
    .sort((a, b) => (state.members[a.memberId]?.order ?? 99) - (state.members[b.memberId]?.order ?? 99));
  return { entries: list, members: state.members, openJoin: Boolean(openJoin), freeSlots: countFreeSlots(state.members, entries) };
}

server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `連接埠 ${PORT} 已被占用` : e);
  process.exit(1);
});

// Listen immediately so Cloud Run startup probe passes quickly; initialize Firestore eagerly in background.
server.listen(PORT, HOST, () => {
  console.log(`hk-trip listening on ${HOST}:${PORT}`);
  init().catch(e => console.error('init error:', e.message));
});
