import test from 'node:test';
import assert from 'node:assert/strict';
import { optimize, optimizeGrouped, settle, schedule, parseCoords, areaOf, cityOfArea, addDays, weekday } from '../public/logic.js';

const rnd = (s => () => (s = s * 16807 % 2147483647) / 2147483647)(7);
const cost = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const len = (s, p, e, o) => { const q = [s, ...o.map(i => p[i]), e].filter(Boolean); return q.slice(1).reduce((t, x, i) => t + cost(q[i], x), 0); };
const perms = a => a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map(r => [x, ...r]));

test('順路排序與窮舉的最短長度相同', () => {
  for (let k = 0; k < 24; k++) {
    const n = 2 + k % 5, P = () => ({ x: rnd(), y: rnd() }), pts = Array.from({ length: n }, P), s = k % 2 ? P() : null, e = k % 3 ? P() : null;
    const o = optimize(s, pts, e, cost); assert.deepEqual([...o].sort(), [...Array(n).keys()]);
    assert.ok(Math.abs(len(s, pts, e, o) - Math.min(...perms([...Array(n).keys()]).map(q => len(s, pts, e, q)))) < 1e-9);
  }
});
test('超過 11 站仍回傳完整排列', () => { const pts = Array.from({ length: 15 }, () => ({ x: rnd(), y: rnd() })); assert.equal(new Set(optimize(null, pts, null, cost)).size, 15); });
test('分帳餘額總和為 0，照建議轉完全部結清', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (let k = 0; k < 50; k++) {
    const ex = Array.from({ length: 8 }, () => ({ amount: Math.round(rnd() * 90000) / 100, cur: rnd() < .5 ? 'TWD' : 'HKD', payer: ids[Math.floor(rnd() * 6)], for: ids.filter(() => rnd() < .6) }));
    const r = settle(ex, ids, 4.1), b = { ...r.bal };
    assert.ok(Math.abs(Object.values(b).reduce((x, y) => x + y, 0)) < 1e-6);
    for (const p of r.pays) { b[p.from] += p.twd; b[p.to] -= p.twd; }
    for (const v of Object.values(b)) assert.ok(Math.abs(v) < 0.5 * 6, String(v));
  }
});
test('多幣別分帳（HKD/TWD/CNY/MOP）換算正確', () => {
  const rates = { twd: 4.0, cny: 0.92, mop: 1.03 };
  const ex = [
    { amount: 92, cur: 'CNY', payer: 'a', for: ['a', 'b'] }, // = 100 HKD = 400 TWD
    { amount: 103, cur: 'MOP', payer: 'b', for: ['a', 'b'] }, // = 100 HKD = 400 TWD
    { amount: 200, cur: 'TWD', payer: 'a', for: ['a', 'b'] }, // = 200 TWD
  ];
  const r = settle(ex, ['a', 'b'], rates);
  assert.equal(r.total, 1000);
  assert.equal(r.bal.a, 100);
  assert.equal(r.bal.b, -100);
});
test('時間推算與公休、打烊提醒', () => {
  const places = { s: { lat: 0, lng: 0 }, a: { stay: 60, open: '11:00', close: '20:00' }, b: { stay: 90, closedDays: [5] }, c: { stay: 60, open: '18:00', close: '02:00' } };
  const r = schedule({ date: '2027-01-29', startTime: '09:30', startId: 's', endId: 's', stops: [{ place: 'a' }, { place: 'gone' }, { place: 'b' }, { place: 'c' }] }, places, () => ({ min: 20 }));
  assert.deepEqual(r.rows.map(x => [x.arrive, x.leave]), [[590, 650], [670, 760], [780, 840]]);
  assert.deepEqual(r.rows.map(x => x.warn), [['11:00 才開門'], ['這天公休'], ['18:00 才開門']]);
  assert.equal(r.end, 860); assert.equal(r.travel, 80);
});
test('手動 Google 地圖時間覆蓋估算（含終點與 0 分）', () => {
  const places = { s: { lat: 0, lng: 0 }, a: { stay: 60 }, b: { stay: 30 }, e: { lat: 1, lng: 1 } };
  const r = schedule({
    date: '2027-01-29', startTime: '10:00', startId: 's', endId: 'e', endManualMin: 45, endManualNote: '金巴',
    stops: [{ place: 'a', manualMin: 35, manualNote: 'A33X' }, { place: 'b', manualMin: 0, manualNote: '隔壁' }],
  }, places, () => ({ min: 99, estimated: true }));
  assert.equal(r.rows[0].leg.min, 35); assert.equal(r.rows[0].leg.manual, true); assert.equal(r.rows[0].leg.manualNote, 'A33X');
  assert.equal(r.rows[1].leg.min, 0); assert.equal(r.rows[1].arrive, r.rows[0].leave);
  assert.equal(r.last.leg.min, 45); assert.equal(r.last.leg.manualNote, '金巴');
  assert.equal(r.travel, 80);
});
test('跨城市分組順路排序不會混排不同城市', () => {
  const pts = [
    { area: '九龍', lat: 22.32, lng: 114.17 },
    { area: '香港島', lat: 22.28, lng: 114.15 },
    { area: '澳門', lat: 22.19, lng: 113.54 },
    { area: '澳門', lat: 22.15, lng: 113.57 },
  ];
  const o = optimizeGrouped(null, pts, null);
  assert.deepEqual(o.slice(0, 2).map(i => cityOfArea(pts[i].area)), ['香港', '香港']);
  assert.deepEqual(o.slice(2).map(i => cityOfArea(pts[i].area)), ['澳門', '澳門']);
});
test('日期', () => { assert.equal(weekday('2027-01-29'), 5); assert.equal(addDays('2027-01-29', 3), '2027-02-01'); });
test('Google 地圖連結與座標', () => {
  assert.deepEqual(parseCoords('https://www.google.com/maps/place/Tai+Kwun/@22.28,114.15,17z/data=!3m1!4b1!4m6!3d22.2811!4d114.1540'), { lat: 22.2811, lng: 114.154, name: 'Tai Kwun' });
  assert.equal(parseCoords('22.3046, 114.1706').lat, 22.3046); assert.equal(parseCoords('蘭芳園'), null);
});
test('分區（含港澳珠深）', () => {
  for (const [a, b, c] of [
    [22.3157, 113.9366, '離島'], [22.2811, 114.154, '香港島'], [22.29354, 114.168, '九龍'], [22.21863, 114.21243, '香港島'],
    [22.3823, 114.2744, '新界'], [22.2087, 114.0284, '離島'], [22.3428, 114.1936, '九龍'], [22.284, 114.2123, '香港島'],
    [22.1576, 113.5737, '澳門'], [22.1975, 113.5409, '澳門'], [22.2186, 113.5489, '珠海'], [22.5060, 113.9454, '深圳'],
  ]) assert.equal(areaOf(a, b), c, `${a},${b}`);
});
