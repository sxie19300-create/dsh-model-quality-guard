# MQG V1 · Step 6 实现规格：真实 Provider 通道与轮次调度

## 0. 边界

工作目录 `<repo>`（已有 Step 1–5 + 门禁，全部测试全绿）。

- ✅ **你只允许**：新建 `src/transport.ts`、新建 `src/scheduler.ts`、新建 `tests/transport.test.ts`、新建 `tests/scheduler.test.ts`
- ❌ 不改任何已有文件（`index.ts`/`types.ts`/`state.ts`/`observe.ts`/`trajectory.ts`/`statemachine.ts`/`ledger.ts`/`probe.ts`/`gate.ts`/`modelsignal.ts`/`README.md`/`package.json`/`tsconfig*.json`）
- ❌ 不 git commit、不装包
- ⚠️ **绝对不要发真实网络请求**。你的测试全部用假 transport / 假 llm。真实冒烟由主代理在获得用户批准后另行执行。

所有类型在 `transport.ts` / `scheduler.ts` 内定义并导出。主代理负责接线。

## 1. 本机事实（决定设计，必须遵守）

| 事实 | 来源 | 影响 |
|---|---|---|
| `ctx.llm.stream(options: GenerateOptions): AsyncIterable<StreamChunk>` | 本机 inspect `llm` 服务 | 这是唯一合法的主动请求入口 |
| `GenerateOptions = { provider, model, reasoningEffort?, messages, system?, tools?, temperature?, maxTokens?, stop?, signal?, sessionId?, purpose? }` | `dsh-llm` 契约 | 只填必要的字段 |
| `StreamChunk` 联合：`block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta` / `block-end` / `usage` / `finish` | 同上 | **只读 `text-delta.text`**（拼答案）与 `finish.reason`、`usage` |
| `FinishReason = {kind:'stop'|'tool-calls'|'max-tokens'} \| {kind:'aborted', failure} \| {kind:'error', failure}` | 同上 | `error`/`aborted` → 该侧无效 |
| `LlmFailure = { message, code, status?, providerRetryAfterMs?, requestId?, offloadImages? }` | 同上 | 只读 `code`/`status`，**绝不读 message** |
| 官方通道：由 `officialProvider` / `officialModel` 配置 | 部署环境的 profile | 官方侧路由（付费参照） |
| 订阅通道：由 `goProvider` / `goModel` 配置 | 部署环境的 profile | Go 侧路由 |
| 对照要求：两侧 `model` 与 `reasoningEffort` 必须相同 | — | 不满足时 L2/L3 返回 `ROUTE_NOT_COMPARABLE`，不做降级比较 |
| 未配置任一字段 | — | `/mqg check` 直接返回 `ROUTE_NOT_CONFIGURED`，不发请求 |
| 无货币费率、无 token 额度接口、`getBalance` 只有钱包余额 | Step 0 核验 | 费用/额度**必须**由用户显式提供，否则拒绝真实审计 |
| `reasoningTokens` 恒缺 | Step 0 | 不影响本模块 |

## 2. `src/transport.ts` —— 真实通道

### 2.1 路由配置

```ts
/** 一侧探针路由。 */
export interface ProbeRouteConfig {
  provider: string
  model: string
  /** 显式 reasoning 档位；两侧必须一致才可比。 */
  reasoningEffort?: string
}

export const DEFAULT_GO_ROUTE: ProbeRouteConfig = {
  provider: '',
  model: '',
  reasoningEffort: 'high',
}
export const DEFAULT_OFFICIAL_ROUTE: ProbeRouteConfig = {
  provider: '',
  model: '',
  reasoningEffort: 'high',
}

/**
 * 两侧是否可比（规格要求"无法证明可比时给出 INCONCLUSIVE"）。
 *
 * 可比条件（全部满足才算可比）：
 *   1. 两侧 model 字面量相同（同一模型名的不同 provider 才谈得上对照）
 *   2. 两侧 reasoningEffort 相同
 * 否则返回不可比原因。**不要**因为"两个都是 deepseek"就判可比。
 */
export function comparabilityOf(go: ProbeRouteConfig, official: ProbeRouteConfig):
  | { comparable: true }
  | { comparable: false; reason: 'MODEL_MISMATCH' | 'EFFORT_MISMATCH' }
```

### 2.2 传输接口（与 `probe.ts` 的 `ProbeTransport` 结构兼容）

```ts
export interface ProbeRequest {
  question: { id: string; prompt: string; answerKind: string }
  route: 'go' | 'official'
  maxInputTokens: number
  maxOutputTokens: number
  system: string
}

export type ProbeSendResult =
  | { ok: true; rawOutput: string; usage?: { inputTokens?: number; outputTokens?: number }; finishReason?: string }
  | { ok: false; invalidReason: string }

/** `probe.ts` 的 `ProbeTransport.send` 就是这个签名，直接可用。 */
export interface ProbeTransport {
  send(request: ProbeRequest): Promise<ProbeSendResult>
}

/** 宿主 llm 服务的**最小结构副本**（不 import DSH 私有类型）。 */
export interface LlmStreamService {
  stream(options: {
    provider: string
    model: string
    reasoningEffort?: string
    messages: { role: 'user'; content: { type: 'text'; text: string }[] }[]
    system?: string
    maxTokens?: number
    signal?: AbortSignal
  }): AsyncIterable<unknown>
}

export interface LlmProbeTransportOptions {
  llm: LlmStreamService
  go: ProbeRouteConfig
  official: ProbeRouteConfig
  /** 单次请求超时（默认 60_000）；超时按 invalid 处理并 abort。 */
  timeoutMs?: number
  /** 测试注入。 */
  now?: () => number
}

export function createLlmProbeTransport(options: LlmProbeTransportOptions): ProbeTransport
```

### 2.3 `send` 的实现要求

1. 按 `request.route` 选 `go` 或 `official` 配置。
2. 调 `llm.stream({ provider, model, reasoningEffort, system, maxTokens: request.maxOutputTokens, messages: [{role:'user', content:[{type:'text', text: request.question.prompt}]}], signal })`。
3. 用 `AbortController` + `setTimeout` 实现超时；**超时必须 abort 并清理定时器**（`clearTimeout` 放在 `finally`）。
4. 遍历流：
   - `chunk.type === 'text-delta'` 且 `typeof chunk.text === 'string'` → 追加到 `output`
   - `chunk.type === 'finish'` → 记 `reason.kind`；若 `kind === 'error'` 或 `'aborted'`，读 `reason.failure.code`（**不读 message**）作为 invalid 依据
   - `chunk.type === 'usage'` → 记 `usage.inputTokens` / `outputTokens`（只取数字）
   - **其他 chunk 一律忽略**（`reasoning-delta` 不读、`tool-call-delta` 不读）
5. 判定：
   - `finishReason === 'error'` → `{ok:false, invalidReason: 'provider-error:' + code}`（code 缺省用 `'unknown'`）
   - `finishReason === 'aborted'` → `{ok:false, invalidReason: 'aborted:' + code}`
   - 超时 → `{ok:false, invalidReason: 'timeout'}`
   - 流抛异常 → `{ok:false, invalidReason: 'transport:' + errorClassName}`（只取错误类名，不用 message）
   - 其余（`stop` / `tool-calls` / `max-tokens` / 没收到 finish）→ `{ok:true, rawOutput: output, ...}`
6. `rawOutput` **只留在内存**，绝不自持久化、绝不进日志。
7. 输出上限：`maxOutputTokens` 必传；`maxInputTokens` 用于**前置校验**——在发请求前检查 `request.question.prompt.length` 换算的粗估输入 token（`Math.ceil(chars / 4)`）是否超过 `maxInputTokens`，超了就 `{ok:false, invalidReason:'input-too-large'}` 且**不发请求**。

### 2.4 计费辅助（供 scheduler 算最坏费用）

```ts
/** 用户自填单价（美元 / 百万 token）。0 表示"未知"。 */
export interface PriceConfig {
  officialInputUSDPerMTok: number
  officialOutputUSDPerMTok: number
}

/**
 * 一轮官方侧最坏费用。
 *
 * 公式：`requests * (maxInputTokens * inPrice + maxOutputTokens * outPrice) / 1e6`
 * 任一侧单价为 0 或非有限 → 返回 `Infinity`（表示**不可计算**，调用方必须据此拒绝）。
 * 注意 reasoning token 是否计入 output 上限本机无法证明，因此**按全部 output 计费**
 * 是保守上界（规格要求"不能保守预留时不发请求"）。
 */
export function worstCaseOfficialCostUSD(
  requests: number,
  maxInputTokens: number,
  maxOutputTokens: number,
  price: PriceConfig,
): number
```

## 3. `src/scheduler.ts` —— 轮次调度

把 `probe.ts` 的 `buildRound` / `runRound` / 状态机 / 账本串起来，但**不 import 它们**（用注入接口，保持可测）。

### 3.1 依赖注入

```ts
export interface SchedulerDeps {
  /** 发一轮探针（通常是 probe.ts 的 runRound 绑定）。 */
  runProbeRound(input: {
    level: 1 | 2 | 3
    round: unknown
    transport: ProbeTransport
    limits: { maxInputTokens: number; maxOutputTokens: number }
  }): Promise<RunProbeRoundOutput>
  buildRound(input: { level: 1 | 2 | 3; seed: number }): unknown
  transport: ProbeTransport
  /** 预算账本（本机 ledger.ts 的形状）。 */
  budget: {
    reserve(input: unknown): Promise<{ ok: boolean; reason?: string; detail?: string }>
    settle(input: unknown): Promise<{ duplicate?: boolean }>
    releaseRound(input: { roundId: string; now: number; reason: string }): Promise<{ released: boolean }>
  }
  /** 状态机（本机 statemachine.ts 的形状）。 */
  state: {
    recordRound(input: unknown): unknown
    route(routeKey: string): { state: string } | undefined
  }
  /** 审计落盘（由 index 接到有界队列）。 */
  emitAudit(record: Record<string, unknown>): void
  /** 配置。 */
  config: SchedulerConfig
  now?: () => number
}

export interface SchedulerConfig {
  go: ProbeRouteConfig
  official: ProbeRouteConfig
  price: PriceConfig
  maxProbeInputTokens: number
  maxProbeOutputTokens: number
  /** 用户声明的本轮 Go 额度占用百分比（0 = 未知 → 拒绝真实审计）。 */
  goRoundAllowancePercent: number
  /** 用户声明的 Go 剩余额度百分比（默认 100）。 */
  goRemainingPercent: number
  /** 是否允许真实主动审计（默认 false）。 */
  activeAuditEnabled: boolean
  /** 测试/演练模式：不真正发请求，用注入的假 transport。 */
  dryRun?: boolean
}

/** `probe.ts` 的 `RunRoundResult` 形状（本模块只依赖这些字段）。 */
export interface RunProbeRoundOutput {
  level: 1 | 2 | 3
  bankVersion: number
  seed: number
  l1Verdict?: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'TECHNICAL_FAILURE'
  outcomes: unknown[]
  stats?: { n: number; validPairs: number; b: number; c: number; delta: number; p: number; officialCorrectCount: number }
  confirmation?: { verdict: 'CONFIRMED' | 'NOT_CONFIRMED' | 'INCONCLUSIVE'; reasons: string[] }
  recovery?: { met: boolean; reasons: string[] }
  scoring: unknown[]
  requestsSent: { go: number; official: number }
  technicalFailures: number
}
```

### 3.2 调度编排（`checkLevel`）

```ts
export type CheckOutcome =
  | { kind: 'skipped'; reason: SkipReason; detail: string }
  | { kind: 'completed'; level: 1 | 2 | 3; roundId: string; result: RunProbeRoundOutput; transition?: unknown }
  | { kind: 'failed'; level: 1 | 2 | 3; roundId: string; reason: string; detail: string }

export type SkipReason =
  | 'AUDIT_DISABLED'
  | 'ROUTE_NOT_COMPARABLE'
  | 'COST_UNCOMPUTABLE'
  | 'BUDGET_DENIED'
  | 'L3_REQUIRES_CONFIRMATION'
  | 'CORRUPT_STATE'

export async function checkLevel(input: {
  deps: SchedulerDeps
  level: 1 | 2 | 3
  /** L3 的二次确认标记（`/mqg check 3 confirm`）。 */
  confirmed?: boolean
  /** 幂等键；缺省由调用方生成。 */
  roundId?: string
}): Promise<CheckOutcome>
```

**必须实现的判定顺序**（严格）：

1. `level === 3 && confirmed !== true` → `{kind:'skipped', reason:'L3_REQUIRES_CONFIRMATION'}`，detail 说明需要 `/mqg check 3 confirm`，并列出**将发出的请求数（24）与最坏费用**。
2. `config.activeAuditEnabled !== true` → `skipped / AUDIT_DISABLED`（默认关闭，规格要求）。
3. `comparabilityOf(go, official).comparable === false` → `skipped / ROUTE_NOT_COMPARABLE`（L1 只有 Go 侧，**不需要**可比，因此 L1 跳过此检查）。
4. 计算最坏情况：
   - `networkAttempts`：L1=2、L2=12、L3=24
   - `officialRequests`：L1=0、L2=6、L3=12
   - `goRequests`：L1=2、L2=6、L3=12
   - `officialCostUSD = worstCaseOfficialCostUSD(officialRequests, maxProbeInputTokens, maxProbeOutputTokens, price)`
   - `goAllowancePercent = config.goRoundAllowancePercent`
   - 若 `officialRequests > 0 && !Number.isFinite(officialCostUSD)` → `skipped / COST_UNCOMPUTABLE`（detail 说明需要配置两档单价）
   - 若 `goRequests > 0 && !(config.goRoundAllowancePercent > 0)` → `skipped / COST_UNCOMPUTABLE`（detail 说明需要配置 `goRoundAllowancePercent`）
5. 预留：`budget.reserve({ roundId, level, now, worstCase })`；`ok !== true` → `skipped / BUDGET_DENIED`（detail 带 `reason`）。
6. 发轮次：`buildRound({level, seed})` → `runProbeRound(...)`。**本轮不重试**（`runRound` 自身零重试）。
7. 结算：对每个已发 attempt 调 `budget.settle(...)`：
   - 请求编号 `${roundId}#${i}` 必须与账本预留时的 attemptId 约定一致（见本机 ledger：预留时 attemptId 形如 `${roundId}#${index}`）
   - `go` 侧先发（i 从 0 开始），`official` 侧随后
   - 实际用量未知时传 `status:'unknown'`（保守占用）
8. 状态转移：按 level 与结果调 `state.recordRound(...)`：
   - L1：`verdict = result.l1Verdict`；`TECHNICAL_FAILURE` → `recordRound` 传 `verdict:'TECHNICAL_FAILURE'`（状态机不动状态）
   - L2/L3：`verdict` 由 `confirmation.verdict` 映射：`CONFIRMED` → 传 `confirmed:true` 且 `verdict:'FAIL'`（对齐状态机语义：确认即能力失败）；`NOT_CONFIRMED` → `verdict:'INCONCLUSIVE'`；`INCONCLUSIVE` → `verdict:'INCONCLUSIVE'`
   - L3 且 `recovery.met === true` → `recoveryMet:true`
9. 审计：`emitAudit({kind:'probe-round', v:1, t, roundId, level, bankVersion, seed, requestsSent, technicalFailures, stats, confirmation, recovery, l1Verdict})`。**只写统计与标签，不写题面/答卷**。
10. 返回 `completed`。

异常处理：任何一步抛错 → `budget.releaseRound({roundId, now, reason})`（尽力释放未发送部分）→ 返回 `{kind:'failed', reason:'INTERNAL', detail: 错误类名}`。**绝不让异常冒到命令处理器外**。

### 3.3 每日首启与自动触发（只做判定，不实现定时器）

```ts
export interface DailyTriggerState {
  lastAutoL1DayKey?: string
}
/**
 * 判断本次是否应该自动跑 L1。
 *
 * 规格：自动触发只来自首次接入/路由更新、每日首次启动会话、L0 MODEL_SIGNAL，
 * 以及失败/恢复复核。每日首启在同一额度池每天最多一次。
 *
 * 本函数只处理"每日首启"这一条，返回 `{ should: true, dayKey }` 或 `{ should:false, reason }`。
 * 同一 dayKey 第二次调用返回 should:false。
 */
export function shouldRunDailyFirstBoot(input: {
  state: DailyTriggerState
  now: number
  timeZoneOffsetMinutes?: number
}): { should: boolean; dayKey: string; reason?: 'ALREADY_RAN_TODAY' }
```

`timeZoneOffsetMinutes` 语义与 `ledger.ts` 一致（东正，缺省由 `getTimezoneOffset` 反号推导）。**注意**：你需要自己算 dayKey，不要 import ledger。

## 4. 测试

### `tests/transport.test.ts`（至少 18 条，全部用假 llm）

1. 正常流：`text-delta` 拼接成 rawOutput
2. `finish.reason.kind === 'stop'` → ok
3. `finish.reason.kind === 'error'` + `failure.code='SERVER'` → `invalidReason='provider-error:SERVER'`
4. `finish.reason.kind === 'aborted'` → `invalidReason='aborted:...'`
5. 流抛异常 → `invalidReason` 以 `transport:` 开头，且**不含异常 message**（用含 `SECRET` 的 message 断言不出现）
6. 超时 → `invalidReason='timeout'`（用极短 timeoutMs 与一个永不结束的假流）
7. 超时后 `clearTimeout` 生效（断言测试结束后无残留定时器：用 `process.getActiveResourcesInfo()` 或简单的"等待 2×timeout 不再触发"）
8. `reasoning-delta` 的内容**不进入** rawOutput
9. `tool-call-delta` 的内容**不进入** rawOutput
10. `usage` chunk 被记录到 `usage.inputTokens/outputTokens`
11. 输入超限：prompt 很长、`maxInputTokens` 很小 → `invalidReason='input-too-large'` 且**假 llm 的 stream 未被调用**
12. `maxTokens` 被正确传给 llm.stream
13. `system` 被正确传给 llm.stream
14. go 侧用 go 路由、official 侧用 official 路由（断言 provider/model）
15. `comparabilityOf`：同 model 同 effort → comparable
16. `comparabilityOf`：model 不同 → `MODEL_MISMATCH`
17. `comparabilityOf`：effort 不同 → `EFFORT_MISMATCH`
18. `worstCaseOfficialCostUSD`：正常计算；单价为 0 → `Infinity`；非有限 → `Infinity`；requests=0 → 0

### `tests/scheduler.test.ts`（至少 16 条，全部假依赖）

1. `activeAuditEnabled:false` → `skipped / AUDIT_DISABLED`
2. L3 未确认 → `skipped / L3_REQUIRES_CONFIRMATION`，detail 含 24 与费用
3. L3 已确认 → 继续
4. L2 但对称性不可比 → `skipped / ROUTE_NOT_COMPARABLE`
5. L1 不可比也照跑（L1 只有 Go）
6. 官方单价 0 → L2 `skipped / COST_UNCOMPUTABLE`
7. `goRoundAllowancePercent: 0` → L1 `skipped / COST_UNCOMPUTABLE`
8. `budget.reserve` 返回 ok:false → `skipped / BUDGET_DENIED` 且 detail 带原因
9. 正常 L1：reserve 被调 1 次、runProbeRound 被调 1 次、settle 次数 = requestsSent 总数
10. settle 的 attemptId 形如 `${roundId}#0`、`${roundId}#1`…
11. L1 PASS → `state.recordRound` 收到 `verdict:'PASS'`
12. L1 TECHNICAL_FAILURE → `recordRound` 收到 `verdict:'TECHNICAL_FAILURE'`
13. L2 `confirmation.verdict==='CONFIRMED'` → `recordRound` 收到 `confirmed:true`
14. L2 `NOT_CONFIRMED` → `recordRound` 收到 `verdict:'INCONCLUSIVE'`
15. L3 `recovery.met===true` → `recordRound` 收到 `recoveryMet:true`
16. `runProbeRound` 抛错 → `failed` 且 `budget.releaseRound` 被调用一次
17. 审计记录里**不含**题面/答卷（用含 `SECRET_PROMPT` 的假结果断言）
18. `shouldRunDailyFirstBoot`：首次 true，同日第二次 false，跨日又 true

## 5. 验收

```
node --test tests/transport.test.ts tests/scheduler.test.ts
pnpm run check
pnpm run build
```

## 6. 汇报

1. 文件清单 + 行数
2. 两个测试文件的真实输出
3. `pnpm run check` 状态
4. 与规格的取舍/偏差
5. 主代理接线要点：`/mqg check` 需要哪些 config 字段、真实冒烟需要用户提供哪些事实