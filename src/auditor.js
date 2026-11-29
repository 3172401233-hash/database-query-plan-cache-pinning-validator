// 计划缓存钉住与依赖审计器（纯内存模拟，不连接任何数据库）。
//
// 输入：语句/计划版本/引用对象/角色/DDL/统计版本/pin 时间/释放事件。
// 输出：每个计划是否仍可用、失效计划、错误重编译、释放顺序。
//
// 语义要点：
// - 依赖按 (oid, version) 判定，而不是只按 oid，因此能识别 OID 重用
//   （对象被 DROP 后新对象复用同一 oid，naive 的 oid 存在性检查会漏判）。
// - 视图依赖做传递闭包：计划只直接引用视图，但视图底层基表变更同样使其失效。
// - 事务内 DDL：committed 的 DDL 按 commitTime 生效；aborted 永不生效；
//   open（未提交）的 DDL 只对同一事务内的计划可见。
// - pin：pinnedAt 起，显式 release 事件或 pinTtl 超时（取较早者）之前计划被钉住；
//   被钉住期间即使已失效也仍留在缓存中（stale-pinned，即“DDL 后继续复用”）。

function cloneObject(obj) {
  return { ...obj, dependsOn: [...(obj.dependsOn ?? [])] };
}

function eventTime(event) {
  return event.commitTime ?? event.time ?? 0;
}

// 重建某个时间点（可选叠加某事务未提交 DDL）下的目录快照。
function catalogAt(baseCatalog, ddlLog, time, txn) {
  const catalog = new Map();
  for (const [oid, obj] of baseCatalog) catalog.set(oid, cloneObject(obj));

  const applicable = ddlLog
    .map((event, seq) => ({ event, seq }))
    .filter(({ event }) => {
      if (event.state === 'aborted') return false;
      if (event.state === 'open') {
        // 事务内 DDL：仅同事务可见，且发生在评估时点之前。
        return txn != null && event.txn === txn && eventTime(event) <= time;
      }
      // committed（默认）
      return eventTime(event) <= time;
    })
    .sort((a, b) => eventTime(a.event) - eventTime(b.event) || a.seq - b.seq);

  for (const { event } of applicable) {
    if (event.op === 'create') {
      catalog.set(event.oid, { ...cloneObject(event.object ?? {}), oid: event.oid });
    } else if (event.op === 'drop') {
      catalog.delete(event.oid);
    } else if (event.op === 'alter') {
      const current = catalog.get(event.oid);
      if (current) {
        catalog.set(event.oid, {
          ...current,
          ...(event.object ?? {}),
          oid: event.oid,
          version: event.object?.version ?? current.version + 1,
          dependsOn: event.object?.dependsOn
            ? [...event.object.dependsOn]
            : current.dependsOn,
        });
      }
    } else {
      throw new Error(`unknown ddl op: ${event.op}`);
    }
  }
  return catalog;
}

// 从根引用出发沿视图 dependsOn 做传递闭包。
function expandDeps(catalog, rootOids) {
  const deps = new Map();
  const missingRoots = [];
  const visit = (oid) => {
    if (deps.has(oid)) return;
    const obj = catalog.get(oid);
    if (!obj) return;
    deps.set(oid, obj);
    for (const dep of obj.dependsOn) visit(dep);
  };
  for (const oid of rootOids) {
    if (!catalog.has(oid)) missingRoots.push(oid);
    visit(oid);
  }
  return { deps, missingRoots };
}

function normalizeRefOids(refs) {
  return (refs ?? []).map((ref) => (typeof ref === 'object' ? ref.oid : ref));
}

// 检测 OID 重用：编译之后存在 committed 的 drop(oid) 之后又 create(oid)。
function findOidReusedRefs(ddlLog, compileDeps, createdAt, time) {
  const reused = new Set();
  const committed = ddlLog.filter(
    (e) => e.state !== 'aborted' && e.state !== 'open' && eventTime(e) <= time,
  );
  for (const oid of compileDeps.keys()) {
    const drops = committed.filter((e) => e.op === 'drop' && e.oid === oid && eventTime(e) >= createdAt);
    const creates = committed.filter((e) => e.op === 'create' && e.oid === oid);
    if (drops.some((d) => creates.some((c) => eventTime(c) > eventTime(d) && eventTime(c) <= time))) {
      reused.add(oid);
    }
  }
  return [...reused].sort((a, b) => a - b);
}

function pinState(plan, releasesByPlan, time) {
  if (plan.pinnedAt == null) return { pinned: false, releaseAt: null, cause: 'none' };
  const explicit = releasesByPlan.get(plan.id);
  const timeoutAt = plan.pinTtl != null ? plan.pinnedAt + plan.pinTtl : null;
  let releaseAt = null;
  let cause = 'unreleased';
  if (explicit != null && (timeoutAt == null || explicit.time <= timeoutAt)) {
    releaseAt = explicit.time;
    cause = 'explicit';
  } else if (timeoutAt != null) {
    releaseAt = timeoutAt;
    cause = 'timeout';
  }
  const pinned = releaseAt == null || releaseAt > time;
  return { pinned, releaseAt, cause };
}

function evaluatePlan(plan, ctx, time) {
  const refOids = normalizeRefOids(plan.refs);
  const createdAt = plan.createdAt ?? 0;
  const compileCatalog = catalogAt(ctx.baseCatalog, ctx.ddlLog, createdAt, plan.txn);
  const nowCatalog = catalogAt(ctx.baseCatalog, ctx.ddlLog, time, plan.txn);

  const compiled = expandDeps(compileCatalog, refOids);
  const current = expandDeps(nowCatalog, refOids);

  const missingRefs = [];
  const changedRefs = [];
  for (const [oid, obj] of compiled.deps) {
    const nowObj = current.deps.get(oid);
    if (!nowObj) missingRefs.push(oid);
    else if (nowObj.version !== obj.version) changedRefs.push(oid);
  }
  // 视图被重定义引入了新依赖，同样视为失效。
  const addedRefs = [];
  for (const oid of current.deps.keys()) {
    if (!compiled.deps.has(oid)) addedRefs.push(oid);
  }
  const missing = [...compiled.missingRoots, ...missingRefs].sort((a, b) => a - b);
  const changed = changedRefs.sort((a, b) => a - b);
  const added = addedRefs.sort((a, b) => a - b);
  const oidReusedRefs = findOidReusedRefs(ctx.ddlLog, compiled.deps, createdAt, time);

  const invalidated = missing.length > 0 || changed.length > 0 || added.length > 0;
  const statsStale = (ctx.statsVersion ?? 0) > (plan.statsVersion ?? 0);
  const pin = pinState(plan, ctx.releasesByPlan, time);

  const reasons = [];
  if (missing.length) reasons.push(`refs dropped: ${missing.join(',')}`);
  if (changed.length) reasons.push(`refs altered: ${changed.join(',')}`);
  if (added.length) reasons.push(`new transitive deps: ${added.join(',')}`);
  if (oidReusedRefs.length) reasons.push(`oid reused: ${oidReusedRefs.join(',')}`);
  if (statsStale) reasons.push('stats version stale');
  if (invalidated && pin.pinned) reasons.push('invalidated while pinned (stale reuse risk)');

  let status = 'valid';
  if (invalidated) status = pin.pinned ? 'stale-pinned' : 'invalidated';
  else if (statsStale) status = 'stats-stale';

  return {
    id: plan.id,
    statement: plan.statement,
    role: plan.role,
    planVersion: plan.planVersion,
    status,
    usable: !invalidated && !statsStale,
    invalidated,
    statsStale,
    pinned: pin.pinned,
    missingRefs: missing,
    changedRefs: changed,
    addedRefs: added,
    oidReusedRefs,
    reasons,
  };
}

export function auditPlanCache(input) {
  const now = input.now ?? 0;
  const baseCatalog = new Map();
  for (const obj of input.catalog ?? []) baseCatalog.set(obj.oid, cloneObject(obj));
  const ddlLog = [...(input.ddl ?? [])];
  const releasesByPlan = new Map();
  for (const release of input.releases ?? []) {
    const prev = releasesByPlan.get(release.planId);
    if (!prev || release.time < prev.time) releasesByPlan.set(release.planId, release);
  }
  const ctx = {
    baseCatalog,
    ddlLog,
    releasesByPlan,
    statsVersion: input.statsVersion ?? 0,
  };

  const plans = (input.plans ?? []).map((plan) => evaluatePlan(plan, ctx, now));
  const invalidatedPlans = plans.filter((p) => p.invalidated).map((p) => p.id);

  // 错误重编译：
  // - unnecessary-recompile：重编译时点计划完全有效（无失效、统计未过期）。
  // - oid-reuse-rebind：引用对象被 DROP 且 oid 被重用，重编译若只按 oid 匹配
  //   会静默绑定到同名新对象，属于错误重编译。
  const erroneousRecompiles = [];
  for (const recompile of input.recompiles ?? []) {
    const plan = (input.plans ?? []).find((p) => p.id === recompile.planId);
    if (!plan) continue;
    const atEvent = evaluatePlan(plan, ctx, recompile.time);
    if (atEvent.oidReusedRefs.length > 0) {
      erroneousRecompiles.push({
        planId: plan.id,
        time: recompile.time,
        reason: 'oid-reuse-rebind',
        detail: `oids silently rebound after drop+create: ${atEvent.oidReusedRefs.join(',')}`,
      });
    } else if (!atEvent.invalidated && !atEvent.statsStale) {
      erroneousRecompiles.push({
        planId: plan.id,
        time: recompile.time,
        reason: 'unnecessary-recompile',
        detail: 'plan was fully valid at recompile time',
      });
    }
  }

  // 释放顺序：显式释放事件与 pin 超时取较早者，按时间升序（并列按计划 id）。
  const releaseOrder = (input.plans ?? [])
    .filter((plan) => plan.pinnedAt != null)
    .map((plan) => {
      const pin = pinState(plan, releasesByPlan, now);
      return { planId: plan.id, releasedAt: pin.releaseAt, cause: pin.cause };
    })
    .sort((a, b) => {
      const ta = a.releasedAt ?? Number.POSITIVE_INFINITY;
      const tb = b.releasedAt ?? Number.POSITIVE_INFINITY;
      return ta - tb || String(a.planId).localeCompare(String(b.planId));
    });

  return { now, plans, invalidatedPlans, erroneousRecompiles, releaseOrder };
}
