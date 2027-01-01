// Pure operation validation and authorization rules shared by server.mjs and tests.
export const COLLS = ['members', 'places', 'days', 'bookings', 'expenses', 'tasks', 'votes', 'comments'];
export const okId = id => typeof id === 'string' && /^[\w-]{1,80}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id);

export class OpError extends Error {
  constructor(message, status = 400, code = 'BAD_OP') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const cleanObj = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new OpError('資料格式不對', 400);
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = val;
  }
  return out;
};

export const safePhotoUrl = u => {
  if (typeof u !== 'string') return '';
  const trimmed = u.trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(trimmed) && trimmed.length <= 2048 ? trimmed : '';
};

export const normalizeEmail = e => String(e || '').trim().toLowerCase();
export const isValidEmail = e => typeof e === 'string' && e.length <= 254 && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e);

const unplace = (s, id) => {
  for (const d of Object.values(s.days)) {
    if (Array.isArray(d.stops)) d.stops = d.stops.filter(x => x.place !== id);
  }
};

function sanitizeMembersForState(members) {
  const out = {};
  for (const [id, m] of Object.entries(cleanObj(members))) {
    if (!okId(id)) throw new OpError('成員代號格式不對', 400);
    const cm = cleanObj(m);
    const item = {
      name: String(cm.name || id).trim().slice(0, 20) || id,
      order: Number.isFinite(+cm.order) ? +cm.order : 99,
    };
    const photo = safePhotoUrl(cm.photo);
    if (photo) item.photo = photo;
    if (cm.nameCustom) item.nameCustom = true;
    out[id] = item;
  }
  return out;
}

/**
 * Apply a single operation to state `s` (mutates `s` in place) under caller identity.
 * Throws OpError with HTTP status (400 or 403) if invalid or unauthorized.
 *
 * @param {object} s - Mutable trip state clone
 * @param {object} o - Operation payload
 * @param {{ memberId: string, isAdmin: boolean }} caller
 */
export function applyOp(s, o, caller) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new OpError('操作格式不對', 400);
  if (!caller?.memberId || !Object.hasOwn(s.members, caller.memberId)) {
    throw new OpError('沒有權限執行這個操作', 403, 'NOT_ALLOWED');
  }
  const isAdmin = !!caller.isAdmin;

  if (o.op === 'trip') {
    if (!isAdmin) throw new OpError('只有管理者可以修改行程設定', 403, 'FORBIDDEN_OP');
    const v = cleanObj(o.value);
    const allowed = {};
    if (Object.hasOwn(v, 'title')) {
      const title = String(v.title ?? '').trim().slice(0, 40);
      if (!title) throw new OpError('行程名稱不能是空的', 400);
      allowed.title = title;
    }
    if (Object.hasOwn(v, 'start')) {
      if (typeof v.start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.start)) throw new OpError('出發日期格式不對', 400);
      allowed.start = v.start;
    }
    if (Object.hasOwn(v, 'rate')) {
      if (v.rate === null || v.rate === '') allowed.rate = null;
      else {
        const r = Number(v.rate);
        if (!Number.isFinite(r) || r < 0.1 || r > 100) throw new OpError('匯率數值不對', 400);
        allowed.rate = r;
      }
    }
    Object.assign(s.trip, allowed);
    return;
  }

  if (o.op === 'move') {
    if (!okId(o.place) || !Object.hasOwn(s.places, o.place)) throw new OpError('這個地點已經被刪掉了', 400);
    let old;
    for (const d of Object.values(s.days)) old ??= d.stops.find(x => x.place === o.place);
    unplace(s, o.place);
    if (o.day != null) {
      if (!Object.hasOwn(s.days, o.day)) throw new OpError('沒有這一天', 400);
      const st = s.days[o.day].stops;
      st.splice(Math.max(0, Math.min(o.index ?? st.length, st.length)), 0, old || { place: o.place });
    }
    return;
  }

  if (o.op === 'replace') {
    if (!isAdmin) throw new OpError('只有管理者可以匯入備份還原', 403, 'FORBIDDEN_OP');
    const n = cleanObj(o.value);
    if (!n.trip || typeof n.trip !== 'object' || COLLS.some(c => !n[c] || typeof n[c] !== 'object' || Array.isArray(n[c])) || Object.values(n.days).some(d => !d || !Array.isArray(d.stops))) {
      throw new OpError('這不是行程備份檔', 400);
    }
    const tripIn = cleanObj(n.trip);
    s.trip = {
      title: String(tripIn.title || '香港家庭旅行').trim().slice(0, 40) || '香港家庭旅行',
      start: typeof tripIn.start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tripIn.start) ? tripIn.start : s.trip.start,
      rate: tripIn.rate === null || tripIn.rate === undefined || tripIn.rate === '' ? null : (Number.isFinite(+tripIn.rate) && +tripIn.rate >= 0.1 && +tripIn.rate <= 100 ? +tripIn.rate : null),
    };
    for (const c of COLLS) {
      if (c === 'members') {
        s.members = sanitizeMembersForState(n.members);
      } else {
        const nextColl = {};
        for (const [k, v] of Object.entries(cleanObj(n[c]))) {
          if (!okId(k)) throw new OpError('備份檔裡有無效的代號', 400);
          nextColl[k] = cleanObj(v);
        }
        s[c] = nextColl;
      }
    }
    return;
  }

  if (!COLLS.includes(o.coll) || !okId(o.id)) throw new OpError('不認得的操作', 400);
  const c = s[o.coll];

  if (o.coll === 'members') {
    if (o.op !== 'patch') throw new OpError('不能新增或刪除成員', 403, 'FORBIDDEN_OP');
    if (o.id !== caller.memberId) throw new OpError('只能修改自己的名字', 403, 'FORBIDDEN_OP');
    if (!Object.hasOwn(c, o.id)) throw new OpError('找不到這個成員', 400);
    const v = cleanObj(o.value);
    const badKeys = Object.keys(v).filter(k => k !== 'name');
    if (badKeys.length) throw new OpError('只能修改自己的名字', 403, 'FORBIDDEN_OP');
    const name = String(v.name ?? '').trim().slice(0, 20);
    if (!name) throw new OpError('名字不能是空的', 400);
    c[o.id].name = name;
    c[o.id].nameCustom = true;
    return;
  }

  if (o.coll === 'votes') {
    if (o.op === 'patch') throw new OpError('不認得的操作', 400);
    const idx = o.id.lastIndexOf('_');
    if (idx <= 0) throw new OpError('投票格式不對', 400);
    const placeId = o.id.slice(0, idx);
    const voterId = o.id.slice(idx + 1);
    if (!okId(placeId)) throw new OpError('投票格式不對', 400);
    if (voterId !== caller.memberId) throw new OpError('只能用自己的身分投票', 403, 'FORBIDDEN_OP');
    if (o.op === 'put') {
      c[o.id] = { on: true };
    } else if (o.op === 'del') {
      delete c[o.id];
    } else throw new OpError('不認得的操作', 400);
    return;
  }

  if (o.coll === 'comments') {
    if (o.op === 'put') {
      const v = cleanObj(o.value);
      if (Object.hasOwn(c, o.id) && c[o.id].by !== caller.memberId) {
        throw new OpError('不能修改別人的留言', 403, 'FORBIDDEN_OP');
      }
      if (v.by !== caller.memberId) throw new OpError('只能用自己的身分留言', 403, 'FORBIDDEN_OP');
      const text = String(v.text ?? '').trim().slice(0, 300);
      if (!text) throw new OpError('留言不能是空的', 400);
      c[o.id] = { place: String(v.place || ''), by: caller.memberId, text, at: Number.isFinite(+v.at) ? +v.at : Date.now() };
      return;
    }
    if (o.op === 'patch') {
      if (!Object.hasOwn(c, o.id)) throw new OpError('這一筆已經被刪掉了', 400);
      if (c[o.id].by !== caller.memberId) throw new OpError('不能修改別人的留言', 403, 'FORBIDDEN_OP');
      const v = cleanObj(o.value);
      if (Object.hasOwn(v, 'by') && v.by !== caller.memberId) throw new OpError('只能用自己的身分留言', 403, 'FORBIDDEN_OP');
      if (Object.hasOwn(v, 'text')) {
        const text = String(v.text ?? '').trim().slice(0, 300);
        if (!text) throw new OpError('留言不能是空的', 400);
        c[o.id].text = text;
      }
      return;
    }
    if (o.op === 'del') {
      if (!Object.hasOwn(c, o.id)) return;
      if (c[o.id].by !== caller.memberId && !isAdmin) throw new OpError('不能刪除別人的留言', 403, 'FORBIDDEN_OP');
      delete c[o.id];
      return;
    }
    throw new OpError('不認得的操作', 400);
  }

  if (o.coll === 'days') {
    if (o.op === 'put' || o.op === 'del') {
      if (!isAdmin) throw new OpError('只有管理者可以增減天數', 403, 'FORBIDDEN_OP');
    } else if (o.op === 'patch') {
      if (!Object.hasOwn(c, o.id)) throw new OpError('這一筆已經被刪掉了', 400);
      const v = cleanObj(o.value);
      if (Object.hasOwn(v, 'date') && v.date !== c[o.id].date && !isAdmin) {
        throw new OpError('只有管理者可以修改日期', 403, 'FORBIDDEN_OP');
      }
      Object.assign(c[o.id], v);
      return;
    }
  }

  if (o.coll === 'places' && (o.op === 'put' || o.op === 'patch')) {
    const v = cleanObj(o.value);
    // Allow null or any existing member so undo-delete can restore another member's place.
    if (Object.hasOwn(v, 'by') && v.by !== null && v.by !== undefined && !Object.hasOwn(s.members, v.by)) {
      throw new OpError('成員不存在', 400);
    }
    if (o.op === 'put') c[o.id] = v;
    else {
      if (!Object.hasOwn(c, o.id)) throw new OpError('這一筆已經被刪掉了', 400);
      Object.assign(c[o.id], v);
    }
    return;
  }

  if (o.coll === 'expenses' && (o.op === 'put' || o.op === 'patch')) {
    const v = cleanObj(o.value);
    // Preserve logging expenses on behalf of another family member (payer can be any existing member).
    if (Object.hasOwn(v, 'payer') && !Object.hasOwn(s.members, v.payer)) {
      throw new OpError('付款人不在成員名單內', 400);
    }
    if (Object.hasOwn(v, 'for')) {
      if (!Array.isArray(v.for) || !v.for.length || v.for.some(m => !Object.hasOwn(s.members, m))) {
        throw new OpError('分攤成員不正確', 400);
      }
    }
    if (Object.hasOwn(v, 'amount') && (!Number.isFinite(+v.amount) || +v.amount <= 0)) {
      throw new OpError('金額必須大於 0', 400);
    }
    if (Object.hasOwn(v, 'cur') && !['HKD', 'TWD', 'CNY', 'MOP'].includes(v.cur)) {
      throw new OpError('幣別不對', 400);
    }
    if (o.op === 'put') c[o.id] = v;
    else {
      if (!Object.hasOwn(c, o.id)) throw new OpError('這一筆已經被刪掉了', 400);
      Object.assign(c[o.id], v);
    }
    return;
  }

  if (o.op === 'put') c[o.id] = cleanObj(o.value);
  else if (o.op === 'patch') {
    if (!Object.hasOwn(c, o.id)) throw new OpError('這一筆已經被刪掉了', 400);
    Object.assign(c[o.id], cleanObj(o.value));
  } else if (o.op === 'del') {
    delete c[o.id];
    if (o.coll === 'places') {
      unplace(s, o.id);
      for (const d of Object.values(s.days)) {
        if (d.startId === o.id) d.startId = null;
        if (d.endId === o.id) d.endId = null;
      }
    }
  } else throw new OpError('不認得的操作', 400);
}

/**
 * Validate and apply a batch of operations atomically to a cloned state.
 */
export function applyOps(currentState, ops, caller) {
  if (!Array.isArray(ops) || ops.length > 200) throw new OpError('操作批次格式不對', 400);
  const next = structuredClone(currentState);
  for (const o of ops) applyOp(next, o, caller);
  return next;
}

const GENERIC_SHOP_END = /(?:飯店|酒店|餅店|書店|商店|便利店|專賣店|藥店|茶店|麵店|冰店|肉店|花店|金店|老店|咖啡店|甜點店|小店|名店|百貨店)$/;

/**
 * Generate up to 3 progressive search terms (exact first) to tolerate Google Maps branch suffixes
 * like "蘭芳園 尖沙咀店" or "泰昌餅家（中環店）" when querying OpenStreetMap Nominatim.
 */
export function searchCandidates(raw) {
  const q0 = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!q0) return [];
  const out = [];
  const add = s => {
    const t = String(s || '').trim().replace(/\s+/g, ' ');
    if (t && t.length >= 2 && !out.includes(t)) out.push(t);
  };
  add(q0);
  const noParen = q0.replace(/\s*[（(][^）)]{1,30}[）)]\s*$/g, '').trim();
  if (noParen !== q0) add(noParen);
  const stripBranch = s => {
    if (/(?:旗艦店|創始店|分店|總店)$/.test(s)) return s.replace(/\s*(?:旗艦店|創始店|分店|總店)$/, '').trim();
    if (/店$/.test(s) && !GENERIC_SHOP_END.test(s)) return s.replace(/店$/, '').trim();
    return s;
  };
  const b1 = stripBranch(q0);
  if (b1 !== q0) add(b1);
  const base = noParen || q0;
  const b2 = stripBranch(base);
  if (b2 !== base) add(b2);
  const firstWord = b2.split(' ')[0];
  if (firstWord && firstWord !== b2 && firstWord.length >= 2 && /[\u4e00-\u9fff]/.test(firstWord)) {
    add(firstWord);
  }
  return out.slice(0, 3);
}

export function firstFreeMemberId(members, entries) {
  const used = new Set(Object.values(entries || {}).map(x => x?.memberId).filter(Boolean));
  const ordered = Object.entries(members || {})
    .sort((a, b) => (a[1]?.order ?? 99) - (b[1]?.order ?? 99))
    .map(([id]) => id);
  return ordered.find(id => !used.has(id)) || null;
}

export function countFreeSlots(members, entries) {
  const used = new Set(Object.values(entries || {}).map(x => x?.memberId).filter(Boolean));
  return Object.keys(members || {}).filter(id => !used.has(id)).length;
}

/**
 * Resolve login access for an authenticated Google email, optionally auto-joining into
 * the next free member slot when `openJoin` is enabled and auto-closing once full.
 */
export function resolveLoginAllowlist({ email, entries, openJoin, members, bootstrapAdminEmail, now = Date.now() }) {
  const e = normalizeEmail(email);
  const boot = normalizeEmail(bootstrapAdminEmail);
  const nextEntries = { ...(entries || {}) };
  const isOpen = Boolean(openJoin);
  if (!e) return { allowed: false, reason: 'NOT_ALLOWED', changed: false, entries: nextEntries, openJoin: isOpen };

  const hit = nextEntries[e];
  if (boot && e === boot) {
    const memberId = hit?.memberId || 'm1';
    if (!members?.[memberId]) return { allowed: false, reason: 'NOT_ALLOWED', changed: false, entries: nextEntries, openJoin: isOpen };
    return {
      allowed: true,
      access: { email: e, memberId, role: 'admin', isAdmin: true },
      changed: false,
      entries: nextEntries,
      openJoin: isOpen,
    };
  }

  if (hit?.memberId && members?.[hit.memberId]) {
    const isAdmin = hit.role === 'admin';
    return {
      allowed: true,
      access: { email: e, memberId: hit.memberId, role: isAdmin ? 'admin' : 'member', isAdmin },
      changed: false,
      entries: nextEntries,
      openJoin: isOpen,
    };
  }

  if (!isOpen) {
    return { allowed: false, reason: 'NOT_ALLOWED', changed: false, entries: nextEntries, openJoin: false };
  }

  const freeId = firstFreeMemberId(members, nextEntries);
  if (!freeId) {
    return { allowed: false, reason: 'FULL', changed: true, entries: nextEntries, openJoin: false };
  }

  nextEntries[e] = { memberId: freeId, role: 'member', addedAt: now, addedBy: 'auto-join' };
  const stillHasRoom = Boolean(firstFreeMemberId(members, nextEntries));
  return {
    allowed: true,
    access: { email: e, memberId: freeId, role: 'member', isAdmin: false },
    changed: true,
    entries: nextEntries,
    openJoin: stillHasRoom,
  };
}
