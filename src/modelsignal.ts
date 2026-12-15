/**
 * MQG V0.3 · L0 模型信号（`SPEC-L0-MODELSIGNAL.md`）。
 *
 * V0.3 相对 V1 的四个硬变化：
 *
 * 1. **Reasoning 分组键 = `routeKey + thinking + contextBucket + phase + source +
 *    measurementVersion`**（六维）；截断仍用原四维。一条请求要么贡献 Usage 测量、要么
 *    贡献 Proxy 测量（Phase 3 起），因此两条轨道各自建基线，**互不污染**。
 * 2. **判定结果四分类**：`ANOMALOUS` / `NORMAL` / `INCONCLUSIVE` / `UNAVAILABLE`。
 *    样本不足、窗口不全、基准中位数低于下限、源不可用、配置诊断**都不能算 NORMAL**。
 * 3. **截断三分类**：配置导致（请求方显式 `maxTokens` 且输出真的顶到上限）、异常截断
 *    （没有任何显式上限却 `max-tokens`）、归因不明（有上限但无法证明是它造成的）。
 *    只有"异常截断"计入命中；归因不明不计入。
 * 4. **健康基准有晋升门禁**：`SUSPECT`/`DEGRADED`/`RECOVERING` 期间观察到的样本
 *    （`promotionAllowed=false`）永不晋升为健康基准；明显异常窗口里的命中样本同样
 *    不再晋升。恢复验证通过后由调用方重新允许晋升（解冻）。
 *
 * 回溯跨度（`maxLookbackMs`，默认 **7 天**）是有限值：超过跨度的样本既不进近期窗口
 * 也不进历史基准。近期窗口与历史基准按"过滤后的样本序列"切分，**不共享样本**。
 *
 * 本模块纯内存、有界、不发请求、不碰任何正文。
 */

/* ------------------------------------------------------------------ *
 * §3.1 分组键
 * ------------------------------------------------------------------ */

/** 一个能力窗口的四维分组键（截断规则沿用这四维）。 */
export interface SampleGroupKey {
  /** 路由键：provider + model（由调用方拼），用于隔离不可比路由。 */
  routeKey: string
  /** thinking 模式：'off' | 'low' | 'medium' | 'high' | 'max' | 'default'。 */
  thinking: string
  /** 粗粒度上下文长度桶：'0-8k' | '8k-32k' | '32k-128k' | '128k+' | 'unknown'。 */
  contextBucket: string
  /** 任务阶段：'first-step' | 'mid-turn' | 'tool-followup'。 */
  phase: string
}

/** 测量来源（V0.3 的双轨）。 */
export type ReasoningSource = 'usage' | 'proxy'

/** 测量单位：Usage = token 数；Proxy = 思考文本的 UTF-8 字节数。 */
export type MeasurementUnit = 'tokens' | 'utf8_bytes'

/**
 * Reasoning 六维分组键：四维可比键 + 测量来源 + 测量版本。
 *
 * 为什么必须带 source / measurementVersion：完全相同的请求，Usage 上报的是服务端
 * token，Proxy 上报的是本地字节数，两者量纲不同；不同 measurementVersion 的算法也
 * 不可混入同一条基线。
 */
export interface ReasoningGroupKey extends SampleGroupKey {
  source: ReasoningSource
  measurementVersion: number
}

/** 分组键分隔符：用 NUL 保证任何一段的内容都不会与分隔符混淆。 */
const GROUP_KEY_SEPARATOR = '\0'

/** 上下文桶边界（按 8k/32k/128k = 8192/32768/131072）。 */
const CONTEXT_8K = 8 * 1024
const CONTEXT_32K = 32 * 1024
const CONTEXT_128K = 128 * 1024

/** 稳定 join 出四维组标识（截断规则用）。 */
export function groupKeyOf(input: SampleGroupKey): string {
  return [input.routeKey, input.thinking, input.contextBucket, input.phase].join(GROUP_KEY_SEPARATOR)
}

/** 稳定 join 出六维 Reasoning 组标识（供状态/审计/测试使用）。 */
export function reasoningGroupKeyOf(input: ReasoningGroupKey): string {
  return [
    ...groupKeyOf(input).split(GROUP_KEY_SEPARATOR),
    input.source,
    String(input.measurementVersion),
  ].join(GROUP_KEY_SEPARATOR)
}

/** 从一个六维键里取回四维键（存储层按四维建环，评估时再按来源/版本过滤）。 */
export function baseGroupKeyOf(reasoningKey: string): string | undefined {
  const parts = reasoningKey.split(GROUP_KEY_SEPARATOR)
  // 四维键 + source + measurementVersion = 6 段。
  if (parts.length < 6) return undefined
  return parts.slice(0, 4).join(GROUP_KEY_SEPARATOR)
}

/**
 * 粗粒度上下文长度桶。
 *
 * `undefined`（以及非有限/负数）→ `'unknown'`：**缺失不归入任何已知桶**，也绝不当 0
 * 落进 `'0-8k'`，否则短上下文与未知上下文会被并成同一个能力窗口。
 */
export function contextBucketOf(inputTokens: number | undefined): string {
  if (inputTokens === undefined || !Number.isFinite(inputTokens) || inputTokens < 0) return 'unknown'
  if (inputTokens < CONTEXT_8K) return '0-8k'
  if (inputTokens < CONTEXT_32K) return '8k-32k'
  if (inputTokens < CONTEXT_128K) return '32k-128k'
  return '128k+'
}

/* ------------------------------------------------------------------ *
 * §3.2 测量与样本
 * ------------------------------------------------------------------ */

/** 全局默认的测量算法版本（两轨各自独立演进时都能显式覆盖）。 */
export const DEFAULT_MEASUREMENT_VERSION = 1

/** 一条请求的 Reasoning 测量（Usage 或 Proxy，二选一）。 */
export interface ReasoningMeasurement {
  source: ReasoningSource
  unit: MeasurementUnit
  /** 有限、非负：token 数或 UTF-8 字节数。 */
  value: number
  measurementVersion: number
}

/**
 * 一个 attempt 的模型信号样本。
 *
 * - `reasoningTokens` 是 V1 的兼容字段：给了它就等价于 `source:'usage'` 的测量；
 *   运行时**只在真的存在该字段时**才带它（缺失 ≠ 0）。
 * - `measurement` 是 V0.3 的显式测量载体：Phase 3 的 Proxy 采集会填它。
 * - `baselineEligible: false` 表示"这条样本不许晋升为健康基准"（调用方在冻结期显式
 *   标注，或检测器判定它属于明显异常窗口）。
 */
export interface ModelSignalSample {
  /** 唯一键（主代理用 `${session}:${seq}`），用于去重（重放同一 id 不再入组）。 */
  id: string
  /** 事件时间戳（ms），用于回溯跨度过滤与 LRU 淘汰。 */
  at: number
  /** 四维可比分组键。 */
  group: SampleGroupKey
  /** Usage 来源的 reasoning token 数；缺失时不赋值（**绝不填 0**）。 */
  reasoningTokens?: number
  /** 显式测量（优先于 `reasoningTokens`）。 */
  measurement?: ReasoningMeasurement
  /** `measurement` 缺省时给 `reasoningTokens` 补的来源版本（默认 1）。 */
  measurementVersion?: number
  /** 本轮输出 token（可用作截断归因的"是否顶到显式上限"证据）。 */
  outputTokens?: number
  /** 本次请求是否显式设置了输出上限（来自 `request/header.config.maxTokens`）。 */
  explicitMaxTokens?: number
  /** 'stop' | 'tool-calls' | 'max-tokens' | 'aborted' | 'error' | ... */
  finishReason?: string
  /** 调用方标注的基准晋升资格（默认 true；冻结期传 false）。 */
  baselineEligible?: boolean
  /**
   * 排除原因（由调用方判定后传入）；非空则该样本不进能力窗口。
   *
   * 排除面：普通短答、取消、限流、网络或凭据故障、已知预算截断、计数错误、
   * 路由不可比（以及失败的 attempt）。
   */
  excludeReason?:
    | 'short-answer'
    | 'cancelled'
    | 'rate-limited'
    | 'network'
    | 'credential'
    | 'budget-truncated'
    | 'usage-mismatch'
    | 'route-incomparable'
    | 'failed-attempt'
}

/** `observe()` 的可选调用参数（V0.3：基准晋升门禁）。 */
export interface ObservationOptions {
  /**
   * 是否允许这条样本将来晋升为健康基准。
   *
   * 调用方在 `SUSPECT`/`DEGRADED`/`RECOVERING` 时传 `false`：样本仍进入近期观察
   * 窗口（"所有状态持续更新近期窗口"），但永不进入基准，直到恢复验证通过后解冻。
   */
  promotionAllowed?: boolean
}

/** 判定证据里最多携带多少个命中样本 id（供审计追踪，不含任何正文）。 */
const MAX_HIT_IDS = 5

/** 数值读取：有限、非负才返回。 */
function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value
}

/** 正整数读取。 */
function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return undefined
  return Math.trunc(value)
}

/** 从样本里取出有效测量；非法/缺失一律 `undefined`（**不回落成 0**）。 */
export function measurementOf(sample: ModelSignalSample): ReasoningMeasurement | undefined {
  const explicit = sample.measurement
  if (explicit !== undefined) {
    if (explicit.source !== 'usage' && explicit.source !== 'proxy') return undefined
    const unit = explicit.source === 'usage' ? 'tokens' : 'utf8_bytes'
    if (explicit.unit !== unit) return undefined
    const value = finiteNonNegative(explicit.value)
    const version = positiveInt(explicit.measurementVersion)
    if (value === undefined || version === undefined) return undefined
    return { source: explicit.source, unit, value, measurementVersion: version }
  }
  const value = finiteNonNegative(sample.reasoningTokens)
  if (value === undefined) return undefined
  const version = positiveInt(sample.measurementVersion) ?? DEFAULT_MEASUREMENT_VERSION
  return { source: 'usage', unit: 'tokens', value, measurementVersion: version }
}

/** 中位数；空数组返回 null。 */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** 六维组比较：来源 + 版本都必须一致。 */
function sameMeasurement(a: ReasoningMeasurement, b: ReasoningMeasurement): boolean {
  return a.source === b.source && a.measurementVersion === b.measurementVersion
}

/* ------------------------------------------------------------------ *
 * §3.3 判定结果（四分类 + 截断三分类）
 * ------------------------------------------------------------------ */

/** 四类判定。`ANOMALOUS` 才允许升级为 MODEL_SIGNAL。 */
export type SignalClass = 'ANOMALOUS' | 'NORMAL' | 'INCONCLUSIVE' | 'UNAVAILABLE'

/** 截断归因（三分类）。 */
export type TruncationAttribution = 'config' | 'anomalous' | 'unattributed' | 'mixed'

/** 单条规则的判定结果（规则名 + 四分类 + 稳定机器可读原因）。 */
export interface RuleAssessment {
  rule: 'REASONING' | 'TRUNCATION'
  class: SignalClass
  /** 稳定机器可读原因：`insufficient-baseline` / `window-incomplete` / `normal` … */
  reason: string
  /** 基准样本数（Reasoning = 同源同版本且可晋升的有效样本数）。 */
  baselineSamples?: number
  /** 基准中位数（Reasoning 规则；无有效样本时为 null）。 */
  baselineMedian?: number | null
  /** 本规则实际评估的窗口大小。 */
  windowSize?: number
  /** 命中数（Reasoning = 同方向异常数；截断 = 异常截断数）。 */
  hits?: number
  /** 命中样本 id（最多 5 个，供审计追踪，不含任何正文）。 */
  hitIds?: string[]
  /** Reasoning 规则的阈值。 */
  threshold?: { low?: number; high?: number }
  /** 该组测量来源不可用（无任何有效测量）时的原因。 */
  unavailableReason?: string
}

/** Reasoning 规则判定（带来源与版本）。 */
export interface ReasoningAssessment extends RuleAssessment {
  rule: 'REASONING'
  source: ReasoningSource
  unit: MeasurementUnit
  measurementVersion: number
}

/** 截断规则判定（带三分类计数）。 */
export interface TruncationAssessment extends RuleAssessment {
  rule: 'TRUNCATION'
  /** 窗口内 `finishReason === 'max-tokens'` 的条数。 */
  truncationCount: number
  /** 截断样本里显式设置了输出上限的条数。 */
  explicitCapCount: number
  /** 配置导致（显式上限且输出顶到上限）的条数。 */
  configCausedCount: number
  /** 异常截断（无显式上限）的条数。 */
  anomalousCount: number
  /** 归因不明（有上限但无法证明它导致）的条数。 */
  unattributedCount: number
  /** 主导归因；无截断时省略。 */
  attribution?: TruncationAttribution
}

/** 一个四维组经评估后的完整结果（供 status / 恢复判定 / 测试使用）。 */
export interface GroupAssessment {
  groupKey: string
  truncation: TruncationAssessment
  /** 该组出现过的全部 Reasoning 轨道（按 source+版本）。 */
  reasoning: ReasoningAssessment[]
}

/** 恢复判定：某条 L0 信号是否已被"新鲜且可比"的 NORMAL 证据清除。 */
export interface L0Clearance {
  cleared: boolean
  reason: string
  rule: 'REASONING' | 'TRUNCATION'
  /** 判定时的四分类；无评估时省略。 */
  class?: SignalClass
}

/** 判定结果（供信号发射路径使用，保持 V1 的 `kind` 形状）。 */
export type ModelSignalVerdict =
  | {
      kind: 'none'
      reason: 'insufficient-baseline' | 'no-reasoning-field' | 'within-band' | 'no-anomaly'
    }
  | {
      kind: 'MODEL_SIGNAL'
      trigger: 'REASONING_LOW' | 'REASONING_HIGH' | 'TRUNCATION'
      evidence: SignalEvidence
    }
  | {
      kind: 'CONFIG_DIAGNOSIS'
      trigger: 'TRUNCATION_WITH_EXPLICIT_CAP'
      evidence: SignalEvidence
    }

/** 信号证据（只含计数、阈值与 id，绝不含正文、prompt 或工具参数）。 */
export interface SignalEvidence {
  /** 组标识（Reasoning 信号 = 六维键；截断信号 = 四维键）。 */
  groupKey: string
  /** 基准样本数（Reasoning = 同源同版本有效样本数）。 */
  baselineSamples: number
  baselineMedian: number | null
  windowSize: number
  hits: number
  hitIds: string[]
  threshold?: { low?: number; high?: number }
  truncationCount?: number
  explicitCapCount?: number
  /** 截断三分类计数（V0.3）。 */
  configCausedCount?: number
  anomalousCount?: number
  unattributedCount?: number
  /** 测量来源与版本（Reasoning 信号）。 */
  source?: ReasoningSource
  measurementVersion?: number
}

/* ------------------------------------------------------------------ *
 * §3.4 配置与启动期校验
 * ------------------------------------------------------------------ */

/** 单条 Reasoning 规则的配置（Usage 与 Proxy 各一套）。 */
export interface ReasoningRuleConfig {
  /** 同组最少有效历史样本数（默认 20）。 */
  minBaselineSamples: number
  /** 基准中位数下限（Usage 128 tokens / Proxy 512 utf8_bytes）。 */
  minReferenceValue: number
  /** 近期窗口大小（Usage 5 / Proxy 7）。 */
  evaluationWindow: number
  /** 触发所需同方向命中数（Usage 3 / Proxy 5）。 */
  minHits: number
  /** 低侧阈值比例（默认 0.3）。 */
  lowRatio: number
  /** 高侧阈值比例（默认 3.0）。 */
  highRatio: number
}

/** 截断规则配置。 */
export interface TruncationRuleConfig {
  /** 观察窗口（默认 10）。 */
  window: number
  /** 异常截断命中阈值（默认 3）。 */
  hits: number
}

/** V0.3 检测器配置。 */
export interface ModelSignalConfig {
  usage: ReasoningRuleConfig
  proxy: ReasoningRuleConfig
  truncation: TruncationRuleConfig
  /** 每组保留样本上限（默认 64）。 */
  maxSamplesPerGroup: number
  /** 全局分组上限（默认 128）。 */
  maxGroups: number
  /** 最大回溯跨度（默认 7 天）：超过跨度的样本既不进窗口也不进基准。 */
  maxLookbackMs: number
}

/** 分层的配置覆盖（构造器用）。 */
export interface ModelSignalConfigOverrides {
  usage?: Partial<ReasoningRuleConfig>
  proxy?: Partial<ReasoningRuleConfig>
  truncation?: Partial<TruncationRuleConfig>
  maxSamplesPerGroup?: number
  maxGroups?: number
  maxLookbackMs?: number
}

/** 默认回溯跨度：7 天（有限值；在 SPEC 与阶段报告中写明）。 */
export const DEFAULT_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

/** 规格默认值（V0.3 阈值表）。 */
export const DEFAULT_MODEL_SIGNAL_CONFIG: ModelSignalConfig = {
  usage: {
    minBaselineSamples: 20,
    minReferenceValue: 128,
    evaluationWindow: 5,
    minHits: 3,
    lowRatio: 0.3,
    highRatio: 3,
  },
  proxy: {
    minBaselineSamples: 20,
    minReferenceValue: 512,
    evaluationWindow: 7,
    minHits: 5,
    lowRatio: 0.3,
    highRatio: 3,
  },
  truncation: { window: 10, hits: 3 },
  maxSamplesPerGroup: 64,
  maxGroups: 128,
  maxLookbackMs: DEFAULT_MAX_LOOKBACK_MS,
}

/** 配置非法时抛出的错误（带 `code` 与逐条 issue，便于启动期明确拒绝）。 */
export class ModelSignalConfigError extends Error {
  readonly code = 'MQG_INVALID_MODELSIGNAL_CONFIG'
  readonly issues: readonly string[]
  constructor(issues: readonly string[]) {
    super(`${'MQG_INVALID_MODELSIGNAL_CONFIG'}: ${issues.join('; ')}`)
    this.issues = [...issues]
  }
}

/** 数值覆盖：非有限 → 回退；整数项截断。 */
function overrideInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.trunc(value)
}

/** 比例覆盖：非有限 → 回退（合法性留给校验器判断）。 */
function overrideRatio(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return value
}

/** 合并默认配置与覆盖（只做类型清洗，不做合法性修复——非法配置必须被拒绝）。 */
export function resolveModelSignalConfig(overrides?: ModelSignalConfigOverrides): ModelSignalConfig {
  const base = DEFAULT_MODEL_SIGNAL_CONFIG
  const usage = overrides?.usage
  const proxy = overrides?.proxy
  const truncation = overrides?.truncation
  return {
    usage: {
      minBaselineSamples: overrideInt(usage?.minBaselineSamples, base.usage.minBaselineSamples),
      minReferenceValue: overrideInt(usage?.minReferenceValue, base.usage.minReferenceValue),
      evaluationWindow: overrideInt(usage?.evaluationWindow, base.usage.evaluationWindow),
      minHits: overrideInt(usage?.minHits, base.usage.minHits),
      lowRatio: overrideRatio(usage?.lowRatio, base.usage.lowRatio),
      highRatio: overrideRatio(usage?.highRatio, base.usage.highRatio),
    },
    proxy: {
      minBaselineSamples: overrideInt(proxy?.minBaselineSamples, base.proxy.minBaselineSamples),
      minReferenceValue: overrideInt(proxy?.minReferenceValue, base.proxy.minReferenceValue),
      evaluationWindow: overrideInt(proxy?.evaluationWindow, base.proxy.evaluationWindow),
      minHits: overrideInt(proxy?.minHits, base.proxy.minHits),
      lowRatio: overrideRatio(proxy?.lowRatio, base.proxy.lowRatio),
      highRatio: overrideRatio(proxy?.highRatio, base.proxy.highRatio),
    },
    truncation: {
      window: overrideInt(truncation?.window, base.truncation.window),
      hits: overrideInt(truncation?.hits, base.truncation.hits),
    },
    maxSamplesPerGroup: overrideInt(overrides?.maxSamplesPerGroup, base.maxSamplesPerGroup),
    maxGroups: overrideInt(overrides?.maxGroups, base.maxGroups),
    maxLookbackMs: overrideInt(overrides?.maxLookbackMs, base.maxLookbackMs),
  }
}

/** 校验一条 Reasoning 规则；返回 issue 列表（空 = 合法）。 */
function validateReasoningRule(name: string, rule: ReasoningRuleConfig, cap: number): string[] {
  const issues: string[] = []
  if (!Number.isSafeInteger(rule.minBaselineSamples) || rule.minBaselineSamples < 1) {
    issues.push(`${name}.minBaselineSamples.not-positive-integer`)
  }
  if (!Number.isSafeInteger(rule.evaluationWindow) || rule.evaluationWindow < 1) {
    issues.push(`${name}.evaluationWindow.not-positive-integer`)
  }
  if (!Number.isSafeInteger(rule.minHits) || rule.minHits < 1) {
    issues.push(`${name}.minHits.not-positive-integer`)
  }
  if (rule.minHits > rule.evaluationWindow) {
    issues.push(`${name}.minHits>evaluationWindow`)
  }
  if (cap < rule.minBaselineSamples + rule.evaluationWindow) {
    issues.push(`maxSamplesPerGroup<${name}.minBaselineSamples+evaluationWindow`)
  }
  if (!Number.isFinite(rule.minReferenceValue) || rule.minReferenceValue <= 0) {
    issues.push(`${name}.minReferenceValue.not-positive`)
  }
  if (!Number.isFinite(rule.lowRatio) || rule.lowRatio <= 0 || rule.lowRatio >= 1) {
    issues.push(`${name}.lowRatio.out-of-range`)
  }
  if (!Number.isFinite(rule.highRatio) || rule.highRatio <= 1) {
    issues.push(`${name}.highRatio.out-of-range`)
  }
  return issues
}

/**
 * 启动期配置校验（规格硬要求）：Usage 与 Proxy **分别**校验。
 *
 * 返回空数组表示合法；否则调用方必须拒绝启用检测器（构造器会抛
 * `ModelSignalConfigError`）。
 */
export function validateModelSignalConfig(config: ModelSignalConfig): string[] {
  const issues: string[] = []
  if (!Number.isSafeInteger(config.maxGroups) || config.maxGroups < 1) {
    issues.push('maxGroups.not-positive-integer')
  }
  if (!Number.isSafeInteger(config.maxSamplesPerGroup) || config.maxSamplesPerGroup < 1) {
    issues.push('maxSamplesPerGroup.not-positive-integer')
  }
  if (!Number.isFinite(config.maxLookbackMs) || config.maxLookbackMs <= 0) {
    issues.push('maxLookbackMs.not-finite-positive')
  }
  issues.push(...validateReasoningRule('usage', config.usage, config.maxSamplesPerGroup))
  issues.push(...validateReasoningRule('proxy', config.proxy, config.maxSamplesPerGroup))
  if (!Number.isSafeInteger(config.truncation.window) || config.truncation.window < 1) {
    issues.push('truncation.window.not-positive-integer')
  }
  if (!Number.isSafeInteger(config.truncation.hits) || config.truncation.hits < 1) {
    issues.push('truncation.hits.not-positive-integer')
  }
  if (config.truncation.hits > config.truncation.window) {
    issues.push('truncation.hits>truncation.window')
  }
  return issues
}

/* ------------------------------------------------------------------ *
 * §3.5 内部状态
 * ------------------------------------------------------------------ */

/** 存储的一条样本（含测量与晋升资格）。 */
interface StoredSample {
  sample: ModelSignalSample
  measurement?: ReasoningMeasurement
  /** 是否允许将来晋升为健康基准（冻结期 / 明显异常窗口 → false）。 */
  eligible: boolean
}

/** 一个四维组的内部状态。 */
interface GroupState {
  readonly groupKey: string
  group: SampleGroupKey
  /** 有界样本环（只保留最近 `maxSamplesPerGroup` 条），按到达顺序。 */
  samples: StoredSample[]
  lastActivity: number
  /** 上一次已发出的信号指纹（同窗口状态不重复发信号）。 */
  lastSignalFingerprint?: string
}

/** 判定辅助：一次评估的上下文。 */
interface AssessmentContext {
  /** 组内全量样本（已按到达顺序）。 */
  samples: StoredSample[]
  now: number
  config: ModelSignalConfig
}

/** 过滤：回溯跨度内、非排除样本（排除样本根本不会入组）。 */
function withinLookback(sample: ModelSignalSample, now: number, maxLookbackMs: number): boolean {
  if (!Number.isFinite(sample.at)) return false
  return now - sample.at <= maxLookbackMs
}

/** 切分：返回 [基准样本, 近期窗口样本]（不共享样本；窗口为最后 windowSize 条）。 */
function splitWindow(
  samples: readonly StoredSample[],
  windowSize: number,
  now: number,
  maxLookbackMs: number,
): { baseline: StoredSample[]; window: StoredSample[] } {
  const recent: StoredSample[] = []
  for (const stored of samples) {
    if (withinLookback(stored.sample, now, maxLookbackMs)) recent.push(stored)
  }
  const start = Math.max(0, recent.length - windowSize)
  return { baseline: recent.slice(0, start), window: recent.slice(start) }
}

/** 评估截断规则（三分类）。 */
function assessTruncation(context: AssessmentContext): TruncationAssessment {
  const { samples, now, config } = context
  const { baseline: _baseline, window } = splitWindow(samples, config.truncation.window, now, config.maxLookbackMs)
  void _baseline
  if (window.length === 0) {
    return {
      rule: 'TRUNCATION',
      class: 'UNAVAILABLE',
      reason: 'no-comparable-samples',
      windowSize: 0,
      truncationCount: 0,
      explicitCapCount: 0,
      configCausedCount: 0,
      anomalousCount: 0,
      unattributedCount: 0,
    }
  }

  let truncationCount = 0
  let explicitCapCount = 0
  let configCausedCount = 0
  let anomalousCount = 0
  let unattributedCount = 0
  const anomalousIds: string[] = []

  for (const stored of window) {
    const sample = stored.sample
    if (sample.finishReason !== 'max-tokens') continue
    truncationCount += 1
    const explicitCap = finiteNonNegative(sample.explicitMaxTokens)
    const output = finiteNonNegative(sample.outputTokens)
    if (explicitCap !== undefined) explicitCapCount += 1
    if (explicitCap === undefined) {
      // 没有任何显式输出上限却顶到 max-tokens：异常截断。
      anomalousCount += 1
      anomalousIds.push(sample.id)
    } else if (output !== undefined && output >= explicitCap) {
      // 输出真的顶到了请求方设置的上限：证据指向配置。
      configCausedCount += 1
    } else {
      // 有上限但输出没顶到（或输出未知）：无法证明上限是原因。
      unattributedCount += 1
    }
  }

  const base = {
    rule: 'TRUNCATION' as const,
    windowSize: window.length,
    truncationCount,
    explicitCapCount,
    configCausedCount,
    anomalousCount,
    unattributedCount,
  }

  // 窗口未填满时既不能报 ANOMALOUS，也不能报配置诊断或 NORMAL。
  if (window.length < config.truncation.window) {
    return { ...base, class: 'INCONCLUSIVE', reason: 'window-incomplete' }
  }

  if (anomalousCount >= config.truncation.hits) {
    return {
      ...base,
      class: 'ANOMALOUS',
      reason: 'anomalous-truncation',
      hits: anomalousCount,
      hitIds: anomalousIds.slice(0, MAX_HIT_IDS),
      attribution: 'anomalous',
    }
  }

  if (truncationCount > 0) {
    if (configCausedCount >= config.truncation.hits && anomalousCount === 0 && unattributedCount === 0) {
      return { ...base, class: 'INCONCLUSIVE', reason: 'configured-cap', attribution: 'config' }
    }
    const attribution: TruncationAttribution =
      configCausedCount > 0 && anomalousCount > 0
        ? 'mixed'
        : unattributedCount > 0 && (configCausedCount > 0 || anomalousCount > 0)
          ? 'mixed'
          : unattributedCount > 0
            ? 'unattributed'
            : anomalousCount > 0
              ? 'anomalous'
              : 'config'
    return { ...base, class: 'INCONCLUSIVE', reason: 'insufficient-anomalies', attribution }
  }

  return { ...base, class: 'NORMAL', reason: 'normal' }
}

/** 评估一条 Reasoning 轨道（同源同版本，可晋升基准）。 */
function assessReasoning(
  context: AssessmentContext,
  source: ReasoningSource,
  measurementVersion: number,
): ReasoningAssessment {
  const { samples, now, config } = context
  const rule = source === 'usage' ? config.usage : config.proxy
  const unit: MeasurementUnit = source === 'usage' ? 'tokens' : 'utf8_bytes'
  const { baseline, window } = splitWindow(samples, rule.evaluationWindow, now, config.maxLookbackMs)

  const valueOf = (stored: StoredSample): number | undefined => {
    const measurement = stored.measurement
    if (measurement === undefined) return undefined
    if (measurement.source !== source || measurement.measurementVersion !== measurementVersion) return undefined
    return measurement.value
  }

  const validBaseline: number[] = []
  for (const stored of baseline) {
    const value = valueOf(stored)
    if (value === undefined) continue
    // 冻结期 / 明显异常窗口的样本不晋升为健康基准。
    if (!stored.eligible) continue
    validBaseline.push(value)
  }
  const validWindow = window.filter((stored) => valueOf(stored) !== undefined)
  /** 该轨道历史上出现过的有效测量总数（含已超回溯跨度的），用于区分"从没上报"与"已过期"。 */
  const observedCount = samples.reduce((count, stored) => (valueOf(stored) === undefined ? count : count + 1), 0)

  const base = {
    rule: 'REASONING' as const,
    source,
    unit,
    measurementVersion,
    baselineSamples: validBaseline.length,
    windowSize: validWindow.length,
  }

  if (validWindow.length === 0 && validBaseline.length === 0) {
    const expired = observedCount > 0
    return {
      ...base,
      class: 'UNAVAILABLE',
      reason: expired ? 'expired-samples' : 'no-measurement',
      unavailableReason: expired ? 'NO_FRESH_SAMPLES' : 'NO_MEASUREMENT',
      baselineMedian: null,
    }
  }

  if (validBaseline.length < rule.minBaselineSamples) {
    return {
      ...base,
      class: 'INCONCLUSIVE',
      reason: 'insufficient-baseline',
      baselineMedian: medianOf(validBaseline),
    }
  }

  const median = medianOf(validBaseline)
  if (median === null || median < rule.minReferenceValue) {
    // 基准本身太小：比例规则不开启，但这不是"正常"。
    return { ...base, class: 'INCONCLUSIVE', reason: 'baseline-below-floor', baselineMedian: median }
  }

  if (validWindow.length < rule.evaluationWindow) {
    return { ...base, class: 'INCONCLUSIVE', reason: 'window-incomplete', baselineMedian: median }
  }

  const lowThreshold = median * rule.lowRatio
  const highThreshold = median * rule.highRatio
  let lowHits = 0
  let highHits = 0
  const lowIds: string[] = []
  const highIds: string[] = []
  for (const stored of validWindow) {
    const value = valueOf(stored)!
    if (value === 0 || value < lowThreshold) {
      lowHits += 1
      lowIds.push(stored.sample.id)
    } else if (value > highThreshold) {
      highHits += 1
      highIds.push(stored.sample.id)
    }
  }

  if (lowHits >= rule.minHits || highHits >= rule.minHits) {
    const useLow = lowHits >= highHits
    const ids = useLow ? lowIds : highIds
    return {
      ...base,
      class: 'ANOMALOUS',
      reason: useLow ? 'anomalous-low' : 'anomalous-high',
      baselineMedian: median,
      hits: ids.length,
      hitIds: ids.slice(0, MAX_HIT_IDS),
      threshold: { low: lowThreshold, high: highThreshold },
    }
  }

  return {
    ...base,
    class: 'NORMAL',
    reason: 'normal',
    baselineMedian: median,
    threshold: { low: lowThreshold, high: highThreshold },
  }
}

/** 信号指纹：同一组在同一个窗口状态下只发一次信号。 */
function fingerprintOf(groupKey: string, trigger: string, hits: number, samples: readonly StoredSample[]): string {
  const lastId = samples.length > 0 ? samples[samples.length - 1]!.sample.id : ''
  return [groupKey, trigger, String(hits), lastId].join(GROUP_KEY_SEPARATOR)
}

/** 有界 LRU 访问：取（或建）组并把组刷到队尾；超限淘汰最久未活动组。 */
function touchGroup(
  groups: Map<string, GroupState>,
  group: SampleGroupKey,
  at: number,
  maxGroups: number,
): GroupState {
  const groupKey = groupKeyOf(group)
  const existing = groups.get(groupKey)
  if (existing !== undefined) {
    groups.delete(groupKey)
    existing.group = group
    if (Number.isFinite(at)) existing.lastActivity = at
    groups.set(groupKey, existing)
    return existing
  }
  const created: GroupState = {
    groupKey,
    group,
    samples: [],
    lastActivity: Number.isFinite(at) ? at : 0,
  }
  groups.set(groupKey, created)
  while (groups.size > maxGroups) {
    const oldest = groups.keys().next()
    if (oldest.done === true) break
    groups.delete(oldest.value)
  }
  return created
}

/* ------------------------------------------------------------------ *
 * §3.6 检测器
 * ------------------------------------------------------------------ */

/** 检测器状态（供 `mqg status` 展示；只读、无副作用）。 */
export interface ModelSignalStatus {
  /** Usage 轨道是否可用（已观测样本里存在 usage 测量）。 */
  reasoningSignalAvailable: boolean
  /** Usage 轨道不可用原因。 */
  reasoningSignalReason?: 'NO_REASONING_FIELD'
  /** 截断规则可用性（`finishReason === 'max-tokens'` 在本机事件里可得 → true）。 */
  truncationSignalAvailable: boolean
  /** 当前保留的四维组数（≤ maxGroups）。 */
  groups: number
  /** 当前保留的样本总数（整体 ≤ maxGroups × maxSamplesPerGroup）。 */
  samples: number
  /** 已建立基准的六维 Reasoning 组数（同源同版本有效基线 ≥ minBaselineSamples）。 */
  readyGroups: number
  /** 因排除规则丢弃的样本计数（按 excludeReason 分类）。 */
  excluded: Record<string, number>
  /** Usage 轨道状态。 */
  usage: ReasoningTrackStatus
  /** Proxy 轨道状态（Phase 3 起才会有数据）。 */
  proxy: ReasoningTrackStatus
  /** 截断窗口当前样本数与配置窗口。 */
  truncation: { windowSize: number; configuredWindow: number }
}

/** 单条轨道的状态。 */
export interface ReasoningTrackStatus {
  source: ReasoningSource
  unit: MeasurementUnit
  /** 历史上观测到的有效测量数（含已超回溯跨度的）。 */
  observed: number
  /** 当前回溯跨度内、可参与判定的有效测量数。 */
  measured: number
  /** 出现过的六维组数。 */
  groups: number
  /** 已建立基准的组数。 */
  readyGroups: number
  /** 可用性：回溯跨度内有有效测量 → available。 */
  available: boolean
  /** 不可用原因。 */
  reason?: 'NO_MEASUREMENT' | 'NO_FRESH_SAMPLES'
}

/** 检测器内部评估（无副作用，供 assess/verdict/status 共用）。 */
interface InternalAssessment {
  groupKey: string
  truncation: TruncationAssessment
  reasoning: ReasoningAssessment[]
}

/**
 * L0 模型信号检测器（V0.3）。
 *
 * 有界性：每个四维组只留最近 `maxSamplesPerGroup` 条（默认 64），全局最多
 * `maxGroups` 个组（默认 128），超限按最久未活动淘汰。进程内纯内存，不写盘、不发请求。
 *
 * 幂等性：同一 `id` 重放不会重复入组；同一窗口状态不会重复产生信号。
 *
 * 基准晋升门禁：`observe(sample, { promotionAllowed })` 为 false 的样本仍进近期窗口，
 * 但永不进入健康基准；明显异常窗口里的命中样本也会被永久取消晋升资格。
 */
export class ModelSignalDetector {
  private readonly config: ModelSignalConfig
  /** 四维组表；Map 的插入顺序即 LRU 顺序。 */
  private readonly groups = new Map<string, GroupState>()
  /** 排除计数（按原因）。 */
  private readonly excludedCounts: Record<string, number> = {}

  constructor(config?: ModelSignalConfigOverrides) {
    const resolved = resolveModelSignalConfig(config)
    const issues = validateModelSignalConfig(resolved)
    if (issues.length > 0) throw new ModelSignalConfigError(issues)
    this.config = resolved
  }

  /** 当前生效配置（只读快照）。 */
  get settings(): Readonly<ModelSignalConfig> {
    return this.config
  }

  /**
   * 吸收一个样本，返回**该样本引起的**判定（可能为 `none`）。
   *
   * 顺序：排除 → 入组（有界）→ 评估（截断三分类 → Reasoning 四分类）→
   * 指纹去重 → 异常窗口样本取消晋升资格。
   */
  observe(sample: ModelSignalSample, options?: ObservationOptions): ModelSignalVerdict {
    if (typeof sample.id !== 'string' || sample.id.length === 0) return { kind: 'none', reason: 'no-anomaly' }
    if (typeof sample.at !== 'number' || !Number.isFinite(sample.at)) return { kind: 'none', reason: 'no-anomaly' }
    if (sample.group === undefined || typeof sample.group.routeKey !== 'string') {
      return { kind: 'none', reason: 'no-anomaly' }
    }

    // 步骤 1：排除规则。被排除的样本从没进过能力窗口（不是删除，是从未吸收）。
    if (sample.excludeReason !== undefined) {
      const reason = sample.excludeReason
      this.excludedCounts[reason] = (this.excludedCounts[reason] ?? 0) + 1
      return { kind: 'none', reason: 'no-anomaly' }
    }

    // 步骤 2：入组（有界）。同一 id 重放不再入组——否则重放会伪造出新的窗口状态。
    const state = touchGroup(this.groups, sample.group, sample.at, this.config.maxGroups)
    if (state.samples.some((existing) => existing.sample.id === sample.id)) {
      return { kind: 'none', reason: 'no-anomaly' }
    }
    const measurement = measurementOf(sample)
    const eligible = (options?.promotionAllowed ?? true) && sample.baselineEligible !== false
    state.samples.push({ sample, ...(measurement === undefined ? {} : { measurement }), eligible })
    const overflow = state.samples.length - this.config.maxSamplesPerGroup
    if (overflow > 0) state.samples.splice(0, overflow)

    // 步骤 3：评估。
    const assessment = this.#assessState(state, sample.at)
    const verdict = this.#verdictOf(assessment)

    // 步骤 4：指纹去重（同一窗口状态只发一次）。
    if (verdict.kind !== 'none') {
      const fingerprint = fingerprintOf(assessment.groupKey, verdict.trigger, verdict.evidence.hits, state.samples)
      if (state.lastSignalFingerprint === fingerprint) return { kind: 'none', reason: 'no-anomaly' }
      state.lastSignalFingerprint = fingerprint
    }

    // 步骤 5：明显异常的样本不得晋升为健康基准。
    // hitIds 只是审计里最多 5 条的展示样例；这里必须按同一窗口/阈值重算全部命中，
    // 否则第 6 条起的异常样本会在滑出窗口后污染健康基线。
    if (assessment.truncation.class === 'ANOMALOUS') {
      const { window } = splitWindow(state.samples, this.config.truncation.window, sample.at, this.config.maxLookbackMs)
      for (const stored of window) {
        if (stored.sample.finishReason === 'max-tokens' && finiteNonNegative(stored.sample.explicitMaxTokens) === undefined) {
          stored.eligible = false
        }
      }
    }
    for (const reasoning of assessment.reasoning) {
      if (reasoning.class !== 'ANOMALOUS') continue
      const rule = reasoning.source === 'usage' ? this.config.usage : this.config.proxy
      const { window } = splitWindow(state.samples, rule.evaluationWindow, sample.at, this.config.maxLookbackMs)
      const lowThreshold = reasoning.threshold?.low
      const highThreshold = reasoning.threshold?.high
      for (const stored of window) {
        const measurement = stored.measurement
        if (measurement === undefined) continue
        if (measurement.source !== reasoning.source || measurement.measurementVersion !== reasoning.measurementVersion) continue
        if (reasoning.reason === 'anomalous-low') {
          if (measurement.value === 0 || (lowThreshold !== undefined && measurement.value < lowThreshold)) stored.eligible = false
        } else if (highThreshold !== undefined && measurement.value > highThreshold) {
          stored.eligible = false
        }
      }
    }

    return verdict
  }

  /**
   * 只查询当前判定，不吸收样本（幂等、无副作用：不建组、不改指纹、不改 status）。
   *
   * 兼容 V1 的调用形状：评估 Usage 轨道的默认版本（`DEFAULT_MEASUREMENT_VERSION`）。
   * 需要看 Proxy 轨道或四分类结果时用 `assess()`。
   */
  evaluate(group: SampleGroupKey, now: number): ModelSignalVerdict {
    const groupKey = groupKeyOf(group)
    const state = this.groups.get(groupKey)
    if (state === undefined) return { kind: 'none', reason: 'insufficient-baseline' }
    return this.#verdictOf(this.#assessState(state, now))
  }

  /** 完整评估：截断（四维）+ 该组出现过的全部 Reasoning 轨道（六维）。 */
  assess(group: SampleGroupKey, now: number): GroupAssessment {
    const groupKey = groupKeyOf(group)
    const state = this.groups.get(groupKey)
    if (state === undefined) {
      return {
        groupKey,
        truncation: {
          rule: 'TRUNCATION',
          class: 'UNAVAILABLE',
          reason: 'no-comparable-samples',
          windowSize: 0,
          truncationCount: 0,
          explicitCapCount: 0,
          configCausedCount: 0,
          anomalousCount: 0,
          unattributedCount: 0,
        },
        reasoning: [],
      }
    }
    const internal = this.#assessState(state, now)
    return { groupKey: internal.groupKey, truncation: internal.truncation, reasoning: internal.reasoning }
  }

  /**
   * 恢复判定：某条既有 L0 信号是否已被**新鲜**且**同组**的 NORMAL 证据清除。
   *
   * - 必须同一四维组（`groupKey` 来自状态机记录的触发组）。
   * - Reasoning 信号：该六维轨道的评估必须是 `NORMAL`，且近期窗口里的样本全部晚于
   *   `since`（无关分组、旧样本、ANOMALOUS/INCONCLUSIVE/UNAVAILABLE 都不能清除）。
   * - 截断信号：截断窗口评估必须是 `NORMAL`，且窗口样本全部晚于 `since`。
   */
  cleared(input: {
    rule: 'REASONING' | 'TRUNCATION'
    groupKey: string
    since: number
    now: number
    source?: ReasoningSource
    measurementVersion?: number
  }): L0Clearance {
    const baseKey = baseGroupKeyOf(input.groupKey) ?? input.groupKey
    const state = this.groups.get(baseKey)
    if (state === undefined) return { cleared: false, reason: 'group-missing', rule: input.rule }
    const internal = this.#assessState(state, input.now)

    if (input.rule === 'TRUNCATION') {
      const assessment = internal.truncation
      if (assessment.class !== 'NORMAL') return { cleared: false, reason: assessment.reason, rule: 'TRUNCATION', class: assessment.class }
      const window = splitWindow(state.samples, this.config.truncation.window, input.now, this.config.maxLookbackMs).window
      if (window.length < this.config.truncation.window) {
        return { cleared: false, reason: 'stale-window', rule: 'TRUNCATION', class: assessment.class }
      }
      if (window.some((stored) => stored.sample.at <= input.since)) {
        return { cleared: false, reason: 'stale-evidence', rule: 'TRUNCATION', class: assessment.class }
      }
      return { cleared: true, reason: 'fresh-normal', rule: 'TRUNCATION', class: assessment.class }
    }

    const source = input.source ?? 'usage'
    const version = input.measurementVersion ?? DEFAULT_MEASUREMENT_VERSION
    const assessment = internal.reasoning.find(
      (item) => item.source === source && item.measurementVersion === version,
    )
    if (assessment === undefined) return { cleared: false, reason: 'track-missing', rule: 'REASONING' }
    if (assessment.class !== 'NORMAL') {
      return { cleared: false, reason: assessment.reason, rule: 'REASONING', class: assessment.class }
    }
    const rule = source === 'usage' ? this.config.usage : this.config.proxy
    const window = splitWindow(state.samples, rule.evaluationWindow, input.now, this.config.maxLookbackMs).window
    const matching = window.filter((stored) => {
      const measurement = stored.measurement
      return measurement !== undefined && sameMeasurement(measurement, { source, unit: assessment.unit, value: 0, measurementVersion: version })
    })
    if (matching.length < rule.evaluationWindow) {
      return { cleared: false, reason: 'stale-window', rule: 'REASONING', class: assessment.class }
    }
    if (matching.some((stored) => stored.sample.at <= input.since)) {
      return { cleared: false, reason: 'stale-evidence', rule: 'REASONING', class: assessment.class }
    }
    return { cleared: true, reason: 'fresh-normal', rule: 'REASONING', class: assessment.class }
  }

  /** 当前状态（供 `mqg status` 展示；只读、无副作用）。`now` 用于回溯跨度过滤。 */
  status(now: number = Date.now()): ModelSignalStatus {
    let samples = 0
    let usageMeasured = 0
    let proxyMeasured = 0
    let usageObserved = 0
    let proxyObserved = 0
    const usageKeys = new Set<string>()
    const proxyKeys = new Set<string>()
    const usageReady = new Set<string>()
    const proxyReady = new Set<string>()

    for (const state of this.groups.values()) {
      samples += state.samples.length
      if (state.samples.length === 0) continue

      // 观测计数：只要该来源/版本真的上报过测量就算（含已超回溯跨度的）。
      for (const stored of state.samples) {
        const measurement = stored.measurement
        if (measurement === undefined) continue
        const key = reasoningGroupKeyOf({
          ...state.group,
          source: measurement.source,
          measurementVersion: measurement.measurementVersion,
        })
        if (measurement.source === 'usage') {
          usageKeys.add(key)
          usageObserved += 1
        } else {
          proxyKeys.add(key)
          proxyObserved += 1
        }
      }

      const internal = this.#assessState(state, now)
      for (const reasoning of internal.reasoning) {
        const key = reasoningGroupKeyOf({
          ...state.group,
          source: reasoning.source,
          measurementVersion: reasoning.measurementVersion,
        })
        if (reasoning.source === 'usage') {
          usageKeys.add(key)
          usageMeasured += (reasoning.baselineSamples ?? 0) + (reasoning.windowSize ?? 0)
          if (reasoning.baselineSamples !== undefined && reasoning.baselineSamples >= this.config.usage.minBaselineSamples) {
            usageReady.add(key)
          }
        } else {
          proxyKeys.add(key)
          proxyMeasured += (reasoning.baselineSamples ?? 0) + (reasoning.windowSize ?? 0)
          if (reasoning.baselineSamples !== undefined && reasoning.baselineSamples >= this.config.proxy.minBaselineSamples) {
            proxyReady.add(key)
          }
        }
      }
    }

    const truncationSamples = this.#truncationSampleCount()
    const usageAvailable = usageMeasured > 0
    const proxyAvailable = proxyMeasured > 0
    const usageTrack: ReasoningTrackStatus = {
      source: 'usage',
      unit: 'tokens',
      observed: usageObserved,
      measured: usageMeasured,
      groups: usageKeys.size,
      readyGroups: usageReady.size,
      available: usageAvailable,
      ...(usageAvailable ? {} : { reason: usageObserved > 0 ? 'NO_FRESH_SAMPLES' : 'NO_MEASUREMENT' }),
    }
    const proxyTrack: ReasoningTrackStatus = {
      source: 'proxy',
      unit: 'utf8_bytes',
      observed: proxyObserved,
      measured: proxyMeasured,
      groups: proxyKeys.size,
      readyGroups: proxyReady.size,
      available: proxyAvailable,
      ...(proxyAvailable ? {} : { reason: proxyObserved > 0 ? 'NO_FRESH_SAMPLES' : 'NO_MEASUREMENT' }),
    }

    const status: ModelSignalStatus = {
      // 兼容 V1 字段：只要历史上观测到 usage 测量就为 true（哪怕已过期）。
      reasoningSignalAvailable: usageObserved > 0,
      truncationSignalAvailable: true,
      groups: this.groups.size,
      samples,
      readyGroups: usageReady.size + proxyReady.size,
      excluded: { ...this.excludedCounts },
      usage: usageTrack,
      proxy: proxyTrack,
      truncation: { windowSize: truncationSamples, configuredWindow: this.config.truncation.window },
    }
    if (usageObserved === 0) status.reasoningSignalReason = 'NO_REASONING_FIELD'
    return status
  }

  /** 清空（HMR / 重载）：组、样本与排除计数一起归零。 */
  reset(): void {
    this.groups.clear()
    for (const key of Object.keys(this.excludedCounts)) delete this.excludedCounts[key]
  }

  /** 截断窗口内可比样本总数（跨组求和；只用于展示）。 */
  #truncationSampleCount(): number {
    let count = 0
    for (const state of this.groups.values()) {
      count += Math.min(state.samples.length, this.config.truncation.window)
    }
    return count
  }

  /** 对一个组做完整评估（无副作用）。 */
  #assessState(state: GroupState, now: number): InternalAssessment {
    const context: AssessmentContext = { samples: state.samples, now, config: this.config }
    const truncation = assessTruncation(context)
    const reasoning: ReasoningAssessment[] = []
    const seen = new Set<string>()
    for (const stored of state.samples) {
      const measurement = stored.measurement
      if (measurement === undefined) continue
      const key = `${measurement.source}@${String(measurement.measurementVersion)}`
      if (seen.has(key)) continue
      seen.add(key)
      reasoning.push(assessReasoning(context, measurement.source, measurement.measurementVersion))
    }
    return { groupKey: state.groupKey, truncation, reasoning }
  }

  /** 把内部评估映射成发射用的 verdict（截断优先）。 */
  #verdictOf(assessment: InternalAssessment): ModelSignalVerdict {
    const truncation = assessment.truncation
    if (truncation.class === 'ANOMALOUS') {
      const evidence: SignalEvidence = {
        groupKey: assessment.groupKey,
        baselineSamples: truncation.baselineSamples ?? 0,
        baselineMedian: truncation.baselineMedian ?? null,
        windowSize: truncation.windowSize ?? 0,
        hits: truncation.hits ?? 0,
        hitIds: truncation.hitIds ?? [],
        truncationCount: truncation.truncationCount,
        explicitCapCount: truncation.explicitCapCount,
        configCausedCount: truncation.configCausedCount,
        anomalousCount: truncation.anomalousCount,
        unattributedCount: truncation.unattributedCount,
      }
      return { kind: 'MODEL_SIGNAL', trigger: 'TRUNCATION', evidence }
    }
    if (
      truncation.class === 'INCONCLUSIVE' &&
      truncation.reason === 'configured-cap' &&
      truncation.configCausedCount >= this.config.truncation.hits
    ) {
      const evidence: SignalEvidence = {
        groupKey: assessment.groupKey,
        baselineSamples: 0,
        baselineMedian: null,
        windowSize: truncation.windowSize ?? 0,
        hits: 0,
        hitIds: [],
        truncationCount: truncation.truncationCount,
        explicitCapCount: truncation.explicitCapCount,
        configCausedCount: truncation.configCausedCount,
        anomalousCount: truncation.anomalousCount,
        unattributedCount: truncation.unattributedCount,
      }
      return { kind: 'CONFIG_DIAGNOSIS', trigger: 'TRUNCATION_WITH_EXPLICIT_CAP', evidence }
    }

    const anomalous = assessment.reasoning
      .filter((item) => item.class === 'ANOMALOUS')
      .sort((a, b) => (b.hits ?? 0) - (a.hits ?? 0))[0]
    if (anomalous !== undefined) {
      const evidence: SignalEvidence = {
        groupKey: reasoningGroupKeyOf({
          ...this.#groupKeyOfState(assessment.groupKey),
          source: anomalous.source,
          measurementVersion: anomalous.measurementVersion,
        }),
        baselineSamples: anomalous.baselineSamples ?? 0,
        baselineMedian: anomalous.baselineMedian ?? null,
        windowSize: anomalous.windowSize ?? 0,
        hits: anomalous.hits ?? 0,
        hitIds: anomalous.hitIds ?? [],
        source: anomalous.source,
        measurementVersion: anomalous.measurementVersion,
      }
      if (anomalous.threshold !== undefined) evidence.threshold = anomalous.threshold
      return {
        kind: 'MODEL_SIGNAL',
        trigger: anomalous.reason === 'anomalous-high' ? 'REASONING_HIGH' : 'REASONING_LOW',
        evidence,
      }
    }

    // 无信号：把"为什么不是 NORMAL"如实翻译成 V1 的 reason 词表（调用方只需知道
    // "这次没产生信号"；细粒度四分类请用 assess()）。
    const usageAssessment = assessment.reasoning.find((item) => item.source === 'usage')
    if (usageAssessment === undefined) {
      const proxyAssessment = assessment.reasoning.find((item) => item.source === 'proxy')
      if (proxyAssessment !== undefined && proxyAssessment.class === 'INCONCLUSIVE') {
        return { kind: 'none', reason: 'within-band' }
      }
      return { kind: 'none', reason: 'no-reasoning-field' }
    }
    if (usageAssessment.class === 'INCONCLUSIVE') {
      return usageAssessment.reason === 'insufficient-baseline' || usageAssessment.reason === 'baseline-below-floor'
        ? { kind: 'none', reason: 'insufficient-baseline' }
        : { kind: 'none', reason: 'within-band' }
    }
    if (usageAssessment.class === 'UNAVAILABLE') return { kind: 'none', reason: 'no-reasoning-field' }
    return { kind: 'none', reason: 'within-band' }
  }

  /** 从四维键还原分组对象（用于拼六维键；字段只作占位）。 */
  #groupKeyOfState(groupKey: string): SampleGroupKey {
    const parts = groupKey.split(GROUP_KEY_SEPARATOR)
    return {
      routeKey: parts[0] ?? '',
      thinking: parts[1] ?? '',
      contextBucket: parts[2] ?? '',
      phase: parts[3] ?? '',
    }
  }
}
