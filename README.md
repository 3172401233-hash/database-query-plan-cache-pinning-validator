# database-query-plan-cache-pinning-validator
验证计划缓存钉住、DDL 和依赖失效

## 说明

这是一个**纯内存模拟**的计划缓存钉住与依赖审计器：**不连接任何数据库**，
不发起网络/ socket 通信，所有目录（catalog）、DDL、pin 与释放事件都以普通
JavaScript 对象的形式传入，审计结果同步返回。运行环境：Node.js 24.16.0。

## 使用

```js
import { auditPlanCache } from './src/auditor.js';

const result = auditPlanCache({
  now: 10,                 // 当前逻辑时钟
  statsVersion: 2,         // 全局统计信息版本
  catalog: [               // 初始目录（t=0 时的对象快照）
    { oid: 1, name: 'orders', kind: 'table', version: 1 },
    { oid: 2, name: 'v_orders', kind: 'view', version: 1, dependsOn: [1] },
  ],
  plans: [{
    id: 'P1',
    statement: 'select * from v_orders',
    planVersion: 1,
    role: 'app',
    refs: [2],             // 编译时直接引用的对象 oid
    createdAt: 0,          // 计划编译时间
    statsVersion: 1,       // 编译时的统计版本
    pinnedAt: 0,           // pin 开始时间（可省略）
    pinTtl: 50,            // pin 超时（可省略）
    txn: 'txn-1',          // 计划所在事务（用于事务内 DDL 可见性，可省略）
  }],
  ddl: [
    // state: committed（默认）| open（未提交，仅同事务可见）| aborted（忽略）
    { op: 'alter', oid: 1, object: { version: 2 }, commitTime: 5, state: 'committed', txn: 'ddl-1' },
  ],
  releases: [{ planId: 'P1', time: 8 }],   // 显式释放事件
  recompiles: [{ planId: 'P1', time: 9 }], // 已发生的重编译事件（用于审计）
});
```

## 输出

- `plans[]`：每个计划的 `status`（`valid` / `invalidated` / `stale-pinned` /
  `stats-stale`）、`usable`、失效原因及 `missingRefs` / `changedRefs` /
  `addedRefs` / `oidReusedRefs` 明细。
- `invalidatedPlans`：已失效计划 id 列表。
- `erroneousRecompiles`：错误重编译——`unnecessary-recompile`（重编译时计划
  完全有效）或 `oid-reuse-rebind`（对象被 DROP 且 oid 被重用，重编译会静默
  绑定到新对象）。
- `releaseOrder`：pin 释放顺序，显式释放与超时取较早者，`cause` 为
  `explicit` / `timeout` / `unreleased`。

## 语义要点

- **OID 重用**：依赖按 `(oid, version)` 判定而非仅按 oid 存在性，DROP 后
  新对象复用同一 oid 仍判失效。
- **间接视图依赖**：沿视图 `dependsOn` 做传递闭包，基表变更使只引用视图的
  计划失效；视图重定义引入新依赖同样失效。
- **pin 超时**：`pinnedAt + pinTtl` 到期自动释放；被钉住期间已失效的计划
  标记为 `stale-pinned`（即 DDL 后仍被复用的风险计划）。
- **事务内 DDL**：`committed` 按 `commitTime` 生效；`aborted` 永不生效；
  `open` 仅对同一 `txn` 的计划可见。

## 测试

```sh
node --test
```

测试覆盖：视图间接依赖、OID 重用、并发 DDL（committed/aborted/open）、
pin 超时与释放顺序、stale-pinned、统计版本过期与错误重编译。
