import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPlanCache } from '../src/auditor.js';

test('间接视图依赖：基表 ALTER 使只引用视图的计划失效', () => {
  const result = auditPlanCache({
    now: 10,
    catalog: [
      { oid: 1, name: 'orders', kind: 'table', version: 1 },
      { oid: 2, name: 'v_orders', kind: 'view', version: 1, dependsOn: [1] },
    ],
    plans: [
      {
        id: 'P1',
        statement: 'select * from v_orders',
        planVersion: 1,
        role: 'app',
        refs: [2],
        createdAt: 0,
        statsVersion: 0,
      },
    ],
    ddl: [
      { op: 'alter', oid: 1, object: { version: 2 }, commitTime: 5, state: 'committed', txn: 'ddl-1' },
    ],
  });

  const p1 = result.plans.find((p) => p.id === 'P1');
  assert.equal(p1.status, 'invalidated');
  assert.equal(p1.usable, false);
  assert.deepEqual(p1.changedRefs, [1]);
  assert.deepEqual(result.invalidatedPlans, ['P1']);
});

test('视图未变、基表也未变时间接依赖计划保持有效', () => {
  const result = auditPlanCache({
    now: 10,
    catalog: [
      { oid: 1, name: 'orders', kind: 'table', version: 1 },
      { oid: 2, name: 'v_orders', kind: 'view', version: 1, dependsOn: [1] },
    ],
    plans: [{ id: 'P1', refs: [2], createdAt: 0 }],
    ddl: [],
  });
  assert.equal(result.plans[0].status, 'valid');
  assert.equal(result.plans[0].usable, true);
});

test('OID 重用：DROP 后新对象复用同一 oid，计划仍被判定失效', () => {
  const result = auditPlanCache({
    now: 10,
    catalog: [{ oid: 1, name: 'users', kind: 'table', version: 1 }],
    plans: [{ id: 'P1', refs: [1], createdAt: 0 }],
    ddl: [
      { op: 'drop', oid: 1, commitTime: 3, state: 'committed', txn: 'a' },
      // 新对象复用 oid=1，naive 的 oid 存在性检查会误判计划仍有效。
      { op: 'create', oid: 1, object: { name: 'users', kind: 'table', version: 2 }, commitTime: 4, state: 'committed', txn: 'b' },
    ],
    recompiles: [{ planId: 'P1', time: 6, reason: 'stats' }],
  });

  const p1 = result.plans[0];
  assert.equal(p1.invalidated, true);
  assert.equal(p1.usable, false);
  assert.deepEqual(p1.oidReusedRefs, [1]);
  assert.deepEqual(result.invalidatedPlans, ['P1']);
  assert.deepEqual(
    result.erroneousRecompiles.map((e) => [e.planId, e.reason]),
    [['P1', 'oid-reuse-rebind']],
  );
});

test('并发 DDL：committed 生效、aborted 忽略、open 仅同事务可见', () => {
  const result = auditPlanCache({
    now: 10,
    catalog: [
      { oid: 1, name: 't1', kind: 'table', version: 1 },
      { oid: 2, name: 't2', kind: 'table', version: 1 },
      { oid: 3, name: 't3', kind: 'table', version: 1 },
    ],
    plans: [
      { id: 'P1', refs: [1], createdAt: 0 },
      { id: 'P2', refs: [2], createdAt: 0 },
      { id: 'P3', refs: [3], createdAt: 0 },
      { id: 'P4', refs: [3], createdAt: 0, txn: 'txn-c' },
    ],
    ddl: [
      { op: 'alter', oid: 1, object: { version: 2 }, commitTime: 5, state: 'committed', txn: 'txn-a' },
      { op: 'drop', oid: 2, commitTime: 6, state: 'aborted', txn: 'txn-b' },
      { op: 'alter', oid: 3, object: { version: 9 }, time: 7, state: 'open', txn: 'txn-c' },
    ],
  });

  const byId = Object.fromEntries(result.plans.map((p) => [p.id, p]));
  assert.equal(byId.P1.invalidated, true, 'committed alter 应使其失效');
  assert.equal(byId.P2.invalidated, false, 'aborted drop 不应生效');
  assert.equal(byId.P3.invalidated, false, 'open DDL 对其他事务不可见');
  assert.equal(byId.P4.invalidated, true, '同事务内应看到未提交 DDL');
  assert.deepEqual(result.invalidatedPlans, ['P1', 'P4']);
});

test('pin 超时与释放顺序：显式释放和超时取较早者并排序', () => {
  const result = auditPlanCache({
    now: 8,
    catalog: [{ oid: 1, name: 't', kind: 'table', version: 1 }],
    plans: [
      { id: 'P1', refs: [1], createdAt: 0, pinnedAt: 0, pinTtl: 10 },
      { id: 'P2', refs: [1], createdAt: 0, pinnedAt: 0, pinTtl: 100 },
      { id: 'P3', refs: [1], createdAt: 0, pinnedAt: 0, pinTtl: 10 },
      { id: 'P4', refs: [1], createdAt: 0 },
    ],
    releases: [
      { planId: 'P2', time: 5 },
      { planId: 'P3', time: 20 },
    ],
  });

  assert.deepEqual(
    result.releaseOrder.map((r) => [r.planId, r.releasedAt, r.cause]),
    [
      ['P2', 5, 'explicit'],
      ['P1', 10, 'timeout'],
      ['P3', 10, 'timeout'], // 显式释放在 20，但超时 10 更早
    ],
  );
  // 未 pin 的计划不出现在释放顺序中。
  assert.ok(!result.releaseOrder.some((r) => r.planId === 'P4'));
});

test('钉住的计划被 DDL 失效后标记为 stale-pinned（继续复用风险）', () => {
  const result = auditPlanCache({
    now: 8,
    catalog: [{ oid: 1, name: 't', kind: 'table', version: 1 }],
    plans: [{ id: 'P1', refs: [1], createdAt: 0, pinnedAt: 0, pinTtl: 100 }],
    ddl: [{ op: 'drop', oid: 1, commitTime: 3, state: 'committed', txn: 'x' }],
  });

  const p1 = result.plans[0];
  assert.equal(p1.status, 'stale-pinned');
  assert.equal(p1.pinned, true);
  assert.equal(p1.usable, false);
  assert.deepEqual(p1.missingRefs, [1]);
});

test('统计版本过期触发 stats-stale，有效计划的重编译为错误重编译', () => {
  const result = auditPlanCache({
    now: 10,
    statsVersion: 2,
    catalog: [{ oid: 1, name: 't', kind: 'table', version: 1 }],
    plans: [
      { id: 'P1', refs: [1], createdAt: 0, statsVersion: 1 },
      { id: 'P2', refs: [1], createdAt: 0, statsVersion: 2 },
    ],
    recompiles: [{ planId: 'P2', time: 9 }],
  });

  const byId = Object.fromEntries(result.plans.map((p) => [p.id, p]));
  assert.equal(byId.P1.status, 'stats-stale');
  assert.equal(byId.P1.usable, false);
  assert.equal(byId.P2.status, 'valid');
  assert.equal(byId.P2.usable, true);
  assert.deepEqual(
    result.erroneousRecompiles.map((e) => [e.planId, e.reason]),
    [['P2', 'unnecessary-recompile']],
  );
});

test('视图被重定义引入新依赖时计划失效', () => {
  const result = auditPlanCache({
    now: 10,
    catalog: [
      { oid: 1, name: 'a', kind: 'table', version: 1 },
      { oid: 2, name: 'b', kind: 'table', version: 1 },
      { oid: 3, name: 'v', kind: 'view', version: 1, dependsOn: [1] },
    ],
    plans: [{ id: 'P1', refs: [3], createdAt: 0 }],
    ddl: [
      { op: 'alter', oid: 3, object: { version: 2, dependsOn: [1, 2] }, commitTime: 4, state: 'committed', txn: 'x' },
    ],
  });

  const p1 = result.plans[0];
  assert.equal(p1.invalidated, true);
  assert.deepEqual(p1.addedRefs, [2]);
});
