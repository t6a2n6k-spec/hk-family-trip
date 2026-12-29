// 純計算，前端、後端、測試共用。
export const CATS = { sight: '景點', food: '正餐', snack: '小吃', shop: '購物', night: '夜景', stay: '住宿', transport: '交通點' };
export const PRIO = { must: '必去', want: '想去', backup: '備案' };
export const AREAS = ['香港島', '九龍', '新界', '離島', '澳門', '珠海', '深圳'];
export const CURRENCIES = { HKD: '港幣', TWD: '台幣', CNY: '人民幣', MOP: '澳門元' };
export const CUR_SYM = { HKD: 'HK$', TWD: 'NT$', CNY: '¥', MOP: 'MOP$' };
export const isAnchor = p => p.cat === 'stay' || p.cat === 'transport';

// 粗略分區（港、澳、珠、深近似範圍），可在景點「更多設定」手動改。
export function areaOf(lat, lng) {
  if (lat >= 22.10 && lat <= 22.216 && lng >= 113.52 && lng <= 113.62 && !(lat < 22.165 && lng < 113.55)) return '澳門';
  if (lng < 113.78) return '珠海';
  if (lat > 22.535 || (lng < 114.01 && lat > 22.495)) return '深圳';
  if (lng < 114.075 || (lng < 114.16 && lat < 22.24)) return '離島';
  if (lat < 22.2925 && lng < 114.265) return '香港島';
  if (lat < 22.352 && lng > 114.12 && lng < 114.245) return '九龍';
  return '新界';
}

export function cityOfArea(area) {
  if (area === '澳門' || area === '珠海' || area === '深圳') return area;
  return '香港';
}

export function km(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(s)));
}

// 查不到真實班次時的估算，介面一律標「約」。
export function estimate(a, b, mode = 'auto') {
  const d = km(a, b), walk = Math.max(1, Math.round(d * 1.3 / 4.5 * 60));
  const taxi = Math.round(6 + d * 1.35 / 28 * 60), transit = Math.round(12 + d * 1.35 / 35 * 60);
  if (mode === 'walk') return { mode: 'walk', min: walk, estimated: true, legs: [] };
  if (mode === 'taxi') return { mode: 'taxi', min: taxi, estimated: true, legs: [] };
  if (mode === 'auto' && walk <= 15) return { mode: 'walk', min: walk, estimated: true, legs: [] };
  return { mode: 'transit', min: transit, estimated: true, legs: [] };
}

export const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
export const toTime = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay();
export const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

const validManualMin = v => v !== null && v !== undefined && v !== '' && Number.isFinite(+v) && +v >= 0 && +v <= 600;

// 依序推算每站抵達／離開時間。legOf(from, to, mode, time) 回傳 {min,...}
export function schedule(day, places, legOf) {
  let t = toMin(day.startTime) ?? 570, prev = places[day.startId] || null, travel = 0, stay = 0;
  const rows = [];
  for (const s of day.stops) {
    const p = places[s.place];
    if (!p) continue;
    let leg = prev ? legOf(prev, p, s.mode || 'auto', t) : null;
    if (leg && validManualMin(s.manualMin)) {
      leg = { ...leg, min: Math.round(+s.manualMin), estimated: false, manual: true, manualNote: String(s.manualNote || '').trim(), legs: [] };
    }
    const from = prev, depart = t;
    if (leg) { t += leg.min; travel += leg.min; }
    const arrive = t, leave = t + (+p.stay || 0), today = hoursOf(p)?.[weekday(day.date)] ?? null, warn = hoursWarn(today, arrive, leave);
    rows.push({ p, leg, from, depart, arrive, leave, today, warn, mode: s.mode || 'auto', manualMin: validManualMin(s.manualMin) ? Math.round(+s.manualMin) : null, manualNote: String(s.manualNote || '').trim() });
    t = leave; stay += leave - arrive; prev = p;
  }
  const end = places[day.endId] || null;
  let last = null;
  if (end && prev && prev !== end) {
    let leg = legOf(prev, end, day.endMode || 'auto', t);
    if (leg && validManualMin(day.endManualMin)) {
      leg = { ...leg, min: Math.round(+day.endManualMin), estimated: false, manual: true, manualNote: String(day.endManualNote || '').trim(), legs: [] };
    }
    last = { p: end, from: prev, leg, depart: t, arrive: t + leg.min, mode: day.endMode || 'auto', manualMin: validManualMin(day.endManualMin) ? Math.round(+day.endManualMin) : null, manualNote: String(day.endManualNote || '').trim() };
    t += leg.min; travel += leg.min;
  }
  return { rows, last, end: t, travel, stay };
}

// 固定起終點的最短順序：11 站以內求精確解，超過用最近鄰＋2-opt。回傳索引陣列。
export function optimize(start, pts, end, cost = (a, b) => estimate(a, b).min) {
  const n = pts.length;
  if (n < 2) return pts.map((_, i) => i);
  const S = i => (start ? cost(start, pts[i]) : 0), E = i => (end ? cost(pts[i], end) : 0);
  const C = pts.map(a => pts.map(b => (a === b ? 0 : cost(a, b))));
  if (n <= 11) {
    const N = 1 << n, dp = Array.from({ length: N }, () => new Float64Array(n).fill(Infinity)), par = Array.from({ length: N }, () => new Int8Array(n).fill(-1));
    for (let i = 0; i < n; i++) dp[1 << i][i] = S(i);
    for (let m = 1; m < N; m++) for (let i = 0; i < n; i++) {
      if (dp[m][i] === Infinity) continue;
      for (let j = 0; j < n; j++) if (!(m >> j & 1)) {
        const v = dp[m][i] + C[i][j], k = m | 1 << j;
        if (v < dp[k][j]) { dp[k][j] = v; par[k][j] = i; }
      }
    }
    let best = 0;
    for (let i = 1; i < n; i++) if (dp[N - 1][i] + E(i) < dp[N - 1][best] + E(best)) best = i;
    const out = [];
    for (let m = N - 1, i = best; i >= 0;) { out.push(i); const q = par[m][i]; m ^= 1 << i; i = q; }
    return out.reverse();
  }
  const len = o => S(o[0]) + E(o[n - 1]) + o.slice(1).reduce((s, x, i) => s + C[o[i]][x], 0);
  const left = new Set(pts.keys()), order = [];
  while (left.size) {
    let b = -1, bv = Infinity;
    for (const j of left) { const v = order.length ? C[order.at(-1)][j] : S(j); if (v < bv) { bv = v; b = j; } }
    order.push(b); left.delete(b);
  }
  let cur = order, cl = len(cur);
  for (let improved = true; improved;) {
    improved = false;
    for (let i = 0; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const t = [...cur.slice(0, i), ...cur.slice(i, j + 1).reverse(), ...cur.slice(j + 1)], l = len(t);
      if (l < cl - 1e-9) { cur = t; cl = l; improved = true; }
    }
  }
  return cur;
}

// 跨城市時只在同一城市區塊內順路排序，避免直線距離跨海混排。
export function optimizeGrouped(start, pts, end, cost = (a, b) => estimate(a, b).min) {
  if (pts.length < 2) return pts.map((_, i) => i);
  const city = p => cityOfArea(p.area || areaOf(p.lat, p.lng));
  const groups = [];
  pts.forEach((p, i) => {
    const c = city(p), last = groups.at(-1);
    if (last && last.city === c) last.idxs.push(i);
    else groups.push({ city: c, idxs: [i] });
  });
  if (groups.length === 1) return optimize(start, pts, end, cost);
  const out = [];
  let prev = start;
  for (let g = 0; g < groups.length; g++) {
    const idxs = groups[g].idxs;
    const subPts = idxs.map(i => pts[i]);
    const nextAnchor = g < groups.length - 1 ? pts[groups[g + 1].idxs[0]] : end;
    const order = optimize(prev, subPts, nextAnchor, cost).map(k => idxs[k]);
    out.push(...order);
    prev = pts[order.at(-1)];
  }
  return out;
}

// 計算各幣別換算台幣倍率；rates 可為數字（1 HKD = ? TWD）或物件 { twd, cny, mop }（相對於 1 HKD）。
export function toTwdFactor(cur, rates) {
  const twdPerHkd = typeof rates === 'number' ? rates : rates?.twd;
  if (!twdPerHkd) return null;
  if (cur === 'TWD') return 1;
  if (cur === 'HKD') return twdPerHkd;
  if (typeof rates === 'object') {
    const perHkd = rates?.[String(cur || '').toLowerCase()];
    if (perHkd > 0) return twdPerHkd / perHkd;
  }
  return null;
}

// 分帳：回傳以台幣元計的餘額（正＝該收）與最少筆數導向的轉帳建議。
export function settle(expenses, memberIds, rates) {
  const bal = Object.fromEntries(memberIds.map(i => [i, 0]));
  let total = 0;
  for (const e of expenses) {
    const f = toTwdFactor(e.cur, rates);
    if (!f) continue;
    const amt = Math.round((+e.amount || 0) * f * 100);
    const who = (e.for || []).filter(i => i in bal);
    if (!amt || !who.length || !(e.payer in bal)) continue;
    total += amt; bal[e.payer] += amt;
    const q = Math.floor(amt / who.length); let rem = amt - q * who.length;
    for (const i of who) { bal[i] -= q + (rem > 0 ? 1 : 0); rem--; }
  }
  const pos = [], neg = [];
  for (const [id, v] of Object.entries(bal)) if (v > 0) pos.push([id, v]); else if (v < 0) neg.push([id, -v]);
  pos.sort((a, b) => b[1] - a[1]); neg.sort((a, b) => b[1] - a[1]);
  const pays = [];
  for (let i = 0, j = 0; i < neg.length && j < pos.length;) {
    const v = Math.min(neg[i][1], pos[j][1]);
    if (v >= 50) pays.push({ from: neg[i][0], to: pos[j][0], twd: v / 100 });
    neg[i][1] -= v; pos[j][1] -= v;
    if (!neg[i][1]) i++;
    if (!pos[j][1]) j++;
  }
  return { total: total / 100, bal: Object.fromEntries(Object.entries(bal).map(([k, v]) => [k, v / 100])), pays };
}

// 從使用者貼上的文字取座標：純座標，或含座標的 Google 地圖長網址。
export function parseCoords(s) {
  const m = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/.exec(s) || /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(s) || /[?&](?:q|query|ll|destination)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i.exec(s) || /^\s*(-?\d{1,2}\.\d+)\s*[,， ]\s*(-?\d{1,3}\.\d+)\s*$/.exec(s);
  if (!m) return null;
  const nm = /\/place\/([^/@]+)/.exec(s); let name = '';
  try { name = nm ? decodeURIComponent(nm[1].replace(/\+/g, ' ')) : ''; } catch {}
  return { lat: +m[1], lng: +m[2], name };
}

// ---- 營業時間 ----
// hours：長度 7（0＝週日）的陣列；每天是 null（不知道）、[]（公休）或 [[開, 關], …]。關 ≤ 開 代表跨到隔天，00:00–00:00 是全天。
const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'], MONTH = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|easter|\d{4}|week)\b/i;
// 只解析常見寫法；季節、日落等看不懂的一律回傳 null，不猜。
export function parseHours(src) {
  const s = (src || '').replace(/"[^"]*"/g, '').replace(/[–—]/g, '-').trim();
  if (!s || /\|\||sun|dawn|dusk|unknown|\[/i.test(s)) return null;
  if (/^24\/7$/.test(s)) return Array.from({ length: 7 }, () => [['00:00', '00:00']]);
  const out = Array(7).fill(null); let any = false;
  // 「Mo-Fr 08:00-12:00, Sa 10:00-12:00」的逗號等於另起一條
  for (let rule of s.replace(/(\d{2}:\d{2}|off|closed|open)\s*,\s*(?=(Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)/g, '$1;').split(';')) {
    rule = rule.trim(); if (!rule) continue;
    if (MONTH.test(rule)) { if (/^[A-Z][a-z]{2} \d{1,2}(?!\s*-)\b/.test(rule)) continue; return null; }
    const m = /^((?:(?:Mo|Tu|We|Th|Fr|Sa|Su|PH|SH)(?:\s*-\s*(?:Mo|Tu|We|Th|Fr|Sa|Su))?(?:\s*,\s*|\s*:?\s+|$))*)(.*)$/.exec(rule);
    const sel = m[1].replace(/[:\s]/g, ''), body = m[2].replace(/\bopen\b/g, '').trim();
    const days = new Set();
    for (const part of sel.split(',').filter(Boolean)) {
      if (/^(PH|SH)$/.test(part)) continue;
      const [a, b = a] = part.split('-').map(x => DAYS.indexOf(x)); if (a < 0 || b < 0) return null;
      for (let i = a; ; i = (i + 1) % 7) { days.add(i); if (i === b) break; }
    }
    if (sel && !days.size) continue; // 只講國定假日
    if (!sel) for (let i = 0; i < 7; i++) days.add(i);
    let v;
    if (/^(off|closed)$/.test(body)) v = [];
    else {
      v = [];
      for (const r of body.split(',')) {
        const t = /^\s*(\d{1,2}):(\d{2})\s*(?:-\s*(\d{1,2}):(\d{2})|(\+))\s*$/.exec(r); if (!t) return null;
        const f = (h, n) => +h <= 26 && +n < 60 ? `${String(+h % 24).padStart(2, '0')}:${n}` : null, o = f(t[1], t[2]), c = t[5] ? null : f(t[3], t[4]);
        if (!o || (!t[5] && !c)) return null; v.push([o, c]);
      }
      v.sort((x, y) => x[0] < y[0] ? -1 : 1);
    }
    for (const d of days) out[d] = v.map(x => [...x]);
    any = true;
  }
  return any ? out.map(x => x || []) : null; // 有寫規則卻沒提到的日子，依 OSM 慣例是沒開
}
// 第一版存的是單一組開門／打烊／公休日，讀的時候轉成新格式。
export function hoursOf(p) {
  if (p.hours) return p.hours;
  if (!p.open && !p.close && !p.closedDays?.length) return null;
  return Array.from({ length: 7 }, (_, d) => (p.closedDays || []).includes(d) ? [] : p.open || p.close ? [[p.open || null, p.close || null]] : null);
}
export function dayHours(v) {
  if (!v) return '不確定'; if (!v.length) return '公休';
  return v.map(([o, c]) => o && o === c ? '24 小時' : o && c ? `${o}–${c}` : o ? `${o} 開門` : `${c} 打烊`).join('、');
}
export function hoursText(hs) {
  if (!hs || hs.every(x => !x)) return '';
  const g = []; for (const d of [1, 2, 3, 4, 5, 6, 0]) { const t = dayHours(hs[d]), l = g.at(-1); if (l && l.t === t) l.d.push(d); else g.push({ t, d: [d] }); }
  if (g.length === 1) return `每天 ${g[0].t}`;
  const W = '日一二三四五六', by = new Map();
  for (const x of g) by.set(x.t, [...(by.get(x.t) || []), x.d.length > 2 ? `${W[x.d[0]]}至${W[x.d.at(-1)]}` : x.d.map(i => W[i]).join('、')]);
  return [...by].map(([t, d]) => `週${d.join('、')} ${t}`).join('；');
}
export function hoursWarn(v, arrive, leave) {
  if (!v) return []; if (!v.length) return ['這天公休'];
  const R = v.map(([o, c]) => { const a = toMin(o) ?? -Infinity; let b = toMin(c) ?? Infinity; if (b <= a) b += 1440; return { a, b, o, c }; });
  const i = R.findIndex(r => arrive >= r.a && arrive < r.b);
  if (i >= 0) return leave > R[i].b ? [`待不滿，${R[i].c} ${R[i + 1] ? '開始休息' : '打烊'}`] : [];
  const n = R.find(r => r.a > arrive); if (n) return [n === R[0] ? `${n.o} 才開門` : `中間休息，${n.o} 再開`];
  return [`${R.at(-1).c} 已打烊`];
}
