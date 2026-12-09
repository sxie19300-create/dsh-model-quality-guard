/**
 * MQG V1 · L0 模型信号（规格 §二-4 / `SPEC-L0-MODELSIGNAL.md`）。
 *
 * 职责：把每次 attempt 的用量样本按 `(routeKey, thinking, 上下文桶, 任务阶段)` 分组，
 * 在**不含当前评估窗口**的历史基准上比较 reasoning token 量；同时统计最近可比样本里
 * 的异常截断比例。判定顺序：**截断规则优先于 reasoning 比例规则**。
 *
 * 本机关键事实（Spec §2）：两个内建适配器都**从不给 `TokenUsage.reasoningTokens` 赋值**
 * （DeepSeek 走 Anthropic 形状只映射 4 个字段；pi-ai 把 reasoning 折进 output）。
 * 因此本模块有两条铁律：
 *
 *   1. **绝不用 `outputTokens` 冒充 `reasoningTokens`**。没有该字段时样本上
 *      `reasoningTokens` 必须是 `undefined`（缺失），不是 0，也不是 output。
 *      伪造的 reasoning 比例会变成一个凭空出现的信号，比没有信号更糟。
 *   2. **缺失 ≠ 0**。评估窗口里缺 reasoning 字段的样本直接**跳过**：既不参与
 *      低侧/高侧命中计数，也不计入「窗口有效样本数」。于是本机运行时比例规则
 *      因为「有 reasoning 的基准样本数 = 0」诚实地停在 `no-reasoning-field`，
 *      `status().reasoningSignalAvailable === false`（原因 `NO_REASONING_FIELD`）。
 *
 * 还有一个设计约束：**高低两组不凑数**。低侧命中与高侧命中分别计数，各自与
 * `minHits` 比较，绝不把两侧加起来凑阈值（否则「2 条偏低 + 2 条偏高」会被误判为
 * 「4 条异常」）。
 *
 * 截断规则在本机**可用**（`finishReason === 'max-tokens'` 可得），所以即使
 * reason 字段恒缺，L0 仍有一路真实可触发的信号。
 *
 * 所有权边界：本文件只新建，不改任何已有文件；类型全部在此定义并导出，接线由主代理负责。
 */

/* ------------------------------------------------------------------ *
 * §3.1 分组键
 * ------------------------------------------------------------------ */

/** 一个能力窗口的分组键（同一 routeKey / thinking 模式 / 上下文量级 / 任务阶段可比）。 */
export interface SampleGroupKey {
  /** 路由键：provider + model（由调用方拼），用于隔离不可比路由。 */
  routeKey: string
  /** thinking 模式：'off' | 'low' | 'medium' | 'high' | 'max' | 'default'。 */
  thinking: string
  /** 粗粒度上下文长度桶：'0-8k' | '8k-32k' | '32k-128k' | '128k+'。 */
  contextBucket: string
  /** 任务阶段：'first-step' | 'mid-turn' | 'tool-followup'。 */
  phase: string
}

/** 分组键分隔符：用 NUL 保证任何一段的内容都不会与分隔符混淆。 */
const GROUP_KEY_SEPARATOR = '\0'

/** 上下文桶边界（与 README / Spec 一致，按 8k/32k/128k = 8192/32768/131072）。 */
const CONTEXT_8K = 8 * 1024
const CONTEXT_32K = 32 * 1024
const CONTEXT_128K = 128 * 1024

/** 稳定 join 出组标识（同一输入恒等；不同 thinking 模式必然不同）。 */
export function groupKeyOf(input: SampleGroupKey): string {
  return [
    input.routeKey,
    input.thinking,
    input.contextBucket,
    input.phase,
  ].join(GROUP_KEY_SEPARATOR)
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
 * §3.2 样本与排除
 * ------------------------------------------------------------------ */

/**
 * 一个 attempt 的模型信号样本。
 *
 * 调用方（主代理）从 `request/end` / `session/event` 构造：`id` 用 `${session}:${seq}`
 * 保证唯一，`group` 由 `groupKeyOf` 决定，`at` 用事件时间戳。
 */
export interface ModelSignalSample {
  /** 唯一键（主代理用 `${session}:${seq}`），用于去重（重放同一 id 不再入组）。 */
  id: string
  /** 事件时间戳（ms），用于分组的 LRU 淘汰。 */
  at: number
  /** 分组键。 */
  group: SampleGroupKey
  /**
   * reasoning token 数。**无可用 reasoning 字段时省略（不能填 0）**。
   *
   * 本机上该字段恒定缺失：DeepSeek 适配器不映射它，pi-ai 把 reasoning 折进 output。
   * 只有在适配器真的给出该字段时才赋值——把它填成 `outputTokens` 就是伪造信号。
   */
  reasoningTokens?: number
  outputTokens?: number
  /** 本次请求是否显式设置了输出上限（来自 `EpochHeader.config.maxTokens`）。 */
  explicitMaxTokens?: number
  /** 'stop' | 'tool-calls' | 'max-tokens' | 'aborted' | 'error' | ... */
  finishReason?: string
  /**
   * 排除原因（由调用方判定后传入）；非空则该样本不进能力窗口。
   *
   * 规格要求的排除面：普通短答、取消、限流、网络或凭据故障、已知预算截断、
   * 计数错误、路由不可比（以及失败的 attempt）。
   */
  excludeReason?:
    | 'short-answer' // 普通短答（outputTokens 很小且 finishReason 正常）
    | 'cancelled' // aborted / interrupted
    | 'rate-limited'
    | 'network'
    | 'credential'
    | 'budget-truncated' // 已知预算截断
    | 'usage-mismatch' // 计数错误
    | 'route-incomparable'
    | 'failed-attempt'
}

/** 判定证据里最多携带多少个命中样本 id（供审计追踪，不含任何正文）。 */
const MAX_HIT_IDS = 5

/* ------------------------------------------------------------------ *
 * §3.3 检测器：配置、判定、证据、状态
 * ------------------------------------------------------------------ */

/** 检测器配置（全部可在构造时用 `Partial` 覆盖）。 */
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

/** 默认配置的类型别名（保留规格里的导出名，便于主代理给 status 做类型标注）。 */
export interface ModelSignalConfigDefaults extends ModelSignalConfig {}

/** 规格默认值。 */
export const DEFAULT_MODEL_SIGNAL_CONFIG: ModelSignalConfig = {
  minBaselineSamples: 20,
  minReasoningMedian: 128,
  evaluationWindow: 5,
  lowRatio: 0.3,
  highRatio: 3,
  minHits: 3,
  truncationWindow: 10,
  truncationHits: 3,
  maxSamplesPerGroup: 64,
  maxGroups: 128,
}

/** 判定结果。 */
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
  /** 组标识（`groupKeyOf` 的结果）。 */
  groupKey: string
  /** 基准样本数（已排除当前评估窗口）。 */
  baselineSamples: number
  /** 基准 reasoning 中位数；基准里没有任何 reasoning 字段时为 null。 */
  baselineMedian: number | null
  /** 本规则实际评估的窗口大小（reasoning 规则 = 有 reasoning 的样本数；截断规则 = 窗口样本数）。 */
  windowSize: number
  /** 命中数。 */
  hits: number
  /** 命中样本的 id（最多 5 个，供审计追踪，不含任何正文）。 */
  hitIds: string[]
  /** reasoning 规则的阈值（低侧/高侧）。 */
  threshold?: { low?: number; high?: number }
  /** 截断规则：窗口内的截断（max-tokens）样本数。 */
  truncationCount?: number
  /** 截断规则：截断样本里显式设置了输出上限的个数。 */
  explicitCapCount?: number
}

/** 检测器状态（供 `mqg status` 展示）。 */
export interface ModelSignalStatus {
  /** reasoning 比例规则在本机是否可用（已观测样本里一个 reasoning 字段都没有 → false）。 */
  reasoningSignalAvailable: boolean
  /** 不可用原因；只在 `reasoningSignalAvailable === false` 时给出。 */
  reasoningSignalReason?: 'NO_REASONING_FIELD'
  /** 截断规则可用性（`finishReason === 'max-tokens'` 在本机可得 → true）。 */
  truncationSignalAvailable: boolean
  /** 当前保留的分组数（≤ maxGroups）。 */
  groups: number
  /** 当前保留的样本总数（每组 ≤ maxSamplesPerGroup）。 */
  samples: number
  /** 已建立基准（样本数达标且含 reasoning 字段）的组数。 */
  readyGroups: number
  /** 因排除规则丢弃的样本计数（按 excludeReason 分类；这些样本从没进过能力窗口）。 */
  excluded: Record<string, number>
}

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

/** 取样本的 reasoning 值；缺失/非法一律返回 `undefined`（**绝不回落成 0**）。 */
function reasoningOf(sample: ModelSignalSample): number | undefined {
  const value = sample.reasoningTokens
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value
}

/** 中位数；空数组返回 null。 */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** 一个组的内部状态。 */
interface GroupState {
  /** 组标识（`groupKeyOf` 的结果）。 */
  readonly groupKey: string
  /** 分组键（原样保留，便于审计与 status 展示）。 */
  group: SampleGroupKey
  /** 有界样本环（只保留最近 `maxSamplesPerGroup` 条）。 */
  samples: ModelSignalSample[]
  /** 最近一次活动时间戳（LRU 淘汰依据）。 */
  lastActivity: number
  /** 上一次已发出的信号指纹（同窗口状态不重复发信号）。 */
  lastSignalFingerprint?: string
}

/** 判定核心（纯函数，`evaluate` 与 `observe` 共用；不含指纹去重）。 */
function computeVerdict(
  groupKey: string,
  samples: readonly ModelSignalSample[],
  config: ModelSignalConfig,
): ModelSignalVerdict {
  // 基准 = 除最近 evaluationWindow 条有效样本之外的历史（**不含当前评估窗口**）。
  const windowStart = Math.max(0, samples.length - config.evaluationWindow)
  const baseline = samples.slice(0, windowStart)
  const reasoningWindow = samples.slice(windowStart)

  const baselineReasoning: number[] = []
  for (const sample of baseline) {
    const reasoning = reasoningOf(sample)
    if (reasoning !== undefined) baselineReasoning.push(reasoning)
  }
  const baselineMedian = medianOf(baselineReasoning)

  /* -- 规则 A：异常截断（证据更硬，优先） ------------------------------ *
   * 只看最近 truncationWindow 个可比样本。「可比」= 没有 excludeReason，
   * 而带 excludeReason 的样本根本不会入组，所以组内样本天然可比。          */
  const truncationStart = Math.max(0, samples.length - config.truncationWindow)
  const truncationWindow = samples.slice(truncationStart)
  const truncated: ModelSignalSample[] = []
  for (const sample of truncationWindow) {
    if (sample.finishReason === 'max-tokens') truncated.push(sample)
  }
  if (truncated.length >= config.truncationHits) {
    let explicitCapCount = 0
    for (const sample of truncated) {
      if (sample.explicitMaxTokens !== undefined) explicitCapCount += 1
    }
    const evidence: SignalEvidence = {
      groupKey,
      baselineSamples: baseline.length,
      baselineMedian,
      windowSize: truncationWindow.length,
      hits: truncated.length,
      hitIds: truncated.slice(0, MAX_HIT_IDS).map((sample) => sample.id),
      truncationCount: truncated.length,
      explicitCapCount,
    }
    // 全部截断样本都带着显式输出上限 → 证据指向配置而非模型退化，走配置诊断。
    if (explicitCapCount === truncated.length) {
      return { kind: 'CONFIG_DIAGNOSIS', trigger: 'TRUNCATION_WITH_EXPLICIT_CAP', evidence }
    }
    return { kind: 'MODEL_SIGNAL', trigger: 'TRUNCATION', evidence }
  }

  /* -- 规则 B：reasoning 比例 ------------------------------------------ *
   * 先过基准门槛：样本数、是否有 reasoning 字段、中位数是否够大。         */
  if (baseline.length < config.minBaselineSamples) {
    return { kind: 'none', reason: 'insufficient-baseline' }
  }
  if (baselineReasoning.length === 0) {
    // 本机在此诚实退出：没有 reasoning 字段就绝不下比例结论。
    return { kind: 'none', reason: 'no-reasoning-field' }
  }
  const median = baselineMedian!
  if (median < config.minReasoningMedian) {
    // 基准本身太小（模型正常就只花很少 reasoning），比例规则不开启。
    return { kind: 'none', reason: 'insufficient-baseline' }
  }

  // 窗口里缺 reasoning 的样本跳过（缺失 ≠ 0），有效样本不足一个完整窗口则不判定。
  const lowThreshold = median * config.lowRatio
  const highThreshold = median * config.highRatio
  let validWindow = 0
  const lowHits: ModelSignalSample[] = []
  const highHits: ModelSignalSample[] = []
  for (const sample of reasoningWindow) {
    const reasoning = reasoningOf(sample)
    if (reasoning === undefined) continue
    validWindow += 1
    // 明确的 0 也算低（median * 0.3 在 median ≥ 128 时恒 > 0，这里保留显式判断）。
    if (reasoning === 0 || reasoning < lowThreshold) lowHits.push(sample)
    else if (reasoning > highThreshold) highHits.push(sample)
  }
  if (validWindow < config.evaluationWindow) {
    return { kind: 'none', reason: 'within-band' }
  }

  // **高低两组不凑数**：各自与 minHits 比较，绝不合并计数。
  const lowCount = lowHits.length
  const highCount = highHits.length
  if (lowCount >= config.minHits || highCount >= config.minHits) {
    // 取命中更多的一侧；相等时优先 REASONING_LOW。
    const useLow = lowCount >= highCount
    const hitSamples = useLow ? lowHits : highHits
    const evidence: SignalEvidence = {
      groupKey,
      baselineSamples: baseline.length,
      baselineMedian: median,
      windowSize: validWindow,
      hits: hitSamples.length,
      hitIds: hitSamples.slice(0, MAX_HIT_IDS).map((sample) => sample.id),
      threshold: { low: lowThreshold, high: highThreshold },
    }
    return {
      kind: 'MODEL_SIGNAL',
      trigger: useLow ? 'REASONING_LOW' : 'REASONING_HIGH',
      evidence,
    }
  }
  return { kind: 'none', reason: 'within-band' }
}

/** 信号指纹：同一组在同一个窗口状态下只发一次信号。 */
function fingerprintOf(
  groupKey: string,
  verdict: ModelSignalVerdict,
  samples: readonly ModelSignalSample[],
): string {
  const lastId = samples.length > 0 ? samples[samples.length - 1]!.id : ''
  const hits = verdict.kind === 'none' ? 0 : verdict.evidence.hits
  const trigger = verdict.kind === 'none' ? verdict.reason : verdict.trigger
  return [groupKey, trigger, String(hits), lastId].join(GROUP_KEY_SEPARATOR)
}

/** 数值配置项钳制：非法/负数回落默认值，并保证下限。 */
function sanitizeCount(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.trunc(value))
}

/** 比例配置项钳制。 */
function sanitizeRatio(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return value
}

/** 合并默认配置（逐字段显式读写，避免 keyof 索引赋值在严格模式下的类型噪声）。 */
function resolveConfig(overrides?: Partial<ModelSignalConfig>): ModelSignalConfig {
  const base = DEFAULT_MODEL_SIGNAL_CONFIG
  return {
    minBaselineSamples: sanitizeCount(overrides?.minBaselineSamples, base.minBaselineSamples, 1),
    minReasoningMedian: sanitizeCount(overrides?.minReasoningMedian, base.minReasoningMedian, 0),
    evaluationWindow: sanitizeCount(overrides?.evaluationWindow, base.evaluationWindow, 1),
    lowRatio: sanitizeRatio(overrides?.lowRatio, base.lowRatio),
    highRatio: sanitizeRatio(overrides?.highRatio, base.highRatio),
    minHits: sanitizeCount(overrides?.minHits, base.minHits, 1),
    truncationWindow: sanitizeCount(overrides?.truncationWindow, base.truncationWindow, 1),
    truncationHits: sanitizeCount(overrides?.truncationHits, base.truncationHits, 1),
    maxSamplesPerGroup: sanitizeCount(overrides?.maxSamplesPerGroup, base.maxSamplesPerGroup, 1),
    maxGroups: sanitizeCount(overrides?.maxGroups, base.maxGroups, 1),
  }
}

/* ------------------------------------------------------------------ *
 * §3.3 检测器
 * ------------------------------------------------------------------ */

/**
 * L0 模型信号检测器。
 *
 * 有界性：每组只留最近 `maxSamplesPerGroup` 条（默认 64），全局最多 `maxGroups` 个组
 * （默认 128），超限按最久未活动淘汰。进程内纯内存，不写盘、不发请求。
 *
 * 幂等性：同一 `id` 重放不会重复入组；同一窗口状态不会重复产生信号
 * （见 `observe`）。`evaluate` 是纯查询（无副作用），因此不做指纹去重——
 * 需要「发不发」的结论请用 `observe` 的返回值。
 */
export class ModelSignalDetector {
  private readonly config: ModelSignalConfig
  /** 组表；Map 的插入顺序即 LRU 顺序（每次活动 delete + set 刷新到队尾）。 */
  private readonly groups = new Map<string, GroupState>()
  /** 排除计数（按原因）。 */
  private readonly excludedCounts: Record<string, number> = {}

  constructor(config?: Partial<ModelSignalConfig>) {
    this.config = resolveConfig(config)
  }

  /**
   * 吸收一个样本，返回**该样本引起的**判定（可能为 `none`）。
   *
   * 顺序完全照规格：先排除 → 入组（有界）→ 截断规则 → reasoning 规则 → 指纹去重。
   */
  observe(sample: ModelSignalSample): ModelSignalVerdict {
    const groupKey = groupKeyOf(sample.group)

    // 步骤 1：排除规则。被排除的样本从没进过能力窗口（不是删除，是从未吸收）。
    if (sample.excludeReason !== undefined) {
      const reason = sample.excludeReason
      this.excludedCounts[reason] = (this.excludedCounts[reason] ?? 0) + 1
      return { kind: 'none', reason: 'no-anomaly' }
    }

    const state = this.touchGroup(groupKey, sample.group, sample.at)

    // 步骤 2：入组（有界）。同一 id 重放不再入组——否则重放会伪造出新的窗口状态。
    const duplicated = state.samples.some((existing) => existing.id === sample.id)
    if (!duplicated) {
      state.samples.push(sample)
      const overflow = state.samples.length - this.config.maxSamplesPerGroup
      if (overflow > 0) state.samples.splice(0, overflow)
    }

    // 步骤 3~5：截断优先，其次 reasoning（computeVerdict 内部按此顺序）。
    const verdict = computeVerdict(groupKey, state.samples, this.config)
    if (verdict.kind === 'none') return verdict

    // 步骤 6：指纹去重。同一窗口状态只发一次（不覆盖旧指纹，重放继续被抑制）。
    const fingerprint = fingerprintOf(groupKey, verdict, state.samples)
    if (state.lastSignalFingerprint === fingerprint) {
      return { kind: 'none', reason: 'no-anomaly' }
    }
    state.lastSignalFingerprint = fingerprint
    return verdict
  }

  /**
   * 只查询当前判定，不吸收样本（**幂等、无副作用**：不建组、不改指纹、不改 status）。
   *
   * `now` 预留给调用方对时间敏感的扩展；当前判定只依赖已入组样本，故不参与计算。
   */
  evaluate(group: SampleGroupKey, _now: number): ModelSignalVerdict {
    const groupKey = groupKeyOf(group)
    const state = this.groups.get(groupKey)
    if (state === undefined) return { kind: 'none', reason: 'insufficient-baseline' }
    // 纯查询：不做指纹去重，保证连续调用返回同一判定（测试 26）。
    return computeVerdict(groupKey, state.samples, this.config)
  }

  /** 当前状态（供 `mqg status` 展示；只读、无副作用）。 */
  status(): ModelSignalStatus {
    let samples = 0
    let readyGroups = 0
    let anyReasoning = false
    for (const state of this.groups.values()) {
      samples += state.samples.length
      const windowStart = Math.max(0, state.samples.length - this.config.evaluationWindow)
      const baseline = state.samples.slice(0, windowStart)
      let baselineReasoning = 0
      for (const sample of baseline) {
        if (reasoningOf(sample) !== undefined) baselineReasoning += 1
      }
      if (hasReasoning(state.samples)) anyReasoning = true
      if (baseline.length >= this.config.minBaselineSamples && baselineReasoning > 0) {
        readyGroups += 1
      }
    }
    // 本机预期：所有组都没有 reasoning 字段 → 比例规则不可用，诚实地报 false。
    const reasoningSignalAvailable = !(this.groups.size > 0 && !anyReasoning)
    const status: ModelSignalStatus = {
      reasoningSignalAvailable,
      truncationSignalAvailable: true,
      groups: this.groups.size,
      samples,
      readyGroups,
      excluded: { ...this.excludedCounts },
    }
    if (!reasoningSignalAvailable) status.reasoningSignalReason = 'NO_REASONING_FIELD'
    return status
  }

  /** 清空（HMR / 重载）：组、样本与排除计数一起归零。 */
  reset(): void {
    this.groups.clear()
    for (const key of Object.keys(this.excludedCounts)) delete this.excludedCounts[key]
  }

  /** 取（或建）组状态，并把它刷到 LRU 队尾；超限时淘汰最久未活动组。 */
  private touchGroup(
    groupKey: string,
    group: SampleGroupKey,
    at: number,
  ): GroupState {
    const existing = this.groups.get(groupKey)
    if (existing !== undefined) {
      this.groups.delete(groupKey)
      existing.group = group
      if (Number.isFinite(at)) existing.lastActivity = at
      this.groups.set(groupKey, existing)
      return existing
    }

    const created: GroupState = {
      groupKey,
      group,
      samples: [],
      lastActivity: Number.isFinite(at) ? at : 0,
    }
    this.groups.set(groupKey, created)
    while (this.groups.size > this.config.maxGroups) {
      const oldest = this.groups.keys().next()
      if (oldest.done === true) break
      this.groups.delete(oldest.value)
    }
    return created
  }
}

/** 组里是否存在任意一条带 reasoning 字段的样本。 */
function hasReasoning(samples: readonly ModelSignalSample[]): boolean {
  for (const sample of samples) {
    if (reasoningOf(sample) !== undefined) return true
  }
  return false
}
