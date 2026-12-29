import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHours, hoursOf, hoursText, hoursWarn, schedule } from '../public/logic.js';
const T = s => hoursText(parseHours(s));
test('實際抓到的 OpenStreetMap 寫法', () => {
  for (const [s, want] of [
    ['Mo-Su,PH 11:30-21:30', '每天 11:30–21:30'], ['08:00-18:00', '每天 08:00–18:00'], ['24/7', '每天 24 小時'], ['14:00-24:00', '每天 14:00–00:00'], ['Mo-Su 06:30-00:00', '每天 06:30–00:00'],
    ['07:30-22:00; Th off', '週一至三、五至日 07:30–22:00；週四 公休'], ['Mo-Sa 08:00-16:30; PH off', '週一至六 08:00–16:30；週日 公休'], ['Mo-Sa 07:30-21:00; Su,PH 08:30-21:00', '週一至六 07:30–21:00；週日 08:30–21:00'],
    ['Tu-Su 10:00-18:00 open "Last Entry 30m prior"; Fr 10:00-22:00 open "Last Entry 30m prior"', '週一 公休；週二至四、六、日 10:00–18:00；週五 10:00–22:00'],
    ['Mo-Fr 10:00-18:00 open "LNY eve ~17:00; Ticket close 30m prior"; Dec 24 10:00-17:00 open "x"; Tu off; Sa,Su,PH 10:00-19:00 open "a, b; c"', '週一、三至五 10:00–18:00；週二 公休；週六、日 10:00–19:00'],
    ['Mo-Fr 13:00-21:00 open "x"; Dec 24 Mo,We-Fr 13:00-17:00; Dec 24 Sa,Su,PH 10:00-17:00; Tu off; Sa,Su 10:00-21:00; PH 10:00-21:00', '週一、三至五 13:00–21:00；週二 公休；週六、日 10:00–21:00'],
    ['Mo,We-Th,Su 10:00-18:00; Fr,Sa 10:00-20:00', '週一、三、四、日 10:00–18:00；週二 公休；週五、六 10:00–20:00'],
    ['Mo-Fr 11:30-14:30,18:00-22:00, Sa 12:00-22:00', '週一至五 11:30–14:30、18:00–22:00；週六 12:00–22:00；週日 公休'], ['Fr-Mo 18:00+', '週一、五至日 18:00 開門；週二至四 公休'],
  ]) assert.equal(T(s), want, s);
});
test('看不懂就留白', () => { for (const s of ['', null, 'sunrise-sunset', 'Apr-Sep 09:00-18:00; Oct-Mar 10:00-17:00', 'by appointment', 'Mo-Fr', 'Mo[1] 10:00-12:00', 'Mo-Fr 10-18', 'PH off', '10:00-18:00 || "call"']) assert.equal(parseHours(s), null, String(s)); });
test('提醒：午休、跨夜、公休、不確定', () => {
  const v = [['11:30', '14:30'], ['18:00', '02:00']];
  for (const [a, b, w] of [[660, 700, ['11:30 才開門']], [700, 760, []], [840, 900, ['待不滿，14:30 開始休息']], [900, 960, ['中間休息，18:00 再開']], [1470, 1530, []], [1530, 1590, ['待不滿，02:00 打烊']], [1570, 1600, ['02:00 已打烊']]]) assert.deepEqual(hoursWarn(v, a, b), w, String(a));
  assert.deepEqual(hoursWarn([], 600, 660), ['這天公休']); assert.deepEqual(hoursWarn(null, 600, 660), []); assert.deepEqual(hoursWarn([['00:00', '00:00']], 600, 660), []);
});
test('每天不同時間會套到對的星期', () => {
  const m = { stay: 60, hours: parseHours('Tu-Su 10:00-18:00; Fr 10:00-22:00') }, go = date => schedule({ date, startTime: '19:00', stops: [{ place: 'm' }] }, { m }, () => ({ min: 0 })).rows[0].warn;
  assert.deepEqual(go('2027-01-29'), []); assert.deepEqual(go('2027-01-30'), ['18:00 已打烊']); assert.deepEqual(go('2027-02-01'), ['這天公休']);
});
test('第一版的舊欄位仍讀得懂', () => { const h = hoursOf({ open: '11:00', close: '', closedDays: [1] }); assert.deepEqual(h[1], []); assert.deepEqual(h[2], [['11:00', null]]); assert.equal(hoursOf({ open: '', close: '', closedDays: [] }), null); assert.equal(hoursOf({ open: '', close: '', closedDays: [3] })[2], null); });
