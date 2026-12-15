/**
 * 能力状态机（Step 3 / SPEC §三）。
 *
 * 职责：按 `routeKey`（provider+model+reasoningEffort）维护能力状态与判定证据，
 * 并把每次状态变化、以及转移后的完整快照写进 `state.jsonl`，供重启后重放。
 *
 * 设计要点：
 * - **本文件只吃结论，不跑探针**：L1 的 2/2 对、0/2 对、1/2 对由探针层判成
 *   `PASS`/`FAIL`/`INCONCLUSIVE` 传进来，L2/L3 的确认结论由 `confirmed`、`recoveryMet`
 *   传入。状态机的责任是把这些结论按规格落成状态、streak、基准时间与降级证据。
 * - **同步内存 + 异步落盘**：`recordRound()` 是同步的（内存立刻可见），写入排在同进程
 *   Promise 链上，`flush()` 负责等到落盘完成并把写失败原样抛给调用方。
 * - **中间损坏不可降级为空白**：`load()` 发现 `corruptAt` 就把实例标记为损坏，
 *   此后 `flush()` 直接抛 `MQG_STATE_CORRUPT`，让调用方停用一切依赖能力状态的判定
 *   （探针、门禁）。尾部半行仍按 Step 1 的方式修复，不算损坏。
 * - 所有类型都定义在本文件内并导出：并行的 Step 2 任务占用着 `src/types.ts`。
 */

import type { JsonlFile } from './state.ts'

/** 能力状态（SPEC §三）。 */
export type MqgState = 'UNKNOWN' | 'HEALTHY' | 'SUSPECT' | 'DEGRADED' | 'RECOVERING'

/** 全部状态（固定顺序，供统计输出）。 */
export const MQG_STATES: readonly MqgState[] = ['UNKNOWN', 'HEALTHY', 'SUSPECT', 'DEGRADED', 'RECOVERING']

/** L1 一轮的结论：2/2 对 → PASS；0/2 对 → FAIL；1/2 对 → INCONCLUSIVE。 */
export type L1Verdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'

/** 探针轮等级。 */
export type ProbeRoundLevel = 1 | 2 | 3

/** 一轮的结论，含"技术失败"（不算通过也不算能力失败）。 */
export type RoundVerdict = L1Verdict | 'TECHNICAL_FAILURE'

/** 能力基准有效期：30 天。 */
export const BASELINE_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** 待办 L2 确认的有效期：48 小时。 */
export const PENDING_L2_TTL_MS = 48 * 60 * 60 * 1000

/** 每个 routeKey 保留的最近轮次上限（有界，防止快照无限增长）。 */
export const MAX_ROUNDS_PER_ROUTE = 20

/** `flush()` 在中间损坏时抛出的错误码。 */
export const STATE_CORRUPT_CODE = 'MQG_STATE_CORRUPT'

/** 转移记录里的证据（只放已定义的字段，避免写一堆 null）。 */
export interface TransitionEvidence {
  l1Verdict?: L1Verdict
  /** 探针对里"都对"的题数（L1: 0..2；L2/L3 语义由探针层定义）。 */
  b?: number
  /** 探针对里"都错"的题数。 */
  c?: number
  /** 题数。 */
  n?: number
  /** 无法归类的题数（例如半对）。 */
  p?: number
}

/** `state.jsonl` 的一次状态变化。 */
export interface StateTransition {
  kind: 'transition'
  v: 1
  t: number
  routeKey: string
  from: MqgState
  to: MqgState
  /** 稳定的机器可读原因串（`L1_FAIL`、`MODEL_SIGNAL`、`L2_CONFIRMED`…）。 */
  reason: string
  level?: ProbeRoundLevel
  evidence?: TransitionEvidence
}

/** 一次探针轮次的审计条目（有界保留）。 */
export interface RouteRound {
  at: number
  level: ProbeRoundLevel
  verdict: RoundVerdict
}

/** 待办 L2 确认（48 小时过期）。 */
export interface PendingL2 {
  createdAt: number
  expiresAt: number
  evidenceRef: string
}

/**
 * 触发 SUSPECT 的那条 L0 信号的上下文（V0.3）。
 *
 * 为什么必须持久化：恢复判定要求"同一路由、对应规则、可比分组的新鲜 NORMAL 证据"。
 * 只记一个 `modelSignalActive: true` 无法区分是 Reasoning 还是截断触发、也无法定位
 * 是哪条可比分组，于是无关分组的 NORMAL 会把信号错误清掉。
 */
export interface ModelSignalContext {
  rule: 'REASONING' | 'TRUNCATION'
  /** `REASONING_LOW` / `REASONING_HIGH` / `TRUNCATION`。 */
  trigger: string
  /** 触发的可比分组键（Reasoning = 六维，截断 = 四维）。 */
  groupKey: string
  /** Reasoning 轨迹的来源（usage / proxy）。 */
  source?: string
  /** Reasoning 轨迹的测量版本。 */
  measurementVersion?: number
  /** 信号发生时刻（恢复证据必须晚于它）。 */
  at: number
}

/** 一条路由的完整快照（每次记录后写一条，用于重放）。 */
export interface RouteSnapshot {
  kind: 'route-snapshot'
  v: 1
  t: number
  routeKey: string
  provider: string
  model: string
  reasoningEffort: string
  state: MqgState
  passStreak: number
  failStreak: number
  lastBaselineAt?: number
  degradedAt?: number
  degradedEvidence?: unknown
  recoveringSince?: number
  modelSignalActive: boolean
  /** 触发 SUSPECT 的 L0 信号上下文（V0.3；恢复判定用）。 */
  modelSignal?: ModelSignalContext
  pendingL2?: PendingL2
  rounds: RouteRound[]
}

/** 路由身份（状态机只拿它建键，不做任何模型探测）。 */
export interface RouteMeta {
  routeKey: string
  provider: string
  model: string
  reasoningEffort: string
}

/** `recordRound()` 的输入。 */
export interface RoundInput extends RouteMeta {
  level: ProbeRoundLevel
  verdict: RoundVerdict
  /** 探针证据计数（可选，仅落审计）。 */
  b?: number
  c?: number
  n?: number
  p?: number
  /** L2/L3 确认标准已满足（SUSPECT → DEGRADED）。 */
  confirmed?: boolean
  /** 用户授权的 L3 恢复轮满足了恢复标准（DEGRADED → RECOVERING）。 */
  recoveryMet?: boolean
  /** 触发 SUSPECT 的 L0 异常是否已经消失（SUSPECT → HEALTHY 的必要条件）。 */
  l0SignalCleared?: boolean
  /** 配置是否仍与基准可比；显式 `false` → `CONFIG_INCOMPARABLE`。 */
  baselineComparable?: boolean
  now: number
}

/** `recordModelSignal()` 的输入。 */
export interface ModelSignalInput extends RouteMeta {
  now: number
  /** 触发规则；缺省时按 `trigger` 推断（`REASONING_*` → REASONING，否则 TRUNCATION）。 */
  rule?: 'REASONING' | 'TRUNCATION'
  /** `REASONING_LOW` / `REASONING_HIGH` / `TRUNCATION`。 */
  trigger?: string
  /** 触发的可比分组键（Reasoning = 六维，截断 = 四维）。 */
  groupKey?: string
  /** Reasoning 轨迹来源与版本。 */
  source?: string
  measurementVersion?: number
}

/** `load()` 的结果。 */
export interface StateMachineLoadResult {
  routes: number
  /** 首个中间损坏行号（1-based）；存在时实例进入损坏态。 */
  corruptAt?: number
  /** 本次 open 修掉的尾部半行条数。 */
  repairs: number
}

/** `stats()` 的结果。 */
export interface StateMachineStats {
  routes: number
  byState: Record<MqgState, number>
  transitions: number
  pendingL2: number
}

/** 判断一个未知值是不是普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 判断未知值是不是合法状态。 */
function isMqgState(value: unknown): value is MqgState {
  return value === 'UNKNOWN' || value === 'HEALTHY' || value === 'SUSPECT' || value === 'DEGRADED' || value === 'RECOVERING'
}

/** 判断未知值是不是合法轮次等级。 */
function isProbeLevel(value: unknown): value is ProbeRoundLevel {
  return value === 1 || value === 2 || value === 3
}

/** 判断未知值是不是合法结论。 */
function isRoundVerdict(value: unknown): value is RoundVerdict {
  return value === 'PASS' || value === 'FAIL' || value === 'INCONCLUSIVE' || value === 'TECHNICAL_FAILURE'
}

/** 取有限数字，否则回退。 */
function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 取可选有限数字。 */
function numberOpt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 修复非负整数（streak 等）。 */
function countOr(value: unknown): number {
  const numeric = numberOr(value, 0)
  return numeric > 0 ? Math.floor(numeric) : 0
}

/** 从记录里还原 rounds（忽略坏条目，最多 `MAX_ROUNDS_PER_ROUTE` 条）。 */
function roundsFrom(value: unknown): RouteRound[] {
  if (!Array.isArray(value)) return []
  const rounds: RouteRound[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (!isProbeLevel(item.level) || !isRoundVerdict(item.verdict)) continue
    rounds.push({ at: numberOr(item.at, 0), level: item.level, verdict: item.verdict })
  }
  return rounds.slice(-MAX_ROUNDS_PER_ROUTE)
}

/** 从记录里还原 pendingL2。 */
function pendingL2From(value: unknown): PendingL2 | undefined {
  if (!isRecord(value)) return undefined
  const createdAt = numberOpt(value.createdAt)
  const expiresAt = numberOpt(value.expiresAt)
  if (createdAt === undefined || expiresAt === undefined) return undefined
  const evidenceRef = typeof value.evidenceRef === 'string' ? value.evidenceRef : ''
  return { createdAt, expiresAt, evidenceRef }
}

/** 把一条 `route-snapshot` 记录还原成快照；不合法返回 undefined。 */
function snapshotFromRecord(record: Record<string, unknown>): RouteSnapshot | undefined {
  if (record.kind !== 'route-snapshot') return undefined
  const routeKey = record.routeKey
  if (typeof routeKey !== 'string' || routeKey.length === 0) return undefined
  const state = record.state
  if (!isMqgState(state)) return undefined
  const snapshot: RouteSnapshot = {
    kind: 'route-snapshot',
    v: 1,
    t: numberOr(record.t, 0),
    routeKey,
    provider: typeof record.provider === 'string' ? record.provider : '',
    model: typeof record.model === 'string' ? record.model : '',
    reasoningEffort: typeof record.reasoningEffort === 'string' ? record.reasoningEffort : '',
    state,
    passStreak: countOr(record.passStreak),
    failStreak: countOr(record.failStreak),
    modelSignalActive: record.modelSignalActive === true,
    rounds: roundsFrom(record.rounds),
  }
  const lastBaselineAt = numberOpt(record.lastBaselineAt)
  if (lastBaselineAt !== undefined) snapshot.lastBaselineAt = lastBaselineAt
  const degradedAt = numberOpt(record.degradedAt)
  if (degradedAt !== undefined) snapshot.degradedAt = degradedAt
  if (record.degradedEvidence !== undefined && record.degradedEvidence !== null) {
    snapshot.degradedEvidence = record.degradedEvidence
  }
  const recoveringSince = numberOpt(record.recoveringSince)
  if (recoveringSince !== undefined) snapshot.recoveringSince = recoveringSince
  const pendingL2 = pendingL2From(record.pendingL2)
  if (pendingL2 !== undefined) snapshot.pendingL2 = pendingL2
  const modelSignal = modelSignalFrom(record.modelSignal)
  if (modelSignal !== undefined) snapshot.modelSignal = modelSignal
  return snapshot
}

/** 从持久化记录里还原 L0 信号上下文；非法返回 undefined。 */
function modelSignalFrom(value: unknown): ModelSignalContext | undefined {
  if (!isRecord(value)) return undefined
  const rule = value.rule === 'REASONING' ? 'REASONING' : value.rule === 'TRUNCATION' ? 'TRUNCATION' : undefined
  if (rule === undefined) return undefined
  const trigger = typeof value.trigger === 'string' && value.trigger.length > 0 ? value.trigger : 'MODEL_SIGNAL'
  const groupKey = typeof value.groupKey === 'string' ? value.groupKey : ''
  const at = numberOr(value.at, 0)
  const context: ModelSignalContext = { rule, trigger, groupKey, at }
  if (typeof value.source === 'string' && value.source.length > 0) context.source = value.source
  const version = numberOpt(value.measurementVersion)
  if (version !== undefined) context.measurementVersion = version
  return context
}

/** 深拷贝（浅层字段 + rounds/pendingL2），避免调用方改到内部状态。 */
function cloneSnapshot(snapshot: RouteSnapshot): RouteSnapshot {
  const copy: RouteSnapshot = { ...snapshot, rounds: snapshot.rounds.map((round) => ({ ...round })) }
  if (snapshot.pendingL2 !== undefined) copy.pendingL2 = { ...snapshot.pendingL2 }
  if (snapshot.modelSignal !== undefined) copy.modelSignal = { ...snapshot.modelSignal }
  return copy
}

/** 从轮次输入里取证据字段（只放真的给了的）。 */
function evidenceOf(input: RoundInput): TransitionEvidence | undefined {
  const evidence: TransitionEvidence = {}
  if (input.verdict !== 'TECHNICAL_FAILURE') evidence.l1Verdict = input.verdict
  if (input.b !== undefined) evidence.b = input.b
  if (input.c !== undefined) evidence.c = input.c
  if (input.n !== undefined) evidence.n = input.n
  if (input.p !== undefined) evidence.p = input.p
  return Object.keys(evidence).length > 0 ? evidence : undefined
}

/** 构造 `MQG_STATE_CORRUPT` 错误（带 `code`，便于调用方按错误类分支）。 */
export function stateCorruptError(corruptAt?: number): Error {
  const detail = corruptAt === undefined ? '' : `（首个损坏行：${corruptAt}）`
  const error = new Error(
    `${STATE_CORRUPT_CODE}: state.jsonl 存在中间损坏${detail}；依赖能力状态的判定必须停用`,
  ) as Error & { code?: string }
  error.code = STATE_CORRUPT_CODE
  return error
}

/**
 * 结果说明：`#decide` 只回答"要不要转移、原因是什么"，
 * 副作用（清基准、建待办、记降级证据）集中在 `#enter`。
 */
interface Decision {
  to: MqgState
  reason: string
}

/**
 * 能力状态机。
 *
 * 写入是"单实例内 Promise 串行 + 跨进程 `withFileLock`"（都由 `JsonlFile` 提供），
 * 因此同一实例的 `recordRound()` 顺序即落盘顺序。
 */
export class StateMachine {
  readonly #file: JsonlFile
  readonly #routes = new Map<string, RouteSnapshot>()
  /** 同进程写入串行链。 */
  #chain: Promise<void> = Promise.resolve()
  #writeError: unknown
  #corrupt = false
  #corruptAt: number | undefined
  #transitions = 0

  constructor(file: JsonlFile) {
    this.#file = file
  }

  /** 底层 `state.jsonl` 实例（供调用方诊断）。 */
  get file(): JsonlFile {
    return this.#file
  }

  /** 是否处于"中间损坏"状态：为 true 时不要相信任何依赖状态的判定。 */
  get corrupt(): boolean {
    return this.#corrupt
  }

  /** 首个中间损坏行号（1-based）；未损坏时 undefined。 */
  get corruptAt(): number | undefined {
    return this.#corruptAt
  }

  /**
   * 打开并重放 `state.jsonl`：修复尾部半行、扫描中间损坏、按快照重建每条路由。
   *
   * 重放以**快照为准**（快照是完整状态），转移记录计数后只用于：
   * - `stats().transitions` 统计；
   * - 兜底：若某路由只有转移记录却没有快照（手写或半写文件），用最后一次转移的 `to`
   *   合成最小快照，**绝不**把该路由当 UNKNOWN 继续。
   */
  async load(options: { fileAlreadyOpened?: boolean } = {}): Promise<StateMachineLoadResult> {
    const opened = options.fileAlreadyOpened === true ? undefined : await this.#file.open()
    const read = await this.#file.readAll()
    const corruptAt = read.corruptAt ?? opened?.corruptAt
    this.#corrupt = corruptAt !== undefined
    this.#corruptAt = corruptAt
    this.#routes.clear()
    this.#transitions = 0
    const lastTransition = new Map<string, { to: MqgState; reason: string; t: number }>()
    let transitions = 0
    for (const record of read.records) {
      if (!isRecord(record)) continue
      if (record.kind === 'route-snapshot') {
        const snapshot = snapshotFromRecord(record)
        if (snapshot !== undefined) this.#routes.set(snapshot.routeKey, snapshot)
        continue
      }
      if (record.kind !== 'transition') continue
      transitions += 1
      const routeKey = record.routeKey
      if (typeof routeKey !== 'string' || routeKey.length === 0) continue
      const to = record.to
      if (!isMqgState(to)) continue
      lastTransition.set(routeKey, {
        to,
        reason: typeof record.reason === 'string' ? record.reason : '',
        t: numberOr(record.t, 0),
      })
    }
    for (const [routeKey, last] of lastTransition) {
      if (this.#routes.has(routeKey)) continue
      this.#routes.set(routeKey, {
        kind: 'route-snapshot',
        v: 1,
        t: last.t,
        routeKey,
        provider: '',
        model: '',
        reasoningEffort: '',
        state: last.to,
        passStreak: 0,
        failStreak: 0,
        modelSignalActive: last.reason === 'MODEL_SIGNAL',
        rounds: [],
      })
    }
    this.#transitions = transitions
    const result: StateMachineLoadResult = { routes: this.#routes.size, repairs: opened?.repairs.length ?? 0 }
    if (corruptAt !== undefined) result.corruptAt = corruptAt
    return result
  }

  /** 取一条路由的快照副本；未知路由返回 undefined。 */
  route(routeKey: string): RouteSnapshot | undefined {
    const snapshot = this.#routes.get(routeKey)
    return snapshot === undefined ? undefined : cloneSnapshot(snapshot)
  }

  /** 全部路由快照副本（含未解除降级的旧路由）。 */
  routes(): RouteSnapshot[] {
    return [...this.#routes.values()].map((snapshot) => cloneSnapshot(snapshot))
  }

  /**
   * 记录一轮探针结论，同步更新内存并返回可能发生的转移。
   *
   * 语义（SPEC §三）：
   * - `TECHNICAL_FAILURE` 只进审计（`rounds`），不动状态、不动 streak；
   * - `INCONCLUSIVE` 清空两个 streak，但不改变状态；
   * - PASS/FAIL streak 互为清零；
   * - 只有 L1（`level === 1`）的 PASS 才能建立/刷新能力基准，也只有连续两轮 L1 PASS
   *   才能把 SUSPECT/RECOVERING 判回 HEALTHY。
   */
  recordRound(input: RoundInput): StateTransition | undefined {
    const route = this.#ensure(input)
    route.rounds.push({ at: input.now, level: input.level, verdict: input.verdict })
    if (route.rounds.length > MAX_ROUNDS_PER_ROUTE) {
      route.rounds.splice(0, route.rounds.length - MAX_ROUNDS_PER_ROUTE)
    }
    const from = route.state
    const technical = input.verdict === 'TECHNICAL_FAILURE'
    if (!technical) {
      if (input.verdict === 'PASS') {
        route.failStreak = 0
        if (input.level === 1) {
          route.passStreak += 1
          route.lastBaselineAt = input.now
        }
      } else if (input.verdict === 'FAIL') {
        route.passStreak = 0
        route.failStreak += 1
      } else {
        // INCONCLUSIVE：两边都清（1/2 对既不能作通过证据，也不能作能力失败证据）。
        route.passStreak = 0
        route.failStreak = 0
      }
    }
    const evidence = evidenceOf(input)
    const decision = technical ? undefined : this.#decide(route, input)
    let transition: StateTransition | undefined
    if (decision !== undefined) {
      // 降级证据只补不覆盖：RECOVERING 复核失败时保留最初的降级依据。
      if (decision.to === 'DEGRADED' && route.degradedEvidence === undefined) {
        route.degradedEvidence = evidence
      }
      this.#enter(route, decision.to, decision.reason, input.now)
      transition = this.#emit(route, from, decision.to, decision.reason, input.now, input.level, evidence)
    }
    this.#persistSnapshot(route, input.now)
    return transition
  }

  /**
   * 收到有效 `MODEL_SIGNAL`。
   *
   * 只有 UNKNOWN/HEALTHY 会被推到 SUSPECT；SUSPECT/DEGRADED/RECOVERING 保持原状
   * （信号不能解除已有降级记录，也不能把 RECOVERING 复核"跳"过去），只更新信号标志。
   */
  recordModelSignal(input: ModelSignalInput): StateTransition | undefined {
    const route = this.#ensure(input)
    const from = route.state
    route.modelSignalActive = true
    // V0.3：把"哪条规则、哪个可比分组、什么时候"记下来，恢复判定才有依据。
    const trigger = input.trigger ?? 'MODEL_SIGNAL'
    const rule =
      input.rule ??
      (trigger === 'REASONING_LOW' || trigger === 'REASONING_HIGH' ? 'REASONING' : 'TRUNCATION')
    const context: ModelSignalContext = {
      rule,
      trigger,
      groupKey: input.groupKey ?? '',
      at: input.now,
    }
    if (input.source !== undefined) context.source = input.source
    if (input.measurementVersion !== undefined && Number.isFinite(input.measurementVersion)) {
      context.measurementVersion = Math.trunc(input.measurementVersion)
    }
    route.modelSignal = context
    /*
     * 恢复必须从"这条信号之后"重新数两轮 L1 PASS：信号之前累积的 streak 不能算数，
     * 否则一条刚发生的 L0 信号会被上一轮的 PASS 立刻"抵消"掉。
     */
    route.passStreak = 0
    route.failStreak = 0
    let transition: StateTransition | undefined
    if (from === 'UNKNOWN' || from === 'HEALTHY') {
      this.#enter(route, 'SUSPECT', 'MODEL_SIGNAL', input.now)
      transition = this.#emit(route, from, 'SUSPECT', 'MODEL_SIGNAL', input.now)
    }
    this.#persistSnapshot(route, input.now)
    return transition
  }

  /**
   * 基准到期检查（可周期调用）：UNKNOWN/HEALTHY/SUSPECT 的 `lastBaselineAt` 超过 30 天
   * 就回到 UNKNOWN。
   *
   * DEGRADED/RECOVERING **不适用**：基准到期既不能解除降级，也不能把"复核未完成"当成
   * 恢复成功（规格 §三补充规则）。
   */
  expireBaselines(now: number): StateTransition[] {
    const transitions: StateTransition[] = []
    for (const route of this.#routes.values()) {
      const from = route.state
      if (from !== 'HEALTHY' && from !== 'SUSPECT') continue
      if (route.lastBaselineAt === undefined) continue
      if (now - route.lastBaselineAt <= BASELINE_TTL_MS) continue
      this.#enter(route, 'UNKNOWN', 'BASELINE_EXPIRED', now)
      transitions.push(this.#emit(route, from, 'UNKNOWN', 'BASELINE_EXPIRED', now))
      this.#persistSnapshot(route, now)
    }
    return transitions
  }

  /** 门禁开关：只有 DEGRADED 激活；SUSPECT/RECOVERING 都暂停。 */
  gateActive(routeKey: string): boolean {
    return this.#routes.get(routeKey)?.state === 'DEGRADED'
  }

  /**
   * 待办 L2 过期清理（48 小时）。
   *
   * 过期只清掉"待办"本身并留一条审计型转移记录（`from === to`、`reason` 为
   * `L2_PENDING_EXPIRED`）：过期**不能**凭空制造降级证据（那要 L2/L3 的配对结论），
   * 也不能把 SUSPECT 悄悄当成 HEALTHY。
   */
  expirePendingL2(now: number): StateTransition[] {
    const transitions: StateTransition[] = []
    for (const route of this.#routes.values()) {
      const pending = route.pendingL2
      if (pending === undefined) continue
      if (now < pending.expiresAt) continue
      route.pendingL2 = undefined
      const state = route.state
      transitions.push(this.#emit(route, state, state, 'L2_PENDING_EXPIRED', now))
      this.#persistSnapshot(route, now)
    }
    return transitions
  }

  /** 等待本实例排队的落盘完成；中间损坏直接抛 `MQG_STATE_CORRUPT`。 */
  async flush(): Promise<void> {
    if (this.#corrupt) throw stateCorruptError(this.#corruptAt)
    for (;;) {
      const current = this.#chain
      await current
      if (current === this.#chain) break
    }
    if (this.#writeError !== undefined) {
      const error = this.#writeError
      this.#writeError = undefined
      throw error
    }
  }

  /** 统计（供 `/mqg status`）。 */
  stats(): StateMachineStats {
    const byState: Record<MqgState, number> = { UNKNOWN: 0, HEALTHY: 0, SUSPECT: 0, DEGRADED: 0, RECOVERING: 0 }
    let pendingL2 = 0
    for (const route of this.#routes.values()) {
      byState[route.state] += 1
      if (route.pendingL2 !== undefined) pendingL2 += 1
    }
    return { routes: this.#routes.size, byState, transitions: this.#transitions, pendingL2 }
  }

  /** 取（或建）一条路由的内存快照；新路由始于 UNKNOWN。 */
  #ensure(input: RouteMeta): RouteSnapshot {
    const existing = this.#routes.get(input.routeKey)
    if (existing !== undefined) {
      // 元信息跟随最新一轮（模型/effort 可能换过），状态与证据保留。
      existing.provider = input.provider
      existing.model = input.model
      existing.reasoningEffort = input.reasoningEffort
      return existing
    }
    const created: RouteSnapshot = {
      kind: 'route-snapshot',
      v: 1,
      t: 0,
      routeKey: input.routeKey,
      provider: input.provider,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      state: 'UNKNOWN',
      passStreak: 0,
      failStreak: 0,
      modelSignalActive: false,
      rounds: [],
    }
    this.#routes.set(input.routeKey, created)
    return created
  }

  /** 转移判定（纯决策 + 少量"当前阶段"的基准清理）。 */
  #decide(route: RouteSnapshot, input: RoundInput): Decision | undefined {
    if (input.baselineComparable === false) {
      // 换路/换配置：可比阶段回到 UNKNOWN 并要求重新建立基准；
      // DEGRADED/RECOVERING 不因配置变化解除降级记录。
      if (route.state === 'HEALTHY' || route.state === 'SUSPECT') {
        return { to: 'UNKNOWN', reason: 'CONFIG_INCOMPARABLE' }
      }
      if (route.state === 'UNKNOWN') route.lastBaselineAt = undefined
      return undefined
    }
    const verdict = input.verdict
    switch (route.state) {
      case 'UNKNOWN':
        // 首轮有效 L1 PASS 建立本地初始能力基准。
        if (verdict === 'PASS' && input.level === 1) return { to: 'HEALTHY', reason: 'L1_PASS_BASELINE' }
        if (verdict === 'FAIL') return { to: 'SUSPECT', reason: 'L1_FAIL' }
        return undefined
      case 'HEALTHY':
        if (verdict === 'FAIL') return { to: 'SUSPECT', reason: 'L1_FAIL' }
        return undefined
      case 'SUSPECT': {
        // L2/L3 全部配对有效且达到确认标准（结论由调用方给）。
        if (input.confirmed === true && input.level >= 2) {
          return { to: 'DEGRADED', reason: input.level === 3 ? 'L3_CONFIRMED' : 'L2_CONFIRMED' }
        }
        /*
         * 连续两轮有效 L1 PASS 的恢复（V0.3）：
         * - 有待清除的 L0 信号 → 必须由调用方证明"同一路由/规则/可比分组的新鲜
         *   NORMAL 证据"已经出现（`l0SignalCleared === true`）；
         * - 只是 L1 失败进入的 SUSPECT（没有待清除 L0 信号）→ 不需要构造
         *   `l0SignalCleared`，两轮 L1 PASS 即可恢复。
         * 无关分组的 NORMAL、旧证据、INCONCLUSIVE 都不能清除信号。
         */
        const l0Pending = route.modelSignalActive
        const l0Cleared = l0Pending ? input.l0SignalCleared === true : true
        if (verdict === 'PASS' && input.level === 1 && route.passStreak >= 2 && l0Cleared) {
          return { to: 'HEALTHY', reason: 'L1_PASS_X2' }
        }
        return undefined
      }
      case 'DEGRADED':
        // 用户授权的 L3 恢复轮满足恢复标准。
        if (input.recoveryMet === true && input.level === 3 && verdict === 'PASS') {
          return { to: 'RECOVERING', reason: 'L3_RECOVERY_AUTHORIZED' }
        }
        return undefined
      case 'RECOVERING':
        if (verdict === 'FAIL') return { to: 'DEGRADED', reason: 'L1_FAIL_RECOVERY' }
        if (verdict === 'PASS' && input.level === 1 && route.passStreak >= 2) {
          return { to: 'HEALTHY', reason: 'RECOVERY_L1_X2' }
        }
        return undefined
      default:
        return undefined
    }
  }

  /** 进入目标状态的副作用（建档/清基准/建待办/保留证据）。 */
  #enter(route: RouteSnapshot, to: MqgState, reason: string, now: number): void {
    route.state = to
    switch (to) {
      case 'HEALTHY':
        // 只有走完恢复流程才会到这里：这时才允许解除降级记录。
        route.degradedAt = undefined
        route.degradedEvidence = undefined
        route.recoveringSince = undefined
        route.pendingL2 = undefined
        route.modelSignalActive = false
        route.modelSignal = undefined
        break
      case 'SUSPECT':
        if (reason === 'MODEL_SIGNAL') {
          route.modelSignalActive = true
          // 同 recordModelSignal：恢复从信号之后重新计数（见那里的注释）。
          route.passStreak = 0
          route.failStreak = 0
        }
        route.recoveringSince = undefined
        if (route.pendingL2 === undefined) {
          route.pendingL2 = {
            createdAt: now,
            expiresAt: now + PENDING_L2_TTL_MS,
            evidenceRef: `state@${now}`,
          }
        }
        break
      case 'DEGRADED':
        route.degradedAt = route.degradedAt ?? now
        route.recoveringSince = undefined
        // L2/L3 已出结论，待办不再需要。
        route.pendingL2 = undefined
        break
      case 'RECOVERING':
        route.recoveringSince = now
        // 复核要重新数两个 L1 PASS。
        route.passStreak = 0
        route.failStreak = 0
        break
      case 'UNKNOWN':
        route.lastBaselineAt = undefined
        route.pendingL2 = undefined
        route.recoveringSince = undefined
        route.modelSignalActive = false
        break
    }
  }

  /** 生成并排队一条转移记录。 */
  #emit(
    route: RouteSnapshot,
    from: MqgState,
    to: MqgState,
    reason: string,
    now: number,
    level?: ProbeRoundLevel,
    evidence?: TransitionEvidence,
  ): StateTransition {
    const transition: StateTransition = {
      kind: 'transition',
      v: 1,
      t: now,
      routeKey: route.routeKey,
      from,
      to,
      reason,
    }
    if (level !== undefined) transition.level = level
    if (evidence !== undefined) transition.evidence = evidence
    this.#transitions += 1
    this.#enqueue(transition)
    return transition
  }

  /** 把当前快照排队写入 `state.jsonl`（损坏态下只更新内存、不写盘）。 */
  #persistSnapshot(route: RouteSnapshot, now: number): void {
    route.t = now
    if (this.#corrupt) return
    const record: RouteSnapshot = {
      kind: 'route-snapshot',
      v: 1,
      t: now,
      routeKey: route.routeKey,
      provider: route.provider,
      model: route.model,
      reasoningEffort: route.reasoningEffort,
      state: route.state,
      passStreak: route.passStreak,
      failStreak: route.failStreak,
      lastBaselineAt: route.lastBaselineAt,
      degradedAt: route.degradedAt,
      degradedEvidence: route.degradedEvidence,
      recoveringSince: route.recoveringSince,
      modelSignalActive: route.modelSignalActive,
      ...(route.modelSignal === undefined ? {} : { modelSignal: route.modelSignal }),
      pendingL2: route.pendingL2,
      rounds: route.rounds.map((round) => ({ ...round })),
    }
    this.#enqueue(record)
  }

  /** 排进同进程写入链；单条写失败被记住，由下一次 `flush()` 抛出。 */
  #enqueue(record: unknown): void {
    if (this.#corrupt) return
    this.#chain = this.#chain
      .then(() => this.#file.append(record))
      .catch((error: unknown) => {
        this.#writeError = error
      })
  }
}
