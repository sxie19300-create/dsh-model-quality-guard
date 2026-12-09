# MQG V1 · L0 模型信号规格（规格 §二-4，Step 1 遗漏项补齐）

## 0. 边界

工作目录 `<repo>`。

**主代理正在改 `src/index.ts`；别的 agent 在改 `src/gate.ts`、`src/probe.ts`。**

- ✅ **你只允许**：新建 `src/modelsignal.ts`、新建 `tests/modelsignal.test.ts`
- ❌ 不改任何已有文件（`index.ts`/`types.ts`/`state.ts`/`observe.ts`/`trajectory.ts`/`statemachine.ts`/`ledger.ts`/`probe.ts`/`gate.ts`/`README.md`/`package.json`/`tsconfig*.json`）
- ❌ 不 git commit、不装包、不联网

所有类型定义在 `src/modelsignal.ts` 内并导出。主代理负责接线。

## 1. 规格原文（必须逐条实现）

> 4. 模型信号。按同一 routeKey、thinking 模式、粗粒度上下文长度和任务阶段分组。同组至少 20 条干净的历史样本且 reasoning 中位数 ≥128 token，才开启比例规则。用不含当前评估窗口的历史基准。对最近 5 个有效样本，至少 3 个为明确的 0 或低于中位数 30%，或至少 3 个高于中位数 300%，才发出 MODEL_SIGNAL。缺失值不算 0，高低两组不凑数。最近 10 个可比请求至少 3 个异常截断时，若证据指向输出上限或配置，走配置诊断，否则产生 MODEL_SIGNAL。普通短答、取消、限流、网络或凭据故障、已知预算截断、计数错误及路由不可比从相关能力窗口排除。
>
> 仅 HEALTHY 时吸收通过异常筛选的样本。算法和保留窗口均要有界。

## 2. 本机关键事实（决定实现取舍）

- `TokenUsage.reasoningTokens` 在本机**两个内建适配器都从不赋值**（Step 0 已核实：DeepSeek 走 Anthropic 形状只映射 4 字段；pi-ai 把 reasoning 折进 output）。
- 因此**reasoning 比例规则在本机永远无法触发**。你必须：
  1. 如实实现该规则（用合成数据测试，证明算法正确）；
  2. 提供 `reasoningSignalAvailable` 标志，本机运行时为 `false`，并给出原因 `NO_REASONING_FIELD`；
  3. **不要**用 `outputTokens` 冒充 reasoning（那会变成编造信号）。
- 截断规则**本机可用**（`finishReason === 'max-tokens'` 可得）。

## 3. 实现

### 3.1 分组键

```ts
export interface SampleGroupKey {
  routeKey: string
  /** thinking 模式：'off' | 'low' | 'medium' | 'high' | 'max' | 'default' */
  thinking: string
  /** 粗粒度上下文长度桶：'0-8k' | '8k-32k' | '32k-128k' | '128k+' */
  contextBucket: string
  /** 任务阶段：'first-step' | 'mid-turn' | 'tool-followup' */
  phase: string
}
export function groupKeyOf(input: SampleGroupKey): string   // 稳定 join，'\0' 分隔
export function contextBucketOf(inputTokens: number | undefined): string
```
- `contextBucketOf(undefined)` → `'unknown'`（**缺失不归入任何已知桶**，不当作 0）。
- 阶段判定由调用方传入（主代理会从 `step` 与是否存在前置 tool 结果推断）；本模块只接收字符串。

### 3.2 样本与排除

```ts
export interface ModelSignalSample {
  /** 唯一键（主代理用 `${session}:${seq}`），用于去重。 */
  id: string
  at: number
  group: SampleGroupKey
  /** 无可用 reasoning 字段时省略（**不能填 0**）。 */
  reasoningTokens?: number
  outputTokens?: number
  /** 本次请求是否显式设置了输出上限（来自 EpochHeader.config.maxTokens）。 */
  explicitMaxTokens?: number
  finishReason?: string          // 'stop'|'tool-calls'|'max-tokens'|'aborted'|'error'|...
  /** 排除原因（由调用方判定后传入）；非空则该样本不进能力窗口。 */
  excludeReason?:
    | 'short-answer'        // 普通短答（outputTokens 很小且 finishReason 正常）
    | 'cancelled'           // aborted / interrupted
    | 'rate-limited'
    | 'network'
    | 'credential'
    | 'budget-truncated'    // 已知预算截断
    | 'usage-mismatch'      // 计数错误
    | 'route-incomparable'
    | 'failed-attempt'
}
```

### 3.3 检测器

```ts
export interface ModelSignalConfig {
  /** 同组最少干净历史样本数（默认 20）。 */
  minBaselineSamples: number
  /** reasoning 中位数下限（默认 128）。 */
  minReasoningMedian: number
  /** 评估窗口（默认最近 5 个有效样本）。 */
  evaluationWindow: number
  /** 低侧阈值比例（默认 0.3，即 <30%）。 */
  lowRatio: number
  /** 高侧阈值比例（默认 3.0，即 >300%）。 */
  highRatio: number
  /** 触发所需命中数（默认 3）。 */
  minHits: number
  /** 截断规则窗口（默认最近 10 个可比请求）。 */
  truncationWindow: number
  /** 截断触发阈值（默认 3）。 */
  truncationHits: number
  /** 每组保留样本上限（默认 64）。 */
  maxSamplesPerGroup: number
  /** 全局分组上限（默认 128）。 */
  maxGroups: number
}
export interface ModelSignalConfigDefaults extends ModelSignalConfig {}
export const DEFAULT_MODEL_SIGNAL_CONFIG: ModelSignalConfig

export type ModelSignalVerdict =
  | { kind: 'none'; reason: 'insufficient-baseline' | 'no-reasoning-field' | 'within-band' | 'no-anomaly' }
  | { kind: 'MODEL_SIGNAL'; trigger: 'REASONING_LOW' | 'REASONING_HIGH' | 'TRUNCATION'; evidence: SignalEvidence }
  | { kind: 'CONFIG_DIAGNOSIS'; trigger: 'TRUNCATION_WITH_EXPLICIT_CAP'; evidence: SignalEvidence }

export interface SignalEvidence {
  groupKey: string
  baselineSamples: number
  baselineMedian: number | null
  windowSize: number
  hits: number
  /** 命中样本的 id（最多 5 个，供审计追踪，不含任何正文）。 */
  hitIds: string[]
  threshold?: { low?: number; high?: number }
  truncationCount?: number
  explicitCapCount?: number
}

export interface ModelSignalStatus {
  /** reasoning 比例规则在本机是否可用（无 reasoning 字段 → false）。 */
  reasoningSignalAvailable: boolean
  reasoningSignalReason?: 'NO_REASONING_FIELD'
  /** 截断规则可用性。 */
  truncationSignalAvailable: boolean
  groups: number
  samples: number
  /** 每组可用性（有多少组已建立基准）。 */
  readyGroups: number
  /** 因排除规则丢弃的样本计数。 */
  excluded: Record<string, number>
}

export class ModelSignalDetector {
  constructor(config?: Partial<ModelSignalConfig>)
  /** 吸收一个样本；返回该样本引起的判定（可能为 none）。 */
  observe(sample: ModelSignalSample): ModelSignalVerdict
  /** 只查询当前判定，不吸收样本（幂等、无副作用）。 */
  evaluate(group: SampleGroupKey, now: number): ModelSignalVerdict
  status(): ModelSignalStatus
  /** 清空（HMR / 重载）。 */
  reset(): void
}
```

### 3.4 判定算法（严格按此顺序）

对某个 group：

1. 若 `excludeReason` 非空 → 不入能力窗口（计入 `excluded[reason]`），返回 `{kind:'none', reason:'no-anomaly'}`。
2. 把样本入组（有界：保留最近 `maxSamplesPerGroup` 条；组数超 `maxGroups` 淘汰最久未活动组）。
3. **基准**：取"除最近 `evaluationWindow` 条有效样本之外"的历史样本（这就是"不含当前评估窗口的历史基准"）。
   - 若基准样本数 `< minBaselineSamples` → `{kind:'none', reason:'insufficient-baseline'}`
   - 若基准里**有 reasoning 字段的样本数 = 0** → `{kind:'none', reason:'no-reasoning-field'}`
   - 计算**基准 reasoning 中位数**（只对 `reasoningTokens !== undefined` 的样本）。
4. **reasoning 比例规则**：
   - 中位数 `< minReasoningMedian` → 该规则不开启（`{kind:'none', reason:'insufficient-baseline'}` 的变体：返回 `none`，reason `'insufficient-baseline'`；不要发明新 reason）
   - 取评估窗口内**有 reasoning 字段**的样本（缺失的**跳过，不当作 0**）。
   - 若窗口内有效样本数 `< evaluationWindow` → 不判定（`within-band`）
   - 低侧命中：`r === 0` 或 `r < median * lowRatio`（**明确的 0 也算低**）
   - 高侧命中：`r > median * highRatio`
   - 命中数 `>= minHits` → `MODEL_SIGNAL`，trigger 取命中更多的一侧（相等时优先 `REASONING_LOW`）
   - **高低两组不凑数**：低侧命中与高侧命中**分别**计数，绝不合并到 `minHits`
5. **截断规则**：取最近 `truncationWindow` 个**可比**样本（可比 = 无 `excludeReason` 或 excludeReason 为 `short-answer` 之外的全部排除都算不可比；简单说：`excludeReason === undefined` 才算可比）。
   - 统计 `finishReason === 'max-tokens'` 的个数 `t`。
   - `t < truncationHits` → `within-band`
   - 若这些截断样本**全部**有 `explicitMaxTokens`（即请求方显式设了输出上限）→ `CONFIG_DIAGNOSIS`，trigger `TRUNCATION_WITH_EXPLICIT_CAP`
   - 否则 → `MODEL_SIGNAL`，trigger `TRUNCATION`
6. 优先级：**截断规则优先于 reasoning 规则**（因为截断证据更硬，且 reason `max-tokens` 明确）。但若 reasoning 规则已触发，也返回 reasoning（两者都触发时返回 TRUNCATION）。
   实现：先算截断；若截断给出 MODEL_SIGNAL/CONFIG_DIAGNOSIS 直接返回；否则再算 reasoning。
7. 去重：同一 group 在同一个"窗口状态指纹"下只应返回一次 MODEL_SIGNAL。实现：记录 `lastSignalFingerprint`（`groupKey + hits + 窗口最后一个样本 id`），相同指纹再次 `observe` 返回 `none`（reason `no-anomaly`）。这样避免每个新样本都刷信号。

### 3.5 可用性

- 构造函数里 `reasoningSignalAvailable` 恒为 `true`（算法本身可用），**运行时**由 `status()` 依据"已观测样本中存在 reasoning 字段的比例"反映：
  - 若 `groups > 0` 且所有组的有 reasoning 样本数都是 0 → `reasoningSignalAvailable: false`，`reasoningSignalReason: 'NO_REASONING_FIELD'`
  - 否则 `true`
- 主代理会在 status 里展示这个标志。**本机运行时预期为 false**。

## 4. 测试（`tests/modelsignal.test.ts`）

`node:test`，纯内存，**至少 26 条**：

1. 基准不足 20 → `insufficient-baseline`
2. 基准 20 条但全无 reasoning 字段 → `no-reasoning-field`
3. 基准 20 条、median=200（≥128）、窗口 5 条全是 200 → `within-band`
4. 基准 20 条 median=200，窗口 5 条中 3 条为 0 → `MODEL_SIGNAL` `REASONING_LOW`
5. 基准 median=200，窗口 5 条中 3 条为 50（<60=30%）→ `REASONING_LOW`
6. 基准 median=200，窗口 5 条中 3 条为 700（>600=300%）→ `REASONING_HIGH`
7. 基准 median=200，窗口 5 条中 2 低 2 高 → 无信号（**高低不凑数**）
8. 基准 median=200，窗口 5 条中 3 条缺失 reasoning（undefined）→ 无信号（**缺失不算 0**）
9. 基准 median=100（<128）→ 比例规则不开启，即使窗口 5 条全 0 也无信号
10. 基准恰好 19 条 → `insufficient-baseline`
11. 基准恰好 20 条 → 可判定
12. 排除样本不进窗口：5 条低 reasoning 但都 `excludeReason:'cancelled'` → 无信号
13. 短答排除：`excludeReason:'short-answer'` → 不计入基准也不计入窗口
14. 截断规则：最近 10 条中 3 条 `finishReason:'max-tokens'` 且**无** explicitMaxTokens → `MODEL_SIGNAL` `TRUNCATION`
15. 截断规则：3 条都有 `explicitMaxTokens` → `CONFIG_DIAGNOSIS`
16. 截断规则：混合（2 条有 cap、1 条无）→ `MODEL_SIGNAL` `TRUNCATION`
17. 截断规则：只有 2 条 → `within-band`
18. 截断优先于 reasoning：两组规则同时满足 → 返回 TRUNCATION
19. 去重：同一窗口连续 `observe` 同一批样本，第二次不重复发信号
20. 去重失效：窗口变化后（新的第 5 条）可再次发信号（如果仍命中）
21. 分组隔离：group A 触发不影响 group B 的判定
22. 有界：喂 500 个样本到同一组 → `status().samples` ≤ 64
23. 有界：喂 500 个不同 group → `status().groups` ≤ 128
24. `status()` 在无 reasoning 数据时给出 `reasoningSignalAvailable:false` + `NO_REASONING_FIELD`
25. `status()` 在有 reasoning 数据时给出 `reasoningSignalAvailable:true`
26. `evaluate()` 幂等：同 group 连续调用 3 次返回相同判定且不改变 `status().samples`
27. `contextBucketOf`：0→`0-8k`、1000→`0-8k`、9000→`8k-32k`、40000→`32k-128k`、200000→`128k+`、undefined→`unknown`
28. `groupKeyOf` 稳定：同一输入两次相同；thinking 不同则不同

## 5. 验收

```
node --test tests/modelsignal.test.ts     # 你的 28 条全绿
pnpm run build
pnpm run check     # 报错必须证明只来自别人正在改的文件
```

## 6. 汇报

1. 文件清单 + 行数
2. `node --test tests/modelsignal.test.ts` 真实输出
3. `pnpm run check` 状态与归属
4. 与规格取舍/偏差（尤其：reasoning 字段本机恒缺，你如何保证"算法真实现但不伪造信号"）
5. 主代理接线要点（`observe()` 的调用时机、`status()` 要展示哪些字段）