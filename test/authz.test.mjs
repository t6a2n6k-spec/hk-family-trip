import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOps, OpError, safePhotoUrl, isValidEmail, normalizeEmail } from '../lib/authz.js';

function sampleState() {
  return {
    rev: 1,
    trip: { title: '香港家庭旅行', start: '2027-01-29', rate: null },
    members: {
      m1: { name: '爸', order: 1 },
      m2: { name: '媽', order: 2 },
    },
    places: {
      airport: { name: '機場', lat: 22.3, lng: 113.9, cat: 'transport', by: null },
      p1: { name: '大館', lat: 22.28, lng: 114.15, cat: 'sight', by: 'm1' },
    },
    days: {
      d1: { date: '2027-01-29', startTime: '09:30', startId: 'airport', endId: null, stops: [] },
    },
    bookings: {},
    expenses: {},
    tasks: {},
    votes: {},
    comments: {},
  };
}

test('一般成員不能替別人投票，也不能刪除別人的投票', () => {
  const s = sampleState();
  assert.throws(
    () => applyOps(s, [{ op: 'put', coll: 'votes', id: 'p1_m1', value: { on: true } }], { memberId: 'm2', isAdmin: false }),
    e => e instanceof OpError && e.status === 403 && e.code === 'FORBIDDEN_OP'
  );
  const ok = applyOps(s, [{ op: 'put', coll: 'votes', id: 'p1_m2', value: { on: true } }], { memberId: 'm2', isAdmin: false });
  assert.deepEqual(ok.votes.p1_m2, { on: true });
  assert.throws(
    () => applyOps(ok, [{ op: 'del', coll: 'votes', id: 'p1_m2' }], { memberId: 'm1', isAdmin: true }),
    e => e instanceof OpError && e.status === 403
  );
});

test('一般成員不能用別人身分留言', () => {
  const s = sampleState();
  assert.throws(
    () => applyOps(s, [{ op: 'put', coll: 'comments', id: 'c1', value: { place: 'p1', by: 'm1', text: '假冒', at: 1 } }], { memberId: 'm2', isAdmin: false }),
    e => e instanceof OpError && e.status === 403
  );
  const ok = applyOps(s, [{ op: 'put', coll: 'comments', id: 'c1', value: { place: 'p1', by: 'm2', text: '想去', at: 1 } }], { memberId: 'm2', isAdmin: false });
  assert.equal(ok.comments.c1.by, 'm2');
});

test('復原刪除別人的地點允許保留原本的 by（只要是既有成員）', () => {
  const s = sampleState();
  const after = applyOps(s, [{ op: 'put', coll: 'places', id: 'p2', value: { name: '復原地點', by: 'm1', lat: 22.28, lng: 114.15 } }], { memberId: 'm2', isAdmin: false });
  assert.equal(after.places.p2.by, 'm1');
  assert.throws(
    () => applyOps(s, [{ op: 'put', coll: 'places', id: 'p3', value: { name: '無效', by: 'ghost', lat: 22.28, lng: 114.15 } }], { memberId: 'm2', isAdmin: false }),
    e => e instanceof OpError && e.status === 400
  );
});

test('保留幫家人代記帳（payer 可選其他成員），支援 CNY 與 MOP', () => {
  const s = sampleState();
  const after = applyOps(
    s,
    [
      { op: 'put', coll: 'expenses', id: 'e1', value: { title: '晚餐', amount: 500, cur: 'HKD', payer: 'm1', for: ['m1', 'm2'], date: '2027-01-29', at: 1 } },
      { op: 'put', coll: 'expenses', id: 'e2', value: { title: '珠海晚餐', amount: 280, cur: 'CNY', payer: 'm1', for: ['m1', 'm2'], date: '2027-02-01', at: 2 } },
      { op: 'put', coll: 'expenses', id: 'e3', value: { title: '蛋撻', amount: 66, cur: 'MOP', payer: 'm2', for: ['m1', 'm2'], date: '2027-02-02', at: 3 } },
    ],
    { memberId: 'm2', isAdmin: false }
  );
  assert.equal(after.expenses.e1.payer, 'm1');
  assert.equal(after.expenses.e2.cur, 'CNY');
  assert.equal(after.expenses.e3.cur, 'MOP');
});

test('一般成員只能改自己的名字，不能新增／刪除成員，也不能改行程設定或匯入備份', () => {
  const s = sampleState();
  const renamed = applyOps(s, [{ op: 'patch', coll: 'members', id: 'm2', value: { name: '媽媽' } }], { memberId: 'm2', isAdmin: false });
  assert.equal(renamed.members.m2.name, '媽媽');
  assert.equal(renamed.members.m2.nameCustom, true);

  assert.throws(
    () => applyOps(s, [{ op: 'patch', coll: 'members', id: 'm1', value: { name: '被改名' } }], { memberId: 'm2', isAdmin: false }),
    e => e instanceof OpError && e.status === 403
  );
  assert.throws(
    () => applyOps(s, [{ op: 'put', coll: 'members', id: 'm7', value: { name: '新成員', order: 7 } }], { memberId: 'm1', isAdmin: true }),
    e => e instanceof OpError && e.status === 403
  );
  assert.throws(
    () => applyOps(s, [{ op: 'trip', value: { title: '亂改' } }], { memberId: 'm2', isAdmin: false }),
    e => e instanceof OpError && e.status === 403
  );
  assert.throws(
    () => applyOps(s, [{ op: 'replace', value: sampleState() }], { memberId: 'm2', isAdmin: false }),
    e => e instanceof OpError && e.status === 403
  );
  const replaced = applyOps(s, [{ op: 'replace', value: { ...sampleState(), trip: { title: '已還原', start: '2027-01-29', rate: 4.1 } } }], { memberId: 'm1', isAdmin: true });
  assert.equal(replaced.trip.title, '已還原');
});

test('整批操作原子性：一筆失敗就全部不生效', () => {
  const s = sampleState();
  assert.throws(() => applyOps(s, [
    { op: 'put', coll: 'votes', id: 'p1_m2', value: { on: true } },
    { op: 'put', coll: 'votes', id: 'p1_m1', value: { on: true } },
  ], { memberId: 'm2', isAdmin: false }));
  assert.equal(s.votes.p1_m2, undefined);
});

test('safePhotoUrl 與 email 驗證', () => {
  assert.equal(safePhotoUrl('https://lh3.googleusercontent.com/a/abc'), 'https://lh3.googleusercontent.com/a/abc');
  assert.equal(safePhotoUrl('javascript:alert(1)'), '');
  assert.equal(safePhotoUrl('http://example.com/a.png'), '');
  assert.equal(normalizeEmail(' Test@Example.COM '), 'test@example.com');
  assert.equal(isValidEmail('test@example.com'), true);
  assert.equal(isValidEmail('not-an-email'), false);
});

test('searchCandidates 搜尋容錯（去除分店／總店／店與括號後綴，保留餅店／酒店）', async () => {
  const { searchCandidates } = await import('../lib/authz.js');
  assert.deepEqual(searchCandidates('蘭芳園 尖沙咀店'), ['蘭芳園 尖沙咀店', '蘭芳園 尖沙咀', '蘭芳園']);
  assert.deepEqual(searchCandidates('蘭芳園（尖沙咀分店）'), ['蘭芳園（尖沙咀分店）', '蘭芳園']);
  assert.deepEqual(searchCandidates('維記咖啡粉麵 總店'), ['維記咖啡粉麵 總店', '維記咖啡粉麵']);
  assert.deepEqual(searchCandidates('安德魯餅店'), ['安德魯餅店']);
  assert.deepEqual(searchCandidates('香港半島酒店'), ['香港半島酒店']);
  assert.deepEqual(searchCandidates('Lan Fong Yuen'), ['Lan Fong Yuen']);
  assert.deepEqual(searchCandidates('   '), []);
});

test('開放自動加入（openJoin）：自動配對空位、滿額自動關閉、關閉時拒訪', async () => {
  const { resolveLoginAllowlist, countFreeSlots } = await import('../lib/authz.js');
  const members = { m1: { name: 'A', order: 1 }, m2: { name: 'B', order: 2 }, m3: { name: 'C', order: 3 } };
  const boot = 'admin@example.com';
  const baseEntries = { [boot]: { memberId: 'm1', role: 'admin' } };

  // 關閉狀態：名單外被拒
  const closed = resolveLoginAllowlist({ email: 'new1@example.com', entries: baseEntries, openJoin: false, members, bootstrapAdminEmail: boot });
  assert.equal(closed.allowed, false);
  assert.equal(closed.reason, 'NOT_ALLOWED');
  assert.equal(closed.changed, false);

  // 開啟狀態：第一位自動綁定 m2，且因還有 m3，openJoin 維持 true
  const join1 = resolveLoginAllowlist({ email: 'New1@Example.com', entries: baseEntries, openJoin: true, members, bootstrapAdminEmail: boot, now: 100 });
  assert.equal(join1.allowed, true);
  assert.equal(join1.access.memberId, 'm2');
  assert.equal(join1.access.isAdmin, false);
  assert.equal(join1.changed, true);
  assert.equal(join1.openJoin, true);
  assert.equal(join1.entries['new1@example.com'].addedBy, 'auto-join');
  assert.equal(countFreeSlots(members, join1.entries), 1);

  // 重複登入同一人不會佔新位
  const again = resolveLoginAllowlist({ email: 'new1@example.com', entries: join1.entries, openJoin: true, members, bootstrapAdminEmail: boot });
  assert.equal(again.allowed, true);
  assert.equal(again.access.memberId, 'm2');
  assert.equal(again.changed, false);

  // 最後一個名額（m3）登入後，openJoin 自動關閉
  const join2 = resolveLoginAllowlist({ email: 'new2@example.com', entries: join1.entries, openJoin: true, members, bootstrapAdminEmail: boot, now: 200 });
  assert.equal(join2.allowed, true);
  assert.equal(join2.access.memberId, 'm3');
  assert.equal(join2.openJoin, false);
  assert.equal(countFreeSlots(members, join2.entries), 0);

  // 滿額後即使傳入 openJoin: true，也拒絕並自動關閉
  const full = resolveLoginAllowlist({ email: 'stranger@example.com', entries: join2.entries, openJoin: true, members, bootstrapAdminEmail: boot });
  assert.equal(full.allowed, false);
  assert.equal(full.reason, 'FULL');
  assert.equal(full.openJoin, false);
});
