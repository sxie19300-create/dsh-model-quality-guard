# MQG V1 · Step 3 实现规格：状态机、重放、冷却、清理、联合预算

## 0. 边界（非常重要）

工作目录 `<repo>`（commit `89d9ffa`，19 条测试全绿）。

**有一个并行任务正在改 `src/index.ts` 和 `src/types.ts`。所以：**

- ✅ **你只允许改**：`src/state.ts`（扩展）、新建 `src/statemachine.ts`、新建 `src/ledger.ts`、新建 `tests/state.test.ts`、新建 `tests/ledger.test.ts`
- ❌ **绝对不要改** `src/index.ts`、`src/types.ts`、`src/observe.ts`、`src/redact.ts`、`README.md`、`package.json`、`tsconfig*.json`
- ❌ 不要 `git add/commit`、不装包、不联网、不装 profile

**因为不能改 `types.ts`，所有你自己的类型都定义在 `src/statemachine.ts` / `src/ledger.ts` 内部并导出。** 主代理稍后整合。

`src/state.ts` 现有导出（可以扩展，但**不要破坏**这些签名）：`JsonlFile`（`open/append/readAll/runExclusive/file/appended`）、`Store`、`resolveStoreDir`、`errorClassOf`、`Repair`、`OpenResult`、`ReadAllResult`、`LockedFileAccess`。请先完整读一遍 `src/state.ts`。

## 1. 任务

实现规格第三节（状态机）+ 第四节-5（联合预算 —— 只做**账本与原子预留**，**不发请求**）。

### 1.1 `src/statemachine.ts`

按 routeKey 维护能力状态。状态：
```ts
export type MqgState = 'UNKNOWN' | 'HEALTHY' | 'SUSPECT' | 'DEGRADED' | 'RECOVERING'
```

L1 判定输入（由未来的探针层给出，这里只吃结论）：
```ts
export type L1Verdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'   // 2/2 对、0/2 对、1/2 对
export type ProbeRoundLevel = 1 | 2 | 3
```

转移（严格按规格 §三）：

| 从 | 到 | 条件 |
|---|---|---|
| UNKNOWN | HEALTHY | 首轮有效 L1 PASS（建立本地初始能力基准） |
| UNKNOWN / HEALTHY | SUSPECT | L1 FAIL，或收到有效 `MODEL_SIGNAL` |
| SUSPECT | HEALTHY | 连续两轮有效 L1 PASS，且触发的 L0 异常未持续（由调用方传 `l0SignalCleared: boolean`） |
| SUSPECT | DEGRADED | L2/L3 全部配对有效且达到确认标准（由调用方传 `confirmed: true`） |
| DEGRADED | RECOVERING | 用户授权的 L3 恢复轮满足恢复标准（`recoveryMet: true`） |
| RECOVERING | HEALTHY | 后续连续两轮 L1 PASS |
| RECOVERING | DEGRADED | 后续有效 L1 FAIL |
| UNKNOWN / HEALTHY / SUSPECT | UNKNOWN | 最近一次有效能力基准 > 30 天，或配置变得不可比 |
| 任意 | 原状态 | 无结论（INCONCLUSIVE / 技术失败）—— **不改变状态** |

补充规则（必须实现）：
- **PASS/FAIL streak 语义**：`passStreak` 遇 FAIL 或 INCONCLUSIVE 清零；`failStreak` 遇 PASS 或 INCONCLUSIVE 清零。INCONCLUSIVE 两者都清。
- **技术失败不算通过也不算能力失败**：`recordRound(level, verdict: 'TECHNICAL_FAILURE')` 只记审计，不动状态、不动 streak。
- **可用性故障、预算耗尽、换路、重启不得解除已有降级记录**。
- **RECOVERING 无法完成复核时保留原降级证据**，不能因基准到期把它当恢复成功。
- 新路由始于 UNKNOWN，且**保留旧路由的未解除降级记录**（旧 routeKey 的记录不能删）。
- 30 天：`lastBaselineAt` 超过 30*24*3600*1000 毫秒 → 回到 UNKNOWN（只有 UNKNOWN/HEALTHY/SUSPECT 适用）。
- 每次状态变化写一条 `state.jsonl` 记录：
  ```ts
  export interface StateTransition {
    kind: 'transition'; v: 1; t: number
    routeKey: string
    from: MqgState; to: MqgState
    reason: string          // 稳定的机器可读原因串，如 'L1_FAIL'、'MODEL_SIGNAL'、'L2_CONFIRMED'、'BASELINE_EXPIRED'、'CONFIG_INCOMPARABLE'
    level?: ProbeRoundLevel
    evidence?: { l1Verdict?: L1Verdict; b?: number; c?: number; n?: number; p?: number }
  }
  ```
- 也写 `kind:'route-snapshot'`（每次转移后一条完整快照，便于重放）：
  ```ts
  export interface RouteSnapshot {
    kind: 'route-snapshot'; v: 1; t: number
    routeKey: string; provider: string; model: string; reasoningEffort: string
    state: MqgState; passStreak: number; failStreak: number
    lastBaselineAt?: number; degradedAt?: number; degradedEvidence?: unknown
    recoveringSince?: number; modelSignalActive: boolean
    pendingL2?: { createdAt: number; expiresAt: number; evidenceRef: string }
    rounds: { at: number; level: ProbeRoundLevel; verdict: L1Verdict | 'TECHNICAL_FAILURE' }[]   // 有界，最多 20
  }
  ```

API（供主代理整合）：
```ts
export class StateMachine {
  constructor(file: JsonlFile)                      // state.jsonl
  async load(): Promise<{ routes: number; corruptAt?: number; repairs: number }>
  route(routeKey: string): RouteSnapshot | undefined
  routes(): RouteSnapshot[]
  /** 记录一轮探针结论并返回可能发生的转移（同步内存更新 + 异步落盘排队）。 */
  recordRound(input: {
    routeKey: string; provider: string; model: string; reasoningEffort: string
    level: ProbeRoundLevel; verdict: L1Verdict | 'TECHNICAL_FAILURE'
    b?: number; c?: number; n?: number; p?: number
    confirmed?: boolean; recoveryMet?: boolean; l0SignalCleared?: boolean
    baselineComparable?: boolean          // 配置是否仍可比；false → CONFIG_INCOMPARABLE
    now: number
  }): StateTransition | undefined
  /** 收到有效 MODEL_SIGNAL。 */
  recordModelSignal(input: { routeKey: string; provider: string; model: string; reasoningEffort: string; now: number }): StateTransition | undefined
  /** 基准到期检查（可被周期性调用）。 */
  expireBaselines(now: number): StateTransition[]
  /** 门禁开关：只有 DEGRADED 激活；RECOVERING 暂停。 */
  gateActive(routeKey: string): boolean
  /** 待办 L2 过期清理（48 小时）。 */
  expirePendingL2(now: number): StateTransition[]
  async flush(): Promise<void>
  stats(): { routes: number; byState: Record<MqgState, number>; transitions: number; pendingL2: number }
}
```

### 1.2 `src/ledger.ts` —— 联合预算账本（reserve → execute → settle）

按规格 §四-5。**只做账，不发请求。** 所有金额/计数都持久化到 `audit.jsonl`（预算记录属于审计域）。

窗口与额度：
```ts
export interface BudgetLimits {
  maxRoutineRequestsPerDay: number        // 12，L1/L2 的 Go+官方合计网络尝试
  maxProbeInputTokens: number             // 1500
  maxProbeOutputTokens: number            // 512
  maxOfficialCostPerDayUSD: number        // 0.05
  maxOfficialCostPerMonthUSD: number      // 1.00
  maxGoAuditAllowancePercent: number      // 1
  minRemainingGoAllowancePercent: number  // 20
  allowExtraUsage: boolean                // false
  allowPaidFallback: boolean              // false
  l3MaxAttempts: number                   // 24
}
```

必须实现：
1. **本地日/月边界**：由调用方传 `now` 与 `timeZoneOffsetMinutes`（默认取 `new Date(now).getTimezoneOffset()` 的反号），账本自己算 `dayKey`（`YYYY-MM-DD`）与 `monthKey`（`YYYY-MM`）。不要依赖系统时区假设，用显式参数。
2. **整轮最坏情况原子预留**：`reserve(round)` 在任何请求发出**之前**一次性预留：
   ```ts
   reserve(input: {
     roundId: string                 // 由调用方生成的幂等键
     level: ProbeRoundLevel
     now: number
     timeZoneOffsetMinutes?: number
     worstCase: {
       networkAttempts: number       // L1=2, L2=12, L3=24
       officialRequests: number      // L1=0, L2=6, L3=12（或调用方给的映射）
       goRequests: number
       officialCostUSD: number       // 最坏计费量（费用预留；无法可靠计算时必须由调用方传 Infinity 表示"不可预留"，本方法据此拒绝）
       goAllowancePercent: number    // 本轮最坏占各受限窗口额度的百分比
     }
   }): ReserveResult
   ```
   `ReserveResult = { ok: true; reservation: Reservation } | { ok: false; reason: BudgetDenyReason; detail: string }`
   `BudgetDenyReason = 'ROUTINE_DAILY_CAP' | 'OFFICIAL_DAILY_COST' | 'OFFICIAL_MONTHLY_COST' | 'GO_ALLOWANCE_CAP' | 'GO_MIN_REMAINING' | 'COST_UNCOMPUTABLE' | 'EXTRA_USAGE_UNPROVEN' | 'L3_ATTEMPTS_CAP' | 'ALREADY_RESERVED' | 'LEDGER_CORRUPT'`
3. **判定顺序**（必须按此顺序，先便宜的检查）：
   - `ALREADY_RESERVED`（同 roundId 已预留且未结算）
   - `LEDGER_CORRUPT`（重放时发现中间损坏）
   - `COST_UNCOMPUTABLE`（officialCostUSD 非有限数，或 allowPaidFallback=false 而无法证明不产生付费兜底）
   - `L3_ATTEMPTS_CAP`（level===3 且 networkAttempts > l3MaxAttempts）
   - `ROUTINE_DAILY_CAP`（level<=2 且当日已预留+已结算+本轮 > maxRoutineRequestsPerDay）
   - `OFFICIAL_DAILY_COST` / `OFFICIAL_MONTHLY_COST`
   - `GO_ALLOWANCE_CAP`（本轮预留后累计 > maxGoAuditAllowancePercent）
   - `GO_MIN_REMAINING`（本轮最坏后剩余 < minRemainingGoAllowancePercent）
4. **逐 attempt 幂等结算**：`settle({ roundId, attemptId, now, actual: { officialCostUSD?, inputTokens?, outputTokens?, status: 'sent'|'not-sent'|'unknown' } })`
   - 同一 `(roundId, attemptId)` 重复 settle → 幂等（第二次无效果，返回 `{duplicate:true}`）。
   - `status:'not-sent'` 才能释放该 attempt 的预留；`'unknown'` **保留保守占用**（规格要求）。
   - 结算后该 attempt 的预留从"held"转为"used"。
5. **跨日/月边界**：`settle` 时若 `now` 的 dayKey/monthKey 与预留时不同 → 记录 `windowShifted: true` 并按**预留时的窗口**结算（保守），同时给调用方返回 `{ windowShifted: true }` 让它决定是否取消未发送部分。
6. **超时/崩溃**：`open()`/`load()` 重放时，任何 `reserve` 没有对应 `settle` 的记录保持 `held` 状态（保守占用），并在 `unsettledReservations(now)` 里报告。
7. **待办绑定**：`pendingL2` 的 48 小时过期由 statemachine 管；账本只记 budget。
8. **Go 额度**：本机**无法**查 Go 额度窗口（Step 0 已核实）。因此 `goAllowancePercent` 必须由调用方提供；若调用方传 `undefined`/`NaN` → 返回 `GO_ALLOWANCE_CAP`（保守拒绝）。**不要**假装能查额度。

API：
```ts
export class BudgetLedger {
  constructor(file: JsonlFile)     // audit.jsonl（与 StateMachine 不同的文件；调用方会各传一个）
  async load(): Promise<{ reservations: number; corruptAt?: number; repairs: number }>
  reserve(input: ReserveInput): Promise<ReserveResult>
  settle(input: SettleInput): Promise<SettleResult>
  /** 释放整轮未发送的预留（仅当能证明没有发出时）。 */
  releaseRound(input: { roundId: string; now: number; reason: string }): Promise<{ released: boolean; heldAttempts: number }>
  dayUsage(now: number, tzOffsetMinutes?: number): DayUsage
  monthUsage(now: number, tzOffsetMinutes?: number): MonthUsage
  unsettledReservations(now: number): Reservation[]
  async flush(): Promise<void>
}
export interface DayUsage { dayKey: string; routineRequests: number; officialCostUSD: number; goAllowancePercent: number }
export interface MonthUsage { monthKey: string; officialCostUSD: number; goAllowancePercent: number }
```

记录格式（audit.jsonl）：
```ts
{ kind: 'budget-reserve'; v: 1; t; roundId; level; dayKey; monthKey; worstCase: {...}; attempts: AttemptHold[] }
{ kind: 'budget-settle';  v: 1; t; roundId; attemptId; status; actual: {...}; windowShifted?: true }
{ kind: 'budget-release'; v: 1; t; roundId; reason; releasedAttempts: number }
```

### 1.3 清理与损坏处理（`src/state.ts` 扩展）

在 `state.ts` 里新增（**不破坏**现有导出）：

```ts
/** 30 天清理：按需原子压缩一个 JSONL 文件。 */
export async function compactJsonl(file: string, keep: (record: unknown) => boolean): Promise<{ before: number; after: number; written: number }>
```
- 必须用 `withFileLock` + `writeFileAtomic`（整文件原子替换）。
- 保留规则由调用方给（`keep`）。
- 空文件也要能处理。
- 临时文件必须是**同一目录**的随机后缀兄弟文件，**不得**成为第四个长期数据源（写完立刻 rename，无残留；失败要清理临时文件）。

另外新增：
```ts
/** 把文件标记为不可用（中间损坏时调用），返回是否成功。 */
export async function quarantineJsonl(file: string, info: { reason: string; line?: number }): Promise<void>
```
- 做法：在该文件**旁边**写一条 `.quarantine` 记录（不是新数据源：它是一次性诊断产物，调用方负责只在需要时用），内容含 `{ t, reason, line, bytes, sha256 }`。
- **更好的做法**：如果你认为写旁路文件违反"只有三份长期文件"，就不要写文件，改为返回描述对象交给调用方记入 audit。请选后者并注释说明——避免新增数据源。

**损坏语义（必须严格）**：
- 末尾半行：忽略 + 报告 + 安全修复后继续追加（Step 1 已实现，保持不变）。
- **中间损坏**：报告，并把受影响状态或预算标为不可用；**禁止**按空白状态继续。具体到 API：`StateMachine.load()` / `BudgetLedger.load()` 若发现 `corruptAt`，返回 `corruptAt` 且内部置 `#corrupt = true`；此后：
  - `recordRound` / `recordModelSignal` 仍可更新内存，但 `flush` 抛 `MQG_STATE_CORRUPT`（调用方据此停用依赖状态的判定）；
  - `Ledger.reserve` 直接返回 `{ ok:false, reason:'LEDGER_CORRUPT' }`。

## 2. 测试

`tests/state.test.ts` + `tests/ledger.test.ts`，用 `node:test`。全部用 `os.tmpdir()` 临时目录，测后清理。不得依赖网络/DSH。

**state.test.ts 至少 16 条：**
1. UNKNOWN→HEALTHY（首轮 L1 PASS）
2. UNKNOWN→SUSPECT（L1 FAIL）
3. HEALTHY→SUSPECT（MODEL_SIGNAL）
4. SUSPECT→HEALTHY（连续两轮 PASS + l0SignalCleared）
5. SUSPECT→HEALTHY 但 l0SignalCleared=false → 不转移
6. SUSPECT→DEGRADED（confirmed:true）
7. DEGRADED→RECOVERING（recoveryMet:true）
8. RECOVERING→HEALTHY（连续两轮 PASS）
9. RECOVERING→DEGRADED（L1 FAIL）
10. INCONCLUSIVE 不改状态但清 streak
11. TECHNICAL_FAILURE 不改状态不改 streak
12. 基准 30 天到期 → UNKNOWN；且 DEGRADED 不因到期变 HEALTHY
13. `baselineComparable:false` → CONFIG_INCOMPARABLE → UNKNOWN
14. 重放：先写若干转移，新实例 `load()` 后状态一致
15. 待办 L2 48 小时过期 → `expirePendingL2` 产出记录
16. `gateActive`：只有 DEGRADED 为 true；RECOVERING 为 false
17. 旧 routeKey 的 DEGRADED 记录在新 route 出现后仍保留
18. 中间损坏 → `load()` 返回 `corruptAt`，`flush()` 抛 `MQG_STATE_CORRUPT`

**ledger.test.ts 至少 16 条：**
1. 正常预留 + 结算（4 次 L1 尝试）
2. 日上限：12 次用完后第 13 次拒绝 `ROUTINE_DAILY_CAP`
3. 同 roundId 重复预留 → `ALREADY_RESERVED`
4. `officialCostUSD: Infinity` → `COST_UNCOMPUTABLE`
5. L3 超 24 次 → `L3_ATTEMPTS_CAP`
6. 官方日费用超限 → `OFFICIAL_DAILY_COST`
7. 官方月费用超限 → `OFFICIAL_MONTHLY_COST`
8. Go 1% 上限 → `GO_ALLOWANCE_CAP`
9. Go 剩余 <20% → `GO_MIN_REMAINING`
10. `goAllowancePercent` 缺失/NaN → `GO_ALLOWANCE_CAP`（不假装能查额度）
11. settle 幂等：同 (roundId, attemptId) 两次 → 第二次 `duplicate:true`
12. `status:'not-sent'` → 释放该 attempt 的占用
13. `status:'unknown'` → 保守占用保留（`unsettledReservations` 仍含它）
14. 跨日结算 → `windowShifted:true`
15. 崩溃重放：只有 reserve 没有 settle → `unsettledReservations` 报告
16. `releaseRound` 只释放未发送的 attempt，已 sent 的不释放
17. 中间损坏 → `reserve` 返回 `LEDGER_CORRUPT`
18. 并发：`Promise.all` 同时发 20 个不同 roundId 的 reserve，日上限 12 → 恰好 12 个 ok、8 个拒绝（不能超支）

## 3. 验收

```
pnpm run check        # 注意：可能因并行任务暂时报错，此时只对你自己文件做 tsc 检查
pnpm run build
pnpm run test         # 你的 34 条 + 已有 19 条（若并行任务在改 index.ts，已有测试可能暂时失败，报告即可）
```
**特别注意**：`tsconfig.json` 的 `noUnusedLocals`/`noUnusedParameters` 是开的，导出但未使用的也必须真的被用到或 `export` 掉（导出即可）。

## 4. 汇报

1. 文件清单 + 各自行数。
2. `pnpm run test` 里**你的**测试文件的真实输出（全绿必须）。
3. `pnpm run check` 状态（如果因并行任务 index.ts/types.ts 报错，明确说明报错是否只来自那两个文件）。
4. 与规格的取舍/偏差。
5. 需要主代理整合时注意的接口要点（例如 statemachine 与 ledger 分别需要哪个 JsonlFile 实例）。