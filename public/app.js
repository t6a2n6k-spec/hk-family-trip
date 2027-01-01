import { CATS, PRIO, AREAS, CURRENCIES, CUR_SYM, isAnchor, areaOf, cityOfArea, estimate, toTime, weekday, addDays, schedule, optimize, optimizeGrouped, settle, parseCoords, parseHours, hoursOf, hoursText, dayHours } from './logic.js';
import { POPULAR } from './popular.js';

const CACHE_NAME = 'hk-trip-6';
const FIREBASE_CDN = 'https://www.gstatic.com/firebasejs/11.10.0';
const $ = s => document.querySelector(s), WD = '日一二三四五六', LINES = ['#0069b4', '#d3281f', '#007f47', '#b75a00', '#7d499d', '#a8005c', '#00758a'];
const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
let S = null, me = null, isAdmin = false, authReady = false, authBlocked = false, transitEnabled = false, openJoin = false, freeSlots = null;
let day = 'd1', view = 'plan', dragging = false, pressed = false, pending = false, online = true, mapAll = false;
let flt = { by: '', area: '', cat: '' }, hits = null, query = '', rateNow = null, wx = {}, cur = ls.get('cur') || 'TWD';
let es = null, offlineTimer = null, metaLoaded = false;

// ---- 小工具 ----
class Raw { constructor(s) { this.s = s; } }
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const str = v => v instanceof Raw ? v.s : Array.isArray(v) ? v.map(str).join('') : v === false || v == null ? '' : esc(v);
const h = (a, ...v) => new Raw(a.reduce((o, s, i) => o + s + (i < v.length ? str(v[i]) : ''), ''));
const put = (el, r) => { el.innerHTML = str(r); };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const list = c => Object.entries(S[c]).map(([id, v]) => ({ id, ...v }));
const members = () => list('members').sort((a, b) => a.order - b.order);
const dayIds = () => Object.keys(S.days).sort((a, b) => S.days[a].date < S.days[b].date ? -1 : 1);
const color = id => LINES[dayIds().indexOf(id) % LINES.length];
const safeUrl = u => /^https?:\/\//i.test(u || '') ? u : '';
const safePhoto = u => /^https:\/\//i.test(u || '') ? safeUrl(u) : '';
const face = (id, s = true) => {
  const m = S?.members?.[id], initial = m ? [...m.name].at(-1) : '?', photo = safePhoto(m?.photo), title = m?.name || '已移除的成員';
  if (photo) return h`<img class="face ${s ? 's' : ''}" src="${photo}" alt="${title}" title="${title}" referrerpolicy="no-referrer" data-initial="${initial}">`;
  return h`<span class="face ${s ? 's' : ''}" title="${title}">${initial}</span>`;
};
// 頭像載入失敗時退回文字圓章（避免使用內聯 onerror）。
document.addEventListener('error', e => {
  const el = e.target;
  if (el?.matches?.('img.face')) {
    const sp = document.createElement('span');
    sp.className = el.className;
    sp.title = el.title;
    sp.textContent = el.dataset.initial || '?';
    el.replaceWith(sp);
  }
}, true);

const dayOf = pid => dayIds().find(d => S.days[d].stops.some(s => s.place === pid));
const md = d => `${+d.slice(5, 7)}/${+d.slice(8)}`;
const dur = m => m < 60 ? `${m} 分` : `${Math.floor(m / 60)} 小時${m % 60 ? ` ${m % 60} 分` : ''}`;
const rate = () => S.trip.rate || rateNow?.twd || null;
const ratesObj = () => ({ twd: rate(), cny: rateNow?.cny || null, mop: rateNow?.mop || null });
const areaOpts = () => Object.fromEntries(AREAS.map(a => [a, a]));
const opts = (o, v) => Object.entries(o).map(([k, t]) => h`<option value="${k}" ${k === String(v ?? '') ? new Raw('selected') : ''}>${t}</option>`);
const shareUrl = () => { const u = new URL(location.origin + '/'); u.searchParams.set('openExternalBrowser', '1'); return u.toString(); };
const isInAppBrowser = () => /Line\/|FBAN|FBAV|Instagram|MicroMessenger|Twitter|Threads|WebView|;\s*wv\)/i.test(navigator.userAgent || '');

let tt;
function toast(msg, act, fn) {
  const t = $('#toast');
  put(t, h`<span>${msg}</span>${act && h`<button>${act}</button>`}`);
  t.classList.add('on');
  if (act) t.querySelector('button').onclick = () => { t.classList.remove('on'); fn(); };
  clearTimeout(tt);
  tt = setTimeout(() => t.classList.remove('on'), act ? 8000 : 3500);
}

async function clearOfflineCache() {
  try {
    if (!globalThis.caches) return;
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('hk-trip-')).map(async k => {
      const c = await caches.open(k);
      await c.delete('/api/state');
    }));
  } catch {}
}

function stopSSE() {
  clearTimeout(offlineTimer);
  offlineTimer = null;
  if (es) {
    try { es.close(); } catch {}
    es = null;
  }
}

function handleAuthLost(status, msg) {
  authBlocked = true;
  authReady = false;
  me = null;
  isAdmin = false;
  openJoin = false;
  freeSlots = null;
  S = null;
  stopSSE();
  clearOfflineCache();
  if (dlg.open) dlg.close();
  showAuthGate(status === 403 ? 'denied' : 'login', msg || '');
}

async function api(url, body) {
  const r = await fetch(url, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(j.error || `HTTP ${r.status}`);
    err.status = r.status;
    err.code = j.code;
    if (r.status === 401 || (r.status === 403 && j.code === 'NOT_ALLOWED')) {
      handleAuthLost(r.status, j.error);
    }
    throw err;
  }
  return j;
}

async function send(...ops) {
  if (!me) { toast('目前是離線唯讀模式，連網並登入後才能修改。'); return false; }
  try { take(await api('/api/ops', ops)); return true; }
  catch (e) {
    if (e.status === 401 || e.code === 'NOT_ALLOWED') return false;
    toast(e instanceof TypeError ? '連不上伺服器，這次修改沒有存到。' : `沒有存到：${e.message}`);
    render();
    return false;
  }
}

function take(s, cacheCopy = true) {
  if (!s) return;
  if (S && s.rev < S.rev) return;
  S = s;
  if (!S.days[day]) day = dayIds()[0];
  // me 一律由後端 /api/me 決定，不退回 m1。
  render();
  if (cacheCopy) {
    globalThis.caches?.open(CACHE_NAME).then(c => c.put('/api/state', new Response(JSON.stringify(s), { headers: { 'Content-Type': 'application/json' } }))).catch(() => {});
  }
}

// ---- 登入畫面 ----
function showAuthGate(mode = 'login', detail = '') {
  const gate = $('#authgate');
  const inApp = isInAppBrowser();
  const link = shareUrl();
  gate.hidden = false;
  if (mode === 'loading') {
    put(gate, h`<div class="authcard"><img class="authicon" src="/icon.svg" alt=""><h1>香港家庭旅行</h1><p class="sub">正在確認登入狀態…</p></div>`);
    return;
  }
  if (mode === 'denied') {
    put(gate, h`<div class="authcard"><img class="authicon" src="/icon.svg" alt=""><h1>無法進入</h1>
      <p class="sub">${detail || '這個 Google 帳號尚未在家庭名單內，請聯繫管理者加入後再試一次。'}</p>
      <button class="btn" data-act="login">換其他 Google 帳號登入</button>
      <p class="mute" style="margin-top:14px">若你確定已被加入名單，請確認登入的是同一個 Gmail 帳號。</p></div>`);
    return;
  }
  if (mode === 'offline') {
    put(gate, h`<div class="authcard"><img class="authicon" src="/icon.svg" alt=""><h1>目前沒有網路</h1>
      <p class="sub">這台裝置還沒有離線行程副本，請連網並登入後即可自動保存離線副本。</p>
      <button class="btn" data-act="retryboot">重新連線</button></div>`);
    return;
  }
  if (mode === 'error') {
    put(gate, h`<div class="authcard"><img class="authicon" src="/icon.svg" alt=""><h1>載入失敗</h1>
      <p class="sub">${detail || '畫面載入時發生錯誤，請重新連線或重新整理頁面。'}</p>
      <button class="btn" data-act="retryboot">重新連線</button></div>`);
    return;
  }
  put(gate, h`<div class="authcard"><img class="authicon" src="/icon.svg" alt=""><h1>香港家庭旅行</h1>
    <p class="sub">家人專用行程規劃，請用 Google 登入</p>
    ${inApp && h`<div class="note"><b>請用 Safari 或 Chrome 開啟</b><br>偵測到你正在 LINE 或 App 內建瀏覽器中，Google 不允許在此登入。<div class="row wrap" style="margin-top:8px"><button type="button" class="btn quiet sm" data-act="copyshare">複製連結</button><a class="btn sm" href="${link}" target="_blank" rel="noopener noreferrer">用外部瀏覽器開啟</a></div></div>`}
    <button class="btn" data-act="login">使用 Google 帳號登入</button>
    ${detail && h`<p class="err">${detail}</p>`}
    <p class="mute" style="margin-top:14px">只有管理者加入名單的家人能檢視與編輯行程。</p></div>`);
}

let fbAuthPromise = null;
async function loadFirebaseAuth() {
  if (!fbAuthPromise) {
    fbAuthPromise = (async () => {
      const cfg = await fetch('/api/config').then(r => { if (!r.ok) throw new Error('讀取設定失敗'); return r.json(); });
      if (!cfg?.apiKey || !cfg?.authDomain || !cfg?.projectId) throw new Error('登入設定尚未完成');
      const [{ initializeApp }, authMod] = await Promise.all([
        import(`${FIREBASE_CDN}/firebase-app.js`),
        import(`${FIREBASE_CDN}/firebase-auth.js`),
      ]);
      const app = initializeApp(cfg);
      return { auth: authMod.getAuth(app), authMod };
    })().catch(e => { fbAuthPromise = null; throw e; });
  }
  return fbAuthPromise;
}

async function signInWithGoogle() {
  if (location.hostname === '127.0.0.1') {
    const u = new URL(location.href);
    u.hostname = 'localhost';
    location.replace(u.toString());
    return;
  }
  const btn = $('#authgate [data-act=login]');
  if (btn) { btn.disabled = true; btn.textContent = '登入中…'; }
  try {
    const { auth, authMod } = await loadFirebaseAuth();
    const provider = new authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const cred = await authMod.signInWithPopup(auth, provider);
    const idToken = await cred.user.getIdToken();
    const r = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    const j = await r.json().catch(() => ({}));
    // 伺服器已完成驗簽並發放 HttpOnly session cookie，立即登出前端 Firebase SDK。
    await authMod.signOut(auth).catch(() => {});
    if (!r.ok) {
      await clearOfflineCache();
      showAuthGate(r.status === 403 ? 'denied' : 'login', j.error || '登入失敗，請稍後再試。');
      return;
    }
    authBlocked = false;
    me = j.me.id;
    isAdmin = !!j.me.isAdmin;
    transitEnabled = !!j.transitEnabled;
    if (isAdmin) { openJoin = !!j.openJoin; freeSlots = j.freeSlots ?? null; }
    await loadStateAndStart();
  } catch (e) {
    const code = e?.code || '';
    if (code === 'auth/popup-blocked' || code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request' || code === 'auth/unauthorized-domain') {
      const msg = code === 'auth/unauthorized-domain'
        ? '這個網址尚未完成登入網域授權，請稍後重新整理再試。'
        : '登入視窗被瀏覽器攔截或關閉了。';
      showAuthGate('login', msg);
      const card = $('#authgate .authcard');
      if (card) {
        const a = document.createElement('a');
        a.className = 'btn quiet sm';
        a.style.marginTop = '8px';
        a.href = shareUrl();
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = '在新視窗開啟登入';
        card.append(a);
      }
      return;
    }
    showAuthGate('login', e?.message || 'Google 登入失敗，請再試一次。');
  }
}

async function logout() {
  stopSSE();
  try { await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch {}
  me = null;
  isAdmin = false;
  openJoin = false;
  freeSlots = null;
  authReady = false;
  authBlocked = true;
  S = null;
  metaLoaded = false;
  await clearOfflineCache();
  showAuthGate('login', '');
}

// ---- 路線 ----
const legCache = new Map(), legBusy = new Set();
const legKey = (a, b, mode, date, t) => [a.lat, a.lng, b.lat, b.lng, mode, date, Math.floor(t / 30)].join('|');
const legFor = date => (a, b, mode, t) => { const c = legCache.get(legKey(a, b, mode, date, t)); return c && c !== 'none' ? c : { ...estimate(a, b, mode), checked: c === 'none' }; };
const plan = id => schedule(S.days[id], S.places, legFor(S.days[id].date));
async function fillLegs(id) {
  if (!transitEnabled || legBusy.has(id) || !online || !me || authBlocked) return;
  legBusy.add(id);
  try {
    for (let n = 0; n < 60 && S?.days?.[id] && !authBlocked; n++) {
      const d = S.days[id], p = plan(id), L = [...p.rows, ...(p.last ? [p.last] : [])].find(x => x.leg && !legCache.has(legKey(x.from, x.p, x.mode, d.date, x.depart)));
      if (!L) break;
      const k = legKey(L.from, L.p, L.mode, d.date, L.depart);
      try {
        const r = await api('/api/route', { from: { lat: L.from.lat, lng: L.from.lng }, to: { lat: L.p.lat, lng: L.p.lng }, mode: L.mode, date: d.date, time: toTime(L.depart) });
        legCache.set(k, r || 'none');
      } catch (e) {
        if (e.status === 401 || e.status === 403) return;
        legCache.set(k, 'none');
        setTimeout(() => legCache.delete(k), 60000);
      }
      if (id === day && S) render();
    }
  } finally { legBusy.delete(id); }
}
const gmode = { walk: 'walking', transit: 'transit', taxi: 'driving' };
const gdir = (a, b, m) => `https://www.google.com/maps/dir/?api=1&origin=${a.lat},${a.lng}&destination=${b.lat},${b.lng}&travelmode=${gmode[m]}`;
const gnav = p => `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}`;
const RIDE = { '荃灣綫': '#d3281f', '觀塘綫': '#007f47', '港島綫': '#0069b4', '將軍澳綫': '#7d499d', '東涌綫': '#b75a00', '機場快綫': '#00737a', '東鐵綫': '#2f7fa8', '屯馬綫': '#8a3b0f', '南港島綫': '#6f7a00', '迪士尼綫': '#c0457f' };

// ---- 畫面 ----
// 手指或滑鼠按著、拖曳中、下拉選單開著時先不重畫，否則點擊會落空、選單會被關掉。
const busy = () => dragging || pressed || !!document.activeElement?.matches?.('#pool select, #day select, #day input');
const flush = () => { if (pending && !busy()) render(); };
document.addEventListener('pointerdown', () => { pressed = true; }, true);
for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, () => setTimeout(() => { pressed = false; flush(); }, 80), true);
document.addEventListener('focusout', () => setTimeout(flush));
document.addEventListener('change', e => { if (e.target.matches('#pool select, #day select')) e.target.blur(); }, true);
function render() {
  if (!S) return;
  if (busy()) { pending = true; return; }
  pending = false;
  const f = document.activeElement, keep = f?.id && f.closest('#pool,#day,#money,#prep') ? [f.id, f.selectionStart] : null;
  const typed = [...document.querySelectorAll('.tasks input[name]')].map(i => [i.id, i.value]);
  document.body.dataset.view = view;
  top_(); nav(); pool(); dayView(); money(); prep(); drawMap();
  for (const [id, v] of typed) { const e = document.getElementById(id); if (e) e.value = v; }
  if (keep) { const e = document.getElementById(keep[0]); if (e) { e.focus(); try { e.setSelectionRange(keep[1], keep[1]); } catch {} } }
  fillLegs(day); fillHours();
}
function top_() {
  const d = dayIds(), first = S.days[d[0]].date, last = S.days[d.at(-1)].date, today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Hong_Kong' });
  const left = Math.round((Date.parse(first) - Date.parse(today)) / 864e5);
  const my = me && S.members[me];
  put($('#top'), h`<button class="title grow" data-act="settings" aria-label="行程設定"><h1>${S.trip.title}</h1><span class="when">${md(first)}–${md(last)}，${online ? (left > 0 ? `還有 ${left} 天` : today <= last ? '旅行中' : '已結束') : '離線，只能看'}</span></button>
  ${my && h`<div class="mebox"><button class="mechip" data-act="settings" aria-label="我的設定（${my.name}）">${face(me, false)}<span class="mename">${my.name}</span></button><button class="logoutbtn" data-act="logout">登出</button></div>`}`);
  document.title = S.trip.title;
}
function nav() {
  const wide = ['pool', 'day', 'map', 'plan'].includes(view), items = [['plan', '規劃', 'wide'], ['pool', '想去', 'narrow'], ['day', '行程', 'narrow'], ['map', '地圖', 'narrow'], ['money', '分帳', ''], ['prep', '準備', '']];
  put($('#nav'), items.map(([v, t, c]) => h`<button class="${c}" data-act="view" data-id="${v}" aria-current="${(v === 'plan' ? wide : v === view || (v === 'pool' && view === 'plan')) ? 'page' : 'false'}">${t}</button>`));
}
const voters = pid => members().filter(m => S.votes[pid + '_' + m.id]);
function pool() {
  const all = list('places'), wants = all.filter(p => !isAnchor(p)), anchors = all.filter(isAnchor), rank = { must: 0, want: 1, backup: 2 };
  const free = wants.filter(p => !dayOf(p.id) && (!flt.by || p.by === flt.by) && (!flt.area || p.area === flt.area) && (!flt.cat || p.cat === flt.cat))
    .sort((a, b) => rank[a.prio] - rank[b.prio] || voters(b.id).length - voters(a.id).length || a.at - b.at);
  const waiting = wants.filter(p => !dayOf(p.id)).length;
  put($('#pool'), h`<div class="row"><h2 class="grow">想去的地方</h2><button class="btn quiet sm" data-act="popular">熱門景點</button></div>
  <form class="find" data-form="search"><div class="row"><input id="q" name="q" value="${query}" placeholder="店名、景點，或貼上地圖連結" aria-label="搜尋地點" autocomplete="off"><button class="btn">搜尋</button></div>
  ${hits && h`<div class="hits">${hits === 'busy' ? h`<p class="mute">搜尋中…</p>` : hits.length ? hits.map((x, i) => h`<button type="button" data-act="hit" data-id="${i}"><b>${x.name}</b><br><span class="mute">${x.addr}</span></button>`) : h`<p class="mute">找不到。換英文名或附近地標試試，也可以在地圖上按右鍵（手機長按）直接加。</p>`}<button type="button" data-act="nohits" class="mute">關閉結果</button></div>`}</form>
  ${wants.length ? h`<div class="filters"><select data-flt="by" aria-label="誰想去的">${opts({ '': '所有人', ...Object.fromEntries(members().map(m => [m.id, m.name])) }, flt.by)}</select><select data-flt="area" aria-label="分區">${opts({ '': '所有分區', ...areaOpts() }, flt.area)}</select><select data-flt="cat" aria-label="類別">${opts({ '': '所有類別', sight: '景點', food: '正餐', snack: '小吃', shop: '購物', night: '夜景' }, flt.cat)}</select></div>`
      : h`<div class="empty"><h3>還沒有人加景點</h3><p class="mute">在上方搜尋店名、貼上 Google 地圖連結，或點「熱門景點」挑選加入。</p></div>`}
  <ul id="poolist">${free.map(p => { const v = voters(p.id), mine = me && v.some(m => m.id === me), n = list('comments').filter(c => c.place === p.id).length; return h`<li class="want ${p.prio}" data-pid="${p.id}"><button class="name" data-act="place" data-id="${p.id}">${p.name}</button><div class="meta-row"><span class="mute">${p.area}，${CATS[p.cat]}，${PRIO[p.prio]}${n ? `，${n} 則留言` : ''}</span><a class="navlink" href="${gnav(p)}" target="_blank" rel="noopener" aria-label="從我現在位置導航到${p.name}">從我這導航</a></div>
    <div class="row">${face(p.by)}<button class="vote" data-act="vote" data-id="${p.id}" aria-pressed="${!!mine}" aria-label="我也想去，目前 ${v.length} 票" title="${v.map(m => m.name).join('、')}">♥ ${v.length}</button><select data-assign="${p.id}" aria-label="把${p.name}排進哪一天"><option value="">排進…</option>${dayIds().map((d, i) => h`<option value="${d}">第 ${i + 1} 天</option>`)}</select></div></li>`; })}</ul>
  ${wants.length > 0 && !free.length && h`<p class="mute">${waiting ? '沒有符合篩選的地點。' : '全部都排進行程了。'}</p>`}
  <h3 style="margin:22px 0 8px">住宿與交通點</h3><ul class="tbl">${anchors.map(p => h`<li><button class="grow" data-act="place" data-id="${p.id}">${p.name}</button><a class="navlink" href="${gnav(p)}" target="_blank" rel="noopener" aria-label="從我現在位置導航到${p.name}">導航</a><span class="mute">${CATS[p.cat]}</span></li>`)}</ul>
  ${!anchors.some(p => p.cat === 'stay') && h`<p class="mute">還沒設定飯店。搜尋飯店，類別選「住宿」，會自動設成每天的起終點。</p>`}`);
  sortable('#poolist');
}
function legRow(x, act, legTarget) {
  const l = x.leg; if (!l) return '';
  const modeLabel = { walk: '步行', transit: '搭車', taxi: '計程車' }[l.mode] || '移動';
  return h`<div class="leg"><div class="row"><select data-${new Raw(act)} aria-label="交通方式">${opts({ auto: '自動', transit: '大眾運輸', walk: '步行', taxi: '計程車' }, x.mode)}</select><span>${l.manual ? h`<b>${l.min} 分</b><span class="manual-tag">手動</span>` : h`${modeLabel} ${l.estimated ? '約 ' : ''}${l.min} 分`}</span><span class="leg-actions"><button type="button" class="legbtn" data-act="legtime" data-id="${legTarget}">${l.manual ? '改時間' : '設時間'}</button><a href="${gdir(x.from, x.p, l.mode)}" target="_blank" rel="noopener">Google 地圖</a></span></div>
  ${l.manual && l.manualNote && h`<div>${l.manualNote}</div>`}
  ${!l.manual && l.mode === 'transit' && l.legs.filter(r => r.mode !== 'WALK').map(r => h`<span class="ride" style="--r:${RIDE[r.name] || '#4d606b'}" title="${r.from} 到 ${r.to}">${r.name} ${r.min} 分</span>`)}
  ${!l.manual && l.mode === 'taxi' && !l.estimated && h`<div>未計塞車，含等車 5 分</div>`}
  ${!l.manual && l.estimated && h`<div>${transitEnabled ? (l.checked ? '查不到班次，用距離估算' : '正在查班次…') : '距離估算，點「Google 地圖」查完可按「設時間」填入'}</div>`}</div>`;
}
function dayView() {
  const ids = dayIds(), d = S.days[day], i = ids.indexOf(day), P = plan(day), w = wx[d.date], anchors = Object.fromEntries(list('places').filter(isAnchor).map(p => [p.id, p.name]));
  const start = S.places[d.startId], n = P.rows.length;
  $('#day').style.setProperty('--dc', color(day));
  put($('#day'), h`<div class="days">${ids.map((x, k) => h`<button data-act="day" data-id="${x}" data-daytab="${x}" style="--c:${color(x)}" aria-current="${x === day}"><span class="bar"></span><span class="dot"></span><b>第 ${k + 1} 天</b><span class="mute">${md(S.days[x].date)} <span class="wd">週${WD[weekday(S.days[x].date)]}</span></span></button>`)}</div>
  <div class="dayhead"><h2>${md(d.date)} 週${WD[weekday(d.date)]}</h2><span class="mute">${w ? `${w.lo}–${w.hi}°C，${w.text}` : '天氣：出發前 9 天內才有預報'}</span></div>
  <div class="set"><label>出發<input type="time" data-day="startTime" value="${d.startTime}"></label><label>起點<select data-day="startId">${opts({ '': '不設定', ...anchors }, d.startId)}</select></label><label>終點<select data-day="endId">${opts({ '': '不設定', ...anchors }, d.endId)}</select></label></div>
  ${n > 0 && h`<div class="sum"><span>結束 <b>${toTime(P.end)}</b>${P.end >= 1440 && h` <span class="warn">隔天</span>`}</span><span>交通 <b>${dur(P.travel)}</b></span><span>停留 <b>${dur(P.stay)}</b></span></div>
  <div class="row wrap" style="margin-bottom:14px"><button class="btn sm" data-act="optimize" ${n < 2 && new Raw('disabled')}>順路排序</button><a class="btn quiet sm" style="text-decoration:none" target="_blank" rel="noopener" href="${'https://www.google.com/maps/dir/' + [start, ...P.rows.map(r => r.p), P.last?.p].filter(Boolean).map(p => `${p.lat},${p.lng}`).join('/')}">在 Google 地圖看整天</a></div>`}
  <div class="line">${start && h`<div class="end first"><div class="stn" data-n=""><b class="time">${d.startTime}</b> 從 ${start.name} 出發</div></div>`}
  <ul id="stops">${P.rows.map((r, k) => { const id = d.stops.find(s => S.places[s.place] === r.p).place; return h`<li class="stop" data-pid="${id}">${legRow(r, `leg="${id}"`, id)}<div class="stn" data-n="${k + 1}"><div class="row"><button class="name grow" data-act="place" data-id="${id}">${r.p.name}</button><span class="time">${toTime(r.arrive)}–${toTime(r.leave)}</span></div>
    ${r.warn.map(x => h`<div class="warn">${x}</div>`)}${r.p.note && h`<div class="mute">${r.p.note}</div>`}
    <div class="row stopbtns"><span class="mute grow">停留 ${dur(+r.p.stay || 0)}${r.today?.length ? `，營業 ${dayHours(r.today)}` : ''}</span><a class="navlink" href="${gnav(r.p)}" target="_blank" rel="noopener" aria-label="從我現在位置導航到${r.p.name}">導航</a><button data-act="up" data-id="${id}" aria-label="往前移" ${!k && new Raw('disabled')}>↑</button><button data-act="down" data-id="${id}" aria-label="往後移" ${k === n - 1 && new Raw('disabled')}>↓</button><button data-act="unplan" data-id="${id}" aria-label="放回想去清單">✕</button></div></div></li>`; })}</ul>
  ${!n && h`<p class="drophint">把想去的地方拖到這裡，或用「排進…」選第 ${i + 1} 天。</p>`}
  ${P.last && h`<div class="end last">${legRow(P.last, 'endleg="1"', '__end__')}<div class="stn" data-n=""><b class="time">${toTime(P.last.arrive)}</b> 抵達 ${P.last.p.name}</div></div>`}</div>
  ${n > 0 && h`<p class="mute">${transitEnabled ? h`班次資料：<a href="https://transitous.org/sources/" target="_blank" rel="noopener">Transitous</a>。標「約」的是距離估算。` : '交通時間預設為距離估算（標「約」），實際路線請以 Google 地圖為準，也可按「設時間」填入真實分鐘數。'}</p>`}`);
  sortable('#stops');
}
function sortable(sel) {
  const el = $(sel); if (!el) return;
  new Sortable(el, {
    group: 'places', draggable: '[data-pid]', animation: 130, forceFallback: true, fallbackOnBody: true, fallbackTolerance: 5, delay: 200, delayOnTouchOnly: true, filter: 'select,.vote,.stopbtns button', preventOnFilter: false,
    onStart() { dragging = true; },
    onMove(e, o) { markTab(o); },
    onEnd(e) {
      dragging = false; const tab = markTab(e.originalEvent); document.querySelectorAll('.over').forEach(x => x.classList.remove('over'));
      const place = e.item.dataset.pid;
      if (tab) { send({ op: 'move', place, day: tab.dataset.daytab }); return; }
      if (e.from === e.to && (e.from.id === 'poolist' || e.oldDraggableIndex === e.newDraggableIndex)) return render();
      send({ op: 'move', place, day: e.to.id === 'stops' ? day : null, index: e.newDraggableIndex });
    },
  });
}
function markTab(o) {
  const t = o?.changedTouches?.[0] || o; if (!t || t.clientX == null) return null;
  const tab = document.elementFromPoint(t.clientX, t.clientY)?.closest?.('[data-daytab]') || null;
  document.querySelectorAll('[data-daytab]').forEach(x => x.classList.toggle('over', x === tab)); return tab;
}
document.addEventListener('pointermove', e => { if (dragging) markTab(e); });

function money() {
  const ex = list('expenses').sort((a, b) => b.date < a.date ? -1 : b.date > a.date ? 1 : b.at - a.at), R = ratesObj(), r = R.twd, M = members();
  const ids = [...new Set([...M.map(m => m.id), ...ex.flatMap(e => [e.payer, ...e.for])])], out = r && settle(ex, ids, R);
  const f = twd => cur === 'TWD' ? `NT$${Math.round(twd).toLocaleString()}` : `HK$${(twd / r).toFixed(1)}`, nm = id => S.members[id]?.name || '已移除的成員';
  const extraRates = [R.cny && `1 HKD ≈ ${R.cny.toFixed(3)} CNY`, R.mop && `1 HKD ≈ ${R.mop.toFixed(3)} MOP`].filter(Boolean).join('、');
  const missingForeign = ex.some(e => (e.cur === 'CNY' && !R.cny) || (e.cur === 'MOP' && !R.mop));
  put($('#money'), h`<div><section><div class="row wrap"><h2 class="grow">分帳</h2><button class="btn quiet sm" data-act="cur">改用${cur === 'TWD' ? '港幣' : '台幣'}顯示</button><button class="btn sm" data-act="expense">記一筆</button></div>
  <p class="mute">${r ? h`1 港幣 = ${r.toFixed(3)} 台幣（${S.trip.rate ? '自己設定' : h`今日參考匯率，<a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Exchange Rate API</a>`}）${extraRates ? `；${extraRates}` : ''}` : '還拿不到匯率，請管理者到行程設定手動填。'} ${isAdmin && h`<button data-act="settings" style="text-decoration:underline">修改</button>`}</p>
  ${missingForeign && h`<p class="warn">目前離線或尚未拿到人民幣／澳門元匯率，相關花費暫未計入總額。</p>`}
  ${!ex.length ? h`<div class="empty"><h3>還沒有花費</h3><p class="mute">誰先付錢就記一筆，這裡會算出最後誰該給誰多少。</p></div>` : r ? h`<p>全家共花 <b class="num" style="font-size:22px">${f(out.total)}</b>，平均每人 ${f(out.total / M.length)}</p>
  <h3 style="margin:18px 0 8px">這樣轉就結清</h3>${out.pays.length ? out.pays.map(p => h`<div class="pay">${face(p.from)} ${nm(p.from)} 給 ${face(p.to)} ${nm(p.to)}<span class="num">${f(p.twd)}</span></div>`) : h`<p class="mute">目前沒有人欠錢。</p>`}` : ''}</section>
  ${ex.length > 0 && h`<section><h2>花費紀錄</h2><ul class="tbl">${ex.map(e => h`<li>${face(e.payer)}<button class="grow" data-act="expense" data-id="${e.id}"><b>${e.title}</b><br><span class="mute">${md(e.date)}，${nm(e.payer)}付，${e.for.length} 人分</span></button><span class="num">${CUR_SYM[e.cur] || e.cur}${(+e.amount).toLocaleString()}</span></li>`)}</ul></section>`}</div>`);
}
const BK = { flight: '機票', hotel: '住宿', ticket: '門票', food: '餐廳', other: '其他' }, TG = { before: '出發前', pack: '行李', buy: '採買' };
function openJoinBox(on, slots) {
  const full = slots === 0;
  const slotsTxt = slots == null ? '' : (full ? '（名額已滿）' : `（剩 ${slots} 個名額，滿額自動關閉）`);
  return h`<div class="openjoin-box ${on ? 'on' : ''}">
    <div class="grow">
      <b>${on ? '開放家人自動加入中' : '目前僅限名單內登入'}${slotsTxt}</b>
      <span class="mute">${on ? '家人用 Google 登入會自動綁定空位並記住，之後不用重登；全員進來後請關閉或等滿額自動上鎖。' : '開啟後，家人不用先填 Gmail，點連結直接用 Google 登入就會自動加入並記住。'}</span>
    </div>
    <button type="button" class="btn ${on ? 'quiet' : ''} sm" data-act="toggleopenjoin" ${!on && full && new Raw('disabled')}>${on ? '立即關閉' : (full ? '名額已滿' : '開啟自動加入')}</button>
  </div>`;
}
function prep() {
  const b = list('bookings').sort((a, z) => (a.date + a.time) < (z.date + z.time) ? -1 : 1), t = list('tasks').sort((a, z) => a.at - z.at), link = shareUrl();
  put($('#prep'), h`<div><section><div class="row"><h2 class="grow">訂位與票券</h2><button class="btn sm" data-act="booking">加一筆</button></div>${b.length ? h`<ul class="tbl">${b.map(x => h`<li><span class="mute" style="width:44px">${BK[x.type]}</span><button class="grow" data-act="booking" data-id="${x.id}"><b>${x.title}</b><br><span class="mute">${[x.date && md(x.date), x.time, x.code && `代號 ${x.code}`, x.note].filter(Boolean).join('，')}</span></button>${safeUrl(x.url) && h`<a href="${safeUrl(x.url)}" target="_blank" rel="noopener">開啟</a>`}</li>`)}</ul>` : h`<div class="empty"><h3>還沒有訂位資料</h3><p class="mute">把機票、飯店、門票的時間和訂位代號放這裡，全家都查得到。</p></div>`}</section>
  <section><div class="row wrap"><h2 class="grow">準備清單</h2>${!t.length && h`<button class="btn quiet sm" data-act="starter">加入常用項目</button>`}</div><div class="tasks">${Object.entries(TG).map(([g, name]) => h`<div><h3 style="margin-bottom:8px">${name}</h3><ul class="tbl">${t.filter(x => x.group === g).map(x => h`<li class="${x.done ? 'done' : ''}"><input type="checkbox" id="t-${x.id}" data-done="${x.id}" ${x.done && new Raw('checked')} aria-label="${x.text}"><span class="grow">${x.text}</span>${x.who && face(x.who)}<button data-act="deltask" data-id="${x.id}" aria-label="刪除${x.text}" class="mute">✕</button></li>`)}</ul><form data-form="task" data-group="${g}" class="row" style="margin-top:8px"><input id="new-${g}" name="text" placeholder="新增項目" aria-label="新增${name}項目" required maxlength="80"><button class="btn quiet">新增</button></form></div>`)}</div></section>
  <section><h2>傳給家人（LINE 適用）</h2><div class="sharebox"><code>${link}</code><button class="btn quiet sm" data-act="copyshare">複製連結</button>${isAdmin && h`<button class="btn sm" data-act="allowlist">管理家人名單</button>`}</div>${isAdmin && openJoinBox(openJoin, freeSlots)}<p class="mute" style="margin-top:6px">附上 <code>?openExternalBrowser=1</code> 可讓 LINE 改用 Safari／Chrome 開啟，避免無法登入 Google。</p></section>
  <section><h2>帶著走</h2><div class="row wrap"><button class="btn quiet" data-act="print">列印或存成 PDF</button><button class="btn quiet" data-act="export">下載備份檔</button>${isAdmin && h`<button class="btn quiet" data-act="import">從備份檔還原</button>`}</div></section></div>`);
}

// ---- 地圖 ----
const map = L.map('map', { zoomControl: false }).setView([22.3, 114.12], 11);
L.control.zoom({ position: 'bottomright' }).addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 貢獻者' }).addTo(map);
const layer = L.layerGroup().addTo(map), myLocLayer = L.layerGroup().addTo(map); let fitted = '', locating = false;
new ResizeObserver(() => map.invalidateSize()).observe($('#map'));
function decode(s, prec) { const o = [], f = 10 ** prec; let i = 0, a = 0, b = 0; const n = () => { let r = 0, sh = 0, c; do { c = s.charCodeAt(i++) - 63; r += (c & 31) * 2 ** sh; sh += 5; } while (c >= 32); return r % 2 ? -(r + 1) / 2 : r / 2; }; while (i < s.length) { a += n(); b += n(); o.push([a / f, b / f]); } return o; }
function locateMe() {
  if (!navigator.geolocation) return toast('這個瀏覽器不支援定位功能。');
  if (locating) return;
  locating = true;
  toast('正在取得你的位置…');
  navigator.geolocation.getCurrentPosition(pos => {
    locating = false;
    const { latitude: lat, longitude: lng, accuracy } = pos.coords;
    myLocLayer.clearLayers();
    if (Number.isFinite(accuracy) && accuracy > 0) {
      L.circle([lat, lng], { radius: Math.min(accuracy, 1000), color: '#1a73e8', weight: 1, fillColor: '#1a73e8', fillOpacity: 0.14 }).addTo(myLocLayer);
    }
    L.circleMarker([lat, lng], { radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 }).bindTooltip('你目前的位置').addTo(myLocLayer);
    map.invalidateSize({ animate: false });
    map.setView([lat, lng], Math.max(map.getZoom(), 15));
  }, err => {
    locating = false;
    const msg = err.code === 1 ? '沒有允許定位權限，請到瀏覽器設定開啟。'
      : err.code === 3 ? '定位逾時，請到室外或稍後再試。'
        : '暫時無法取得位置。';
    toast(msg);
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 });
}
function pin(p, id, cls, text, c) {
  const m = L.marker([p.lat, p.lng], { icon: L.divIcon({ className: '', html: str(h`<div class="pin ${cls}" style="--c:${c || '#56666f'}">${text}</div>`), iconSize: [30, 30], iconAnchor: [15, 15] }), title: p.name, zIndexOffset: c ? 500 : 0 }).addTo(layer);
  m.bindPopup(str(h`<b class="name">${p.name}</b><br><span class="mute">${p.area}，${CATS[p.cat]}</span><div class="popbtns"><button class="btn sm" data-act="place" data-id="${id}">看內容</button><a class="btn quiet sm" href="${gnav(p)}" target="_blank" rel="noopener">從我這導航</a></div>`));
}
function drawMap() {
  put($('#mapctl'), h`<button data-act="mapday" aria-pressed="${!mapAll}">第 ${dayIds().indexOf(day) + 1} 天</button><button data-act="mapall" aria-pressed="${mapAll}">全部</button><button data-act="locate" title="顯示目前位置" aria-label="定位我">定位我</button>`);
  if (map.getContainer().querySelector('.leaflet-popup')) return;
  layer.clearLayers(); const pts = []; let drawn = 0;
  for (const id of dayIds()) {
    if (!mapAll && id !== day) continue;
    const P = plan(id), c = color(id);
    for (const x of [...P.rows, ...(P.last ? [P.last] : [])]) if (x.leg) {
      const real = x.leg.legs.filter(l => l.geo);
      if (real.length) for (const l of real) { const g = decode(l.geo, l.prec); drawn++; pts.push(...g); L.polyline(g, { color: c, weight: l.mode === 'WALK' ? 4 : 7, opacity: .9, dashArray: l.mode === 'WALK' ? '1 8' : null }).addTo(layer); }
      else L.polyline([[x.from.lat, x.from.lng], [x.p.lat, x.p.lng]], { color: c, weight: 3, dashArray: '6 8' }).addTo(layer);
    }
    P.rows.forEach((r, k) => { pin(r.p, S.days[id].stops.find(s => S.places[s.place] === r.p).place, '', k + 1, c); pts.push([r.p.lat, r.p.lng]); });
  }
  for (const p of list('places')) if (isAnchor(p)) { pin(p, p.id, '', p.cat === 'stay' ? '宿' : '站', '#14324a'); if (mapAll || [S.days[day].startId, S.days[day].endId].includes(p.id)) pts.push([p.lat, p.lng]); } else if (!dayOf(p.id)) { pin(p, p.id, `want ${p.prio}`, S.members[p.by] ? [...S.members[p.by].name].at(-1) : '?'); if (!S.days[day].stops.length || mapAll) pts.push([p.lat, p.lng]); }
  const key = [mapAll, day, S.days[day].stops.length, drawn].join(); if (key !== fitted && pts.length && $('#map').clientWidth) { fitted = key; map.invalidateSize({ animate: false }); map.fitBounds(pts, { padding: [50, 50], maxZoom: 15, animate: false }); }
}
map.on('popupclose', () => setTimeout(drawMap));
map.on('contextmenu', e => placeForm(null, { lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6), name: '' }));

// ---- 對話框 ----
const dlg = $('#dlg'); let onSubmit = null;
function open(r, fn) { put(dlg, r); onSubmit = fn; if (!dlg.open) dlg.showModal(); }
const close = () => dlg.close();
dlg.addEventListener('click', e => { if (e.target === dlg) close(); });
const val = f => Object.fromEntries(new FormData(f));
const foot = del => h`<div class="foot">${del && h`<button type="button" class="btn bad" data-act="${del}">刪除</button>`}<button type="button" class="btn quiet" data-act="close">取消</button><button class="btn">儲存</button></div>`;
const memberOpts = () => Object.fromEntries(members().map(m => [m.id, m.name]));

const STAYS = { 30: '30 分', 60: '1 小時', 90: '1.5 小時', 120: '2 小時', 180: '3 小時', 240: '半天（4 小時）', 480: '整天（8 小時）' };
function hoursEditor(hs) {
  return h`<div class="hrs">${[1, 2, 3, 4, 5, 6, 0].map(d => { const v = hs?.[d], st = !v ? '' : v.length ? 'open' : 'off', two = v?.length > 1; return h`<div class="hr" data-d="${d}" data-st="${st}"><b>${WD[d]}</b><select data-hst aria-label="週${WD[d]}營業狀態">${opts({ '': '不確定', open: '營業', off: '公休' }, st)}</select>
    <div class="spans">${[0, 1].map(k => h`<span class="span" ${k && !two && new Raw('hidden')}><input type="time" aria-label="週${WD[d]}第 ${k + 1} 段開門" value="${v?.[k]?.[0] || ''}">–<input type="time" aria-label="週${WD[d]}第 ${k + 1} 段打烊" value="${v?.[k]?.[1] || ''}"></span>`)}<button type="button" data-act="span2" ${two && new Raw('hidden')}>加第二段</button></div></div>`; })}
    <button type="button" class="btn quiet sm" data-act="samehours">把週一套用到每天</button></div>`;
}
function readHours(f) {
  const out = Array(7).fill(null);
  for (const r of f.querySelectorAll('.hr')) {
    const st = r.querySelector('[data-hst]').value; if (st === 'off') out[r.dataset.d] = [];
    if (st === 'open') { const v = [...r.querySelectorAll('.span:not([hidden])')].map(s => [...s.querySelectorAll('input')].map(i => i.value || null)).filter(x => x[0] || x[1]); out[r.dataset.d] = v.length ? v : null; }
  }
  return out.some(Boolean) ? out : null;
}
const kindCat = k => /^tourism\/(hotel|hostel|guest_house|apartment|motel)/.test(k) ? 'stay' : /\/(restaurant|food_court)$/.test(k) ? 'food' : /\/(cafe|fast_food|ice_cream|bakery|pastry|confectionery)$/.test(k) ? 'snack' : /^shop\/|\/marketplace$/.test(k) ? 'shop' : /^(railway|aeroway|public_transport)\/|\/ferry_terminal$/.test(k) ? 'transport' : 'sight';
function placeForm(id, base) {
  const cat0 = base?.cat || 'sight', p = id ? S.places[id] : { cat: cat0, prio: 'want', stay: STAY[cat0] ?? 60, note: '', ...base, area: areaOf(base.lat, base.lng), by: me };
  if (!p) return;
  const cm = id ? list('comments').filter(c => c.place === id).sort((a, b) => a.at - b.at) : [], hs = hoursOf(p), txt = hoursText(hs), stays = { ...STAYS, ...(!STAYS[p.stay] && { [p.stay]: dur(+p.stay || 0) }), custom: '自訂…' };
  open(h`<form data-form="dlg" class="place ${isAnchor(p) ? 'anchor' : ''}"><h2>${p.name || '加入想去的地方'}</h2><div class="f">
  ${!p.name && h`<label class="full">名稱<input name="name" required maxlength="60"></label>`}
  <label>類別<select name="cat">${opts(CATS, p.cat)}</select></label><label class="na">優先度<select name="prio">${opts(PRIO, p.prio)}</select></label>
  <label class="na">打算待多久<select name="stay">${opts(stays, p.stay)}</select><input name="stayc" type="number" min="5" max="1440" step="5" value="${p.stay}" aria-label="自訂停留分鐘數" placeholder="分鐘" hidden></label>
  <label class="na">排在<select name="day">${opts({ '': '還沒排', ...Object.fromEntries(dayIds().map((d, i) => [d, `第 ${i + 1} 天（${md(S.days[d].date)}）`])) }, id ? dayOf(id) : '')}</select></label></div>
  <details class="na"><summary><b>營業時間</b> <span>${txt || (id && !p.hoursTried ? '還沒查到，可以自己填' : '查不到，可以自己填')}</span></summary>${hoursEditor(hs)}</details>
  <p class="mute na">${txt && p.hoursSrc === 'osm' ? '來自 OpenStreetMap，請再確認。' : ''}${p.name && h`<a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.name + (new RegExp('香港|澳門|珠海|深圳').test(p.name) ? '' : ' ' + cityOfArea(p.area)))}" target="_blank" rel="noopener">到 Google 地圖核對時間、看評價</a>`}</p>
  ${Number.isFinite(p.lat) && Number.isFinite(p.lng) && h`<p class="mute" style="margin-top:6px"><a class="navlink" href="${gnav(p)}" target="_blank" rel="noopener">從我目前位置導航到這裡（Google 地圖）</a></p>`}
  <details ${p.note && new Raw('open')}><summary><b>更多設定</b> <span>${p.name ? '名稱、' : ''}分區、備註</span></summary><div class="f">
  ${p.name && h`<label class="full">名稱<input name="name" value="${p.name}" maxlength="60"></label>`}
  <label>分區<select name="area">${opts(areaOpts(), p.area)}</select></label>
  <label class="full">備註<textarea name="note" rows="2" maxlength="500">${p.note || ''}</textarea></label></div></details>
  ${id && h`<h3>留言</h3>${cm.map(c => h`<div class="cm">${face(c.by)}<span class="grow">${c.text}</span></div>`)}${me && h`<div class="row" style="margin-top:8px"><input id="cmt" placeholder="說說你的想法" aria-label="留言內容" maxlength="300"><button type="button" class="btn quiet" data-act="comment" data-id="${id}">留言</button></div>`}`}
  ${foot(id && 'delplace')}</form>`, async f => {
    if (!me) return toast('請先登入。');
    const v = val(f), pid = id || uid(), name = v.name.trim() || p.name; if (!name) return toast('請填名稱。');
    const o = { name, cat: v.cat, prio: v.prio, area: v.area, stay: Math.max(0, Math.min(1440, +(v.stay === 'custom' ? v.stayc : v.stay) || 0)), note: v.note.trim() }, ops = [];
    const nh = readHours(f); if (JSON.stringify(nh) !== before) Object.assign(o, { hours: nh, hoursSrc: 'user', hoursTried: true, open: '', close: '', closedDays: [] });
    if (id) ops.push({ op: 'patch', coll: 'places', id, value: o }); else ops.push({ op: 'put', coll: 'places', id: pid, value: { ...(p.hours && { hours: p.hours, hoursSrc: p.hoursSrc }), ...(p.hoursTried && { hoursTried: true }), ...o, lat: p.lat, lng: p.lng, by: me, at: Date.now() } });
    if (isAnchor(o)) {
      if (dayOf(pid)) ops.push({ op: 'move', place: pid, day: null });
      if (o.cat === 'stay' && !list('places').some(x => x.cat === 'stay' && x.id !== pid)) dayIds().forEach((d, i, a) => { const q = {}; if (!S.days[d].startId && i > 0) q.startId = pid; if (!S.days[d].endId && i < a.length - 1) q.endId = pid; if (Object.keys(q).length) ops.push({ op: 'patch', coll: 'days', id: d, value: q }); });
    } else {
      if ((v.day || '') !== ((id && dayOf(id)) || '')) ops.push({ op: 'move', place: pid, day: v.day || null });
      if (!id) ops.push({ op: 'put', coll: 'votes', id: pid + '_' + me, value: { on: true } });
    }
    if (await send(...ops)) { close(); if (!id) { hits = null; query = ''; render(); toast(`已加入「${o.name}」。`); } }
  });
  dlg.dataset.id = id || ''; const before = JSON.stringify(readHours(dlg));
}
const fromOsm = oh => { const x = parseHours(oh); return x ? { hours: x, hoursSrc: 'osm' } : { hoursTried: true }; };
// 替還沒有營業時間的地點補資料；自己填過的不動。伺服器會排隊，每秒最多查一次。
let filling = false;
async function fillHours() {
  if (filling || !online || !me || authBlocked) return;
  filling = true;
  try {
    for (;;) {
      if (authBlocked || !me || !S) return;
      const need = () => list('places').filter(p => !isAnchor(p) && !hoursOf(p) && !p.hoursTried), p = need()[0];
      if (!p) break;
      const known = POPULAR.find(x => x.lat === p.lat && x.lng === p.lng), { oh } = known || await api(`/api/hours?q=${encodeURIComponent(p.name)}&lat=${p.lat}&lng=${p.lng}`);
      if (need().some(x => x.id === p.id) && !await send({ op: 'patch', coll: 'places', id: p.id, value: fromOsm(oh) })) break;
    }
  } catch (e) {
    if (e.status === 401 || e.status === 403) { filling = false; return; }
    setTimeout(() => { filling = false; fillHours(); }, 60000);
    return;
  }
  filling = false;
}
function expenseForm(id) {
  const e = id ? S.expenses[id] : { title: '', amount: '', cur: 'HKD', payer: me || members()[0]?.id, for: members().map(m => m.id), date: S.days[day].date };
  open(h`<form data-form="dlg"><h2>${id ? '修改花費' : '記一筆花費'}</h2><div class="f"><label class="full">項目<input name="title" value="${e.title}" required maxlength="60"></label><label>金額<input name="amount" type="number" min="0.01" step="0.01" inputmode="decimal" value="${e.amount}" required></label><label>幣別<select name="cur">${opts(CURRENCIES, e.cur)}</select></label><label>誰付的<select name="payer">${opts(memberOpts(), e.payer)}</select></label><label>日期<input name="date" type="date" value="${e.date}" required></label><div class="full"><span class="mute">誰要分攤（平均）</span><div class="checks">${members().map(m => h`<label><input type="checkbox" name="for" value="${m.id}" ${e.for.includes(m.id) && new Raw('checked')}>${m.name}</label>`)}</div></div></div>${foot(id && 'delexpense')}</form>`, async f => {
    const v = val(f), who = new FormData(f).getAll('for'); if (!who.length) return toast('至少選一個分攤的人。');
    if (await send({ op: 'put', coll: 'expenses', id: id || uid(), value: { title: v.title.trim(), amount: +v.amount, cur: v.cur, payer: v.payer, date: v.date, for: who, at: e.at || Date.now() } })) close();
  }); dlg.dataset.id = id || '';
}
function legTimeForm(targetId) {
  const d = S.days[day], P = plan(day), isEnd = targetId === '__end__';
  const row = isEnd ? P.last : P.rows.find(r => d.stops.find(s => S.places[s.place] === r.p)?.place === targetId);
  if (!row) return;
  const curMin = row.manualMin ?? '', curNote = row.manualNote || '';
  const hasManual = row.manualMin !== null && row.manualMin !== undefined;
  open(h`<form data-form="dlg"><h2>交通時間（Google 地圖）</h2>
  <p class="mute" style="margin:0 0 12px">${row.from.name} → ${row.p.name}<br><a href="${gdir(row.from, row.p, row.mode)}" target="_blank" rel="noopener">先開 Google 地圖查真實時間</a></p>
  <div class="f">
    <label>交通時間（分鐘）<input name="min" type="number" min="0" max="600" step="1" inputmode="numeric" value="${curMin}" placeholder="留空恢復距離估算"></label>
    <label>備註（選填）<input name="note" maxlength="40" value="${curNote}" placeholder="如：A33X、金巴、計程車"></label>
  </div>
  <div class="foot">${hasManual && h`<button type="button" class="btn bad" data-act="clearlegtime">恢復估算</button>`}<button type="button" class="btn quiet" data-act="close">取消</button><button class="btn">儲存</button></div></form>`, async f => {
    const v = val(f), raw = String(v.min ?? '').trim(), note = String(v.note ?? '').trim().slice(0, 40);
    let minVal = null;
    if (raw !== '') {
      const n = Math.round(+raw);
      if (!Number.isFinite(n) || n < 0 || n > 600) return toast('分鐘數請填 0 到 600。');
      minVal = n;
    }
    const patch = isEnd
      ? { endManualMin: minVal, endManualNote: minVal === null ? '' : note }
      : { stops: d.stops.map(s => s.place === targetId ? { ...s, manualMin: minVal, manualNote: minVal === null ? '' : note } : s) };
    if (await send({ op: 'patch', coll: 'days', id: day, value: patch })) close();
  });
  dlg.dataset.legtarget = targetId;
}
function bookingForm(id) {
  const b = id ? S.bookings[id] : { type: 'flight', title: '', date: S.days[dayIds()[0]].date, time: '', code: '', url: '', note: '' };
  open(h`<form data-form="dlg"><h2>${id ? '修改訂位' : '加一筆訂位'}</h2><div class="f"><label>種類<select name="type">${opts(BK, b.type)}</select></label><label>名稱<input name="title" value="${b.title}" required maxlength="80" placeholder="例如：去程班機"></label><label>日期<input name="date" type="date" value="${b.date}"></label><label>時間<input name="time" type="time" value="${b.time}"></label><label>訂位代號<input name="code" value="${b.code}" maxlength="40"></label><label>連結<input name="url" type="url" value="${b.url}" placeholder="https://"></label><label class="full">備註<textarea name="note" rows="2" maxlength="300">${b.note}</textarea></label></div>${foot(id && 'delbooking')}</form>`,
    async f => { if (await send({ op: 'put', coll: 'bookings', id: id || uid(), value: val(f) })) close(); }); dlg.dataset.id = id || '';
}
function settings() {
  const M = members();
  open(h`<form data-form="dlg"><h2>行程設定</h2>
  <div class="f">
    <label class="full">行程名稱<input name="title" value="${S.trip.title}" required maxlength="40" ${!isAdmin && new Raw('disabled')}></label>
    <label>出發日<input type="date" name="start" value="${S.days[dayIds()[0]].date}" required ${!isAdmin && new Raw('disabled')}></label>
    <label>天數<input type="number" name="n" min="1" max="14" value="${dayIds().length}" required ${!isAdmin && new Raw('disabled')}></label>
    <label class="full">匯率：1 港幣等於幾台幣（留空用今日參考匯率）<input type="number" name="rate" step="0.0001" min="0.1" max="100" value="${S.trip.rate || ''}" ${!isAdmin && new Raw('disabled')}></label>
  </div>
  ${!isAdmin && h`<p class="mute" style="margin-top:8px">行程名稱、出發日、天數與匯率由管理者修改；你可以修改自己的顯示名稱。</p>`}
  <h3 style="margin:18px 0 8px">成員</h3>
  <div class="memberlist">${M.map(m => h`<div class="memberrow">${face(m.id, false)}${m.id === me
    ? h`<input name="myname" value="${m.name}" aria-label="我的名字" maxlength="12" required class="grow"><span class="badge">你</span>`
    : h`<span class="grow">${m.name}</span>`}</div>`)}</div>
  ${isAdmin && h`<div class="row wrap" style="margin-top:14px"><button type="button" class="btn quiet sm" data-act="allowlist">管理家人名單（Gmail 授權）</button></div>`}
  ${foot()}</form>`, async f => {
    const v = val(f), ops = [];
    if (isAdmin) {
      const ids = dayIds(), n = +v.n;
      ops.push({ op: 'trip', value: { title: v.title.trim(), start: v.start, rate: +v.rate || null } });
      const cut = ids.slice(n);
      if (cut.some(d => S.days[d].stops.length) && !confirm('刪掉的那幾天已經有行程，景點會放回「想去」。要繼續嗎？')) return;
      ids.slice(0, n).forEach((d, i) => ops.push({ op: 'patch', coll: 'days', id: d, value: { date: addDays(v.start, i) } }));
      for (let i = ids.length; i < n; i++) {
        const stay = list('places').find(p => p.cat === 'stay')?.id || null;
        ops.push({ op: 'put', coll: 'days', id: 'd' + uid(), value: { date: addDays(v.start, i), startTime: '09:30', startId: stay, endId: stay, stops: [] } });
      }
      const oldLast = ids.at(-1), back = S.days[oldLast].endId;
      if (n !== ids.length && S.places[back]?.cat === 'transport') {
        const stay = list('places').find(p => p.cat === 'stay')?.id || null;
        if (n > ids.length) {
          ops.push({ op: 'patch', coll: 'days', id: oldLast, value: { endId: stay } });
          ops.filter(o => o.op === 'put' && o.coll === 'days').at(-1).value.endId = back;
        } else {
          ops.push({ op: 'patch', coll: 'days', id: ids[n - 1], value: { endId: back } });
        }
      }
      cut.forEach(d => ops.push({ op: 'del', coll: 'days', id: d }));
    }
    if (me && S.members[me]) {
      const newName = (v.myname || '').trim();
      if (newName && newName !== S.members[me].name) {
        ops.push({ op: 'patch', coll: 'members', id: me, value: { name: newName } });
      }
    }
    if (!ops.length) return close();
    if (await send(...ops)) close();
  });
}

async function allowlistDlg() {
  if (!isAdmin) return;
  open(h`<div class="in"><h2>家人名單管理</h2><p class="mute">讀取中…</p></div>`);
  try {
    const data = await api('/api/admin/allowlist');
    renderAllowlistDlg(data);
  } catch (e) {
    close();
    if (e.status !== 401 && e.code !== 'NOT_ALLOWED') toast(`讀取名單失敗：${e.message}`);
  }
}

function renderAllowlistDlg(data) {
  openJoin = !!data.openJoin;
  freeSlots = data.freeSlots ?? null;
  if (S) prep();
  const M = Object.entries(data.members || S.members).map(([id, v]) => ({ id, ...v })).sort((a, b) => a.order - b.order);
  const usedBy = Object.fromEntries(data.entries.map(e => [e.memberId, e.email]));
  const freeSlot = M.find(m => !usedBy[m.id])?.id || M[0]?.id;
  const link = shareUrl();
  open(h`<div class="in"><h2>家人名單管理</h2>
  ${openJoinBox(openJoin, freeSlots)}
  <p class="mute">名單只存在伺服器端私有資料庫，不會公開給其他成員。移除帳號會立即登出對方。</p>
  <ul class="tbl allowlist">${data.entries.map(e => {
    const m = data.members[e.memberId];
    return h`<li>
      <div class="grow"><div class="em"><b>${e.email}</b></div><div class="mute">${m ? `${e.memberId}（${m.name}）` : e.memberId}${e.autoJoined ? ' · 自動加入' : ''}</div></div>
      <span class="badge ${e.role === 'admin' ? 'admin' : ''}">${e.role === 'admin' ? '管理者' : '成員'}</span>
      ${!e.isBootstrap && h`<button type="button" class="btn bad sm" data-act="rmallow" data-id="${e.email}">移除</button>`}
    </li>`;
  })}</ul>
  <h3 style="margin:12px 0 8px">手動新增／更新家人帳號</h3>
  <form data-form="allowadd"><div class="f">
    <label class="full">Google 信箱（Gmail）<input name="email" type="email" required placeholder="family@gmail.com" maxlength="254"></label>
    <label>對應成員<select name="memberId">${M.map(m => h`<option value="${m.id}" ${m.id === freeSlot ? new Raw('selected') : ''}>${m.id}（${m.name}${usedBy[m.id] ? '，已綁定' : ''}）</option>`)}</select></label>
    <label>權限<select name="role"><option value="member">一般成員</option><option value="admin">管理者</option></select></label>
  </div><div class="row wrap" style="margin-top:10px"><button class="btn sm">儲存帳號</button></div></form>
  <div style="margin-top:16px"><span class="mute">傳給家人的 LINE 連結：</span><div class="sharebox" style="margin-top:6px"><code>${link}</code><button type="button" class="btn quiet sm" data-act="copyshare">複製</button></div></div>
  <div class="foot"><button type="button" class="btn quiet" data-act="close">關閉</button></div></div>`);
}

function popular() {
  const have = new Set(list('places').map(p => `${p.lat},${p.lng}`)), g = {};
  for (const [i, p] of POPULAR.entries()) (g[areaOf(p.lat, p.lng)] ??= []).push([i, p]);
  open(h`<div class="in"><h2>熱門景點</h2><p class="mute">點一下就加入，算你想去的。營業時間請自己再確認。</p>${Object.entries(g).map(([a, ps]) => h`<h3>${a}</h3><div class="pop">${ps.map(([i, p]) => { const on = have.has(`${p.lat},${p.lng}`); return h`<button data-act="addpop" data-id="${i}" ${on && new Raw('disabled')}>${p.name}${on && '（已加入）'}</button>`; })}</div>`)}<div class="foot"><button class="btn" data-act="close">完成</button></div></div>`);
}
const STAY = { sight: 90, food: 75, snack: 40, shop: 90, night: 90 };
const fromPop = (p, by) => ({ ...p, area: areaOf(p.lat, p.lng), prio: 'want', stay: STAY[p.cat], note: '', by, at: Date.now(), oh: undefined, ...fromOsm(p.oh) });
function delUndo(coll, id, label) {
  const v = S[coll][id], d = coll === 'places' && dayOf(id), index = d ? S.days[d].stops.findIndex(s => s.place === id) : 0;
  const ends = coll === 'places' ? dayIds().map(x => [x, { ...(S.days[x].startId === id && { startId: id }), ...(S.days[x].endId === id && { endId: id }) }]).filter(x => Object.keys(x[1]).length) : [];
  return send({ op: 'del', coll, id }).then(ok => ok && toast(`已刪除「${label}」。`, '復原', () => send({ op: 'put', coll, id, value: v }, ...(d ? [{ op: 'move', place: id, day: d, index }] : []), ...ends.map(([x, value]) => ({ op: 'patch', coll: 'days', id: x, value })))));
}
async function printAll() {
  toast('正在整理每天的班次…'); for (const d of dayIds()) { while (legBusy.has(d)) await new Promise(r => setTimeout(r, 200)); await fillLegs(d); }
  const b = list('bookings');
  put($('#print'), h`<h1>${S.trip.title}</h1>${dayIds().map((d, i) => { const P = plan(d); return h`<section><h2>第 ${i + 1} 天，${md(S.days[d].date)} 週${WD[weekday(S.days[d].date)]}</h2><table>${S.places[S.days[d].startId] && h`<tr><td>${S.days[d].startTime}</td><td>從 ${S.places[S.days[d].startId].name} 出發</td></tr>`}${P.rows.map(r => h`<tr><td>${toTime(r.arrive)}–${toTime(r.leave)}</td><td><b>${r.p.name}</b> ${r.p.note}${r.leg && h`<br><small>${r.leg.manual ? `${r.leg.min} 分 ${r.leg.manualNote || ''}` : `${{ walk: '步行', transit: '搭車', taxi: '計程車' }[r.leg.mode]}${r.leg.estimated ? '約' : ''} ${r.leg.min} 分 ${r.leg.mode === 'transit' ? r.leg.legs.filter(l => l.mode !== 'WALK').map(l => l.name).join('、') : ''}`}</small>`}</td></tr>`)}${P.last && h`<tr><td>${toTime(P.last.arrive)}</td><td>抵達 ${P.last.p.name}</td></tr>`}</table></section>`; })}${b.length > 0 && h`<section><h2>訂位</h2><table>${b.map(x => h`<tr><td>${x.date && md(x.date)} ${x.time}</td><td><b>${x.title}</b> ${x.code} ${x.note}</td></tr>`)}</table></section>`}`);
  window.print();
}

// ---- 事件 ----
const act = {
  login: signInWithGoogle,
  logout,
  retryboot: boot,
  allowlist: allowlistDlg,
  toggleopenjoin: async () => {
    if (!isAdmin) return;
    const next = !openJoin;
    try {
      const data = await api('/api/admin/allowlist', { action: 'setOpenJoin', openJoin: next });
      openJoin = !!data.openJoin;
      freeSlots = data.freeSlots ?? null;
      if (dlg.open && dlg.querySelector('.allowlist')) renderAllowlistDlg(data);
      else prep();
      toast(openJoin ? '已開啟家人自動加入（滿額會自動關閉）。' : '已關閉自動加入，恢復僅限名單內登入。');
    } catch (e) {
      if (e.status !== 401 && e.code !== 'NOT_ALLOWED') toast(e.message);
    }
  },
  rmallow: async email => {
    if (!confirm(`要移除 ${email} 的登入權限嗎？`)) return;
    try {
      const data = await api('/api/admin/allowlist', { action: 'remove', email });
      renderAllowlistDlg(data);
      toast('已移除帳號。');
    } catch (e) {
      if (e.status !== 401 && e.code !== 'NOT_ALLOWED') toast(e.message);
    }
  },
  copyshare: async () => {
    const link = shareUrl();
    try { await navigator.clipboard.writeText(link); toast('已複製連結，可貼到 LINE。'); }
    catch { prompt('請長按複製這個連結：', link); }
  },
  span2: (_, b) => { b.hidden = true; b.previousElementSibling.hidden = false; },
  samehours: () => { const [a, ...rest] = dlg.querySelectorAll('.hr'), get = r => [...r.querySelectorAll('select,input')]; for (const r of rest) { get(r).forEach((x, i) => { x.value = get(a)[i].value; }); r.dataset.st = a.dataset.st; ['.span:nth-of-type(2)', '[data-act=span2]'].forEach(q => { r.querySelector(q).hidden = a.querySelector(q).hidden; }); } },
  view: id => { view = id; render(); if (id === 'map') fitted = '', setTimeout(drawMap, 60); },
  settings, popular, close, day: id => { day = id; render(); }, mapday: () => { mapAll = false; map.closePopup(); drawMap(); }, mapall: async () => { mapAll = true; map.closePopup(); drawMap(); for (const d of dayIds()) { await fillLegs(d); if (mapAll) drawMap(); } }, locate: locateMe,
  place: id => { map.closePopup(); placeForm(id); }, hit: i => { const x = hits[i]; placeForm(null, { name: x.name, lat: x.lat, lng: x.lng, cat: x.cat || kindCat(x.kind || ''), ...(x.oh ? fromOsm(x.oh) : {}) }); }, nohits: () => { hits = null; render(); },
  vote: id => { if (!me) return toast('目前是離線唯讀模式，請連網登入。'); const k = id + '_' + me; send(S.votes[k] ? { op: 'del', coll: 'votes', id: k } : { op: 'put', coll: 'votes', id: k, value: { on: true } }); },
  up: id => { const i = S.days[day].stops.findIndex(s => s.place === id); send({ op: 'move', place: id, day, index: i - 1 }); }, down: id => { const i = S.days[day].stops.findIndex(s => s.place === id); send({ op: 'move', place: id, day, index: i + 1 }); },
  unplan: id => send({ op: 'move', place: id, day: null }),
  legtime: id => legTimeForm(id),
  clearlegtime: async () => {
    const targetId = dlg.dataset.legtarget, d = S.days[day];
    const patch = targetId === '__end__'
      ? { endManualMin: null, endManualNote: '' }
      : { stops: d.stops.map(s => s.place === targetId ? { ...s, manualMin: null, manualNote: '' } : s) };
    if (await send({ op: 'patch', coll: 'days', id: day, value: patch })) close();
  },
  optimize: async () => {
    const d = S.days[day], old = d.stops, st = old.filter(s => S.places[s.place]), pt = st.map(s => S.places[s.place]);
    const cities = [...new Set(pt.map(p => cityOfArea(p.area || areaOf(p.lat, p.lng))))];
    let o;
    if (cities.length > 1) {
      if (!confirm(`這一天跨了 ${cities.join('、')}，直線距離可能會把隔海景點混排。\n\n按「確定」改為「只在各城市區塊內分別順路排序」（不跨城亂跳）；按「取消」可手動調整順序。`)) return;
      o = optimizeGrouped(S.places[d.startId], pt, S.places[d.endId]);
    } else {
      o = optimize(S.places[d.startId], pt, S.places[d.endId]);
    }
    if (o.every((x, i) => x === i)) return toast(cities.length > 1 ? '各城市區塊內已經是最順路了。' : '現在的順序已經最順路了。');
    const id = day;
    if (await send({ op: 'patch', coll: 'days', id, value: { stops: o.map(i => st[i]) } })) {
      toast(cities.length > 1 ? '已依城市區塊分別順路排序，跨境段建議點「設時間」填入 Google 地圖時間。' : '已依距離重新排序，營業時間請再看一下。', '復原', () => send({ op: 'patch', coll: 'days', id, value: { stops: old } }));
    }
  },
  comment: async id => { if (!me) return toast('請先登入。'); const t = $('#cmt').value.trim(); if (t && await send({ op: 'put', coll: 'comments', id: uid(), value: { place: id, by: me, text: t, at: Date.now() } })) { const w = document.createElement('div'); w.className = 'cm'; put(w, h`${face(me)}<span class="grow">${t}</span>`); $('#cmt').parentElement.before(w); $('#cmt').value = ''; } },
  delplace: () => { const id = dlg.dataset.id; close(); delUndo('places', id, S.places[id].name); }, delexpense: () => { const id = dlg.dataset.id; close(); delUndo('expenses', id, S.expenses[id].title); }, delbooking: () => { const id = dlg.dataset.id; close(); delUndo('bookings', id, S.bookings[id].title); }, deltask: id => delUndo('tasks', id, S.tasks[id].text),
  addpop: async i => { if (!me) return toast('請先登入。'); const p = POPULAR[i], id = uid(); if (await send({ op: 'put', coll: 'places', id, value: fromPop(p, me) }, { op: 'put', coll: 'votes', id: id + '_' + me, value: { on: true } })) { const b = dlg.querySelector(`[data-act=addpop][data-id="${i}"]`); b.disabled = true; b.textContent = p.name + '（已加入）'; } },
  cur: () => { cur = cur === 'TWD' ? 'HKD' : 'TWD'; ls.set('cur', cur); render(); }, expense: expenseForm, booking: bookingForm, print: printAll,
  starter: () => send(...[['before', '確認每個人的入境證件與效期'], ['before', '買旅遊保險'], ['before', '準備網卡或漫遊'], ['before', '換港幣'], ['pack', '護照與證件'], ['pack', '英式三腳轉接插頭'], ['pack', '行動電源'], ['pack', '常備藥'], ['pack', '薄外套']].map(([group, text], i) => ({ op: 'put', coll: 'tasks', id: uid() + i, value: { group, text, done: false, at: Date.now() + i } }))),
  export: () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(S, null, 1)], { type: 'application/json' })); a.download = `${S.trip.title}-備份.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); },
  import: () => { if (!isAdmin) return toast('只有管理者可以匯入備份檔。'); const i = document.createElement('input'); i.type = 'file'; i.accept = '.json'; i.onchange = async () => { try { const v = JSON.parse(await i.files[0].text()); if (confirm('還原會蓋掉目前全部內容，要繼續嗎？') && await send({ op: 'replace', value: v })) toast('已從備份檔還原。'); } catch { toast('這個檔案讀不出來，請選先前下載的備份檔。'); } }; i.click(); },
};
document.addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b && !b.disabled) act[b.dataset.act]?.(b.dataset.id, b); });
document.addEventListener('change', e => {
  const t = e.target, d = t.dataset;
  if (d.hst != null) t.closest('.hr').dataset.st = t.value;
  else if (t.name === 'stay' && t.form?.matches('.place')) { t.form.stayc.hidden = t.value !== 'custom'; if (t.value === 'custom') t.form.stayc.focus(); }
  else if (t.name === 'cat' && t.form?.matches('.place')) t.form.classList.toggle('anchor', isAnchor({ cat: t.value }));
  else if (d.flt) { flt[d.flt] = t.value; render(); } else if (d.assign && t.value) send({ op: 'move', place: d.assign, day: t.value });
  else if (d.day) { if (d.day === 'startTime' && !t.value) return render(); send({ op: 'patch', coll: 'days', id: day, value: { [d.day]: t.value || null } }); }
  else if (d.leg) send({ op: 'patch', coll: 'days', id: day, value: { stops: S.days[day].stops.map(s => s.place === d.leg ? { ...s, mode: t.value } : s) } });
  else if (d.endleg) send({ op: 'patch', coll: 'days', id: day, value: { endMode: t.value } });
  else if (d.done) send({ op: 'patch', coll: 'tasks', id: d.done, value: { done: t.checked } });
});
document.addEventListener('input', e => { if (e.target.id === 'q') query = e.target.value; });
document.addEventListener('submit', async e => {
  e.preventDefault(); const f = e.target, k = f.dataset.form;
  if (k === 'dlg') return onSubmit?.(f);
  if (k === 'allowadd') {
    const v = val(f);
    try {
      const data = await api('/api/admin/allowlist', { action: 'upsert', email: v.email, memberId: v.memberId, role: v.role });
      renderAllowlistDlg(data);
      toast('已儲存名單。');
    } catch (err) {
      if (err.status !== 401 && err.code !== 'NOT_ALLOWED') toast(err.message);
    }
    return;
  }
  if (k === 'task') { const t = f.text.value.trim(); if (!t) return; f.text.value = ''; return send({ op: 'put', coll: 'tasks', id: uid(), value: { group: f.dataset.group, text: t, done: false, at: Date.now() } }); }
  if (k === 'search') {
    const q = query.trim(); if (!q) return; const c = parseCoords(q);
    if (c) return placeForm(null, { name: c.name, lat: c.lat, lng: c.lng });
    if (/^https?:/i.test(q)) return toast('這個連結裡沒有座標。請在瀏覽器打開它，複製完整網址再貼，或直接搜尋店名。');
    const own = POPULAR.filter(p => p.name.includes(q)).map(p => ({ ...p, addr: areaOf(p.lat, p.lng) })); hits = 'busy'; render();
    try { hits = [...own, ...(await api('/api/search?q=' + encodeURIComponent(q))).filter(x => !own.some(o => Math.abs(o.lat - x.lat) + Math.abs(o.lng - x.lng) < .001))]; }
    catch (x) { hits = own.length ? own : null; if (x.status !== 401 && x.code !== 'NOT_ALLOWED') toast('搜尋服務沒有回應，稍後再試。'); }
    render();
  }
});

// ---- 即時同步（SSE：延遲 5 秒才顯示離線，切到背景自動中斷省額度） ----
function connectSSE() {
  if (!authReady || authBlocked || document.hidden || es) return;
  const conn = new EventSource('/api/events');
  es = conn;
  conn.onopen = () => {
    clearTimeout(offlineTimer);
    offlineTimer = null;
    if (!online) { online = true; render(); }
  };
  conn.onmessage = e => {
    clearTimeout(offlineTimer);
    offlineTimer = null;
    online = true;
    try { take(JSON.parse(e.data)); } catch {}
  };
  conn.onerror = () => {
    api('/api/me').catch(() => {});
    if (offlineTimer || !online) return;
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      if (online && !authBlocked) { online = false; render(); }
    }, 5000);
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopSSE();
  } else if (authReady && !authBlocked) {
    connectSSE();
    api('/api/state').then(s => { online = true; take(s); }).catch(e => {
      if (e instanceof TypeError && online) { online = false; render(); }
    });
  }
});

// ---- 啟動 ----
function loadMetaOnce() {
  if (metaLoaded || !me || authBlocked) return;
  metaLoaded = true;
  api('/api/rate').then(r => { rateNow = r; render(); }).catch(() => {});
  api('/api/weather').then(w => { wx = w; render(); }).catch(() => {});
}

async function loadStateAndStart() {
  const s = await api('/api/state');
  authReady = true;
  authBlocked = false;
  online = true;
  $('#authgate').hidden = true;
  take(s);
  connectSSE();
  loadMetaOnce();
}

async function boot() {
  showAuthGate('loading');
  try {
    const [meData, s] = await Promise.all([api('/api/me'), api('/api/state')]);
    me = meData.id;
    isAdmin = !!meData.isAdmin;
    transitEnabled = !!meData.transitEnabled;
    if (isAdmin) { openJoin = !!meData.openJoin; freeSlots = meData.freeSlots ?? null; }
    authReady = true;
    authBlocked = false;
    online = true;
    $('#authgate').hidden = true;
    take(s);
    connectSSE();
    loadMetaOnce();
  } catch (e) {
    if (e.status === 401 || (e.status === 403 && e.code === 'NOT_ALLOWED')) return;
    const isNetworkErr = e instanceof TypeError || !navigator.onLine || (e.status >= 502 && e.status <= 504);
    if (!isNetworkErr) {
      console.error('boot failed', e);
      showAuthGate('error', '讀取畫面時發生錯誤，請重新整理頁面再試。');
      return;
    }
    // 斷線（例如飛航模式）時，若本機有上次登入後的離線副本，就顯示唯讀版本。
    try {
      const c = await globalThis.caches?.open(CACHE_NAME);
      const cachedRes = await c?.match('/api/state');
      if (cachedRes) {
        const cachedState = await cachedRes.json();
        online = false;
        authReady = false;
        me = null;
        isAdmin = false;
        $('#authgate').hidden = true;
        take(cachedState, false);
        toast('目前離線，顯示上次同步的行程（只能查看）。');
        return;
      }
    } catch {}
    showAuthGate('offline');
  }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot();
