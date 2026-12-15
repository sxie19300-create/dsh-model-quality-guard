/**
 * 轮次调度（Step 6 / SPEC-STEP6 §3）。
 *
 * 把 `probe.ts` 的 `buildRound` / `runRound`、`statemachine.ts` 的状态机、`ledger.ts` 的
 * 预算账本串成一条**可测**的编排：预留 → 发轮次 → 逐 attempt 结算 → 状态转移 → 审计。
 *
 * 本模块**不 import** 上述任何模块（依赖全部注入），因此：
 * - 测试可以全部用假依赖，永远不会发真实请求；
 * - 主代理接线时只需把真实实例按 `SchedulerDeps` 传进来。
 *
 * 三条安全约束（规格硬要求）：
 * 1. **不能保守预留时不发请求**：最坏费用算不出来（`Infinity`）或 Go 额度占用未知 → 不发；
 * 2. **任何异常都不外泄**：抛错 → 尽力 `releaseRound` → 返回 `failed`，绝不让异常冒到命令
 *    处理器外；
 * 3. **审计只写统计与标签**：不写题面、不写答卷（`rawOutput` 永远不离开 transport 内存）。
 */

import { comparabilityOf, worstCaseOfficialCostUSD } from './transport.ts'
import type { PriceConfig, ProbeRouteConfig, ProbeTransport } from './transport.ts'

/** 探针等级。 */
export type ProbeLevel = 1 | 2 | 3

/** 一轮的结论（与 `statemachine.ts` 的 `RoundVerdict` 同形）。 */
export type RoundVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'TECHNICAL_FAILURE'

/** 各等级一轮的最坏请求规划（SPEC §3.2 步骤 4）。 */
export interface LevelPlan {
  /** Go + 官方合计网络尝试数（= 账本预留的 attempt 槽位数）。 */
  networkAttempts: number
  officialRequests: number
  goRequests: number
}

/**
 * 等级 → 请求规划。
 *
 * `goRequests + officialRequests === networkAttempts`，因此账本预留的每个 attempt 槽位
 * 都能被结算到（L1 2+0=2、L2 6+6=12、L3 12+12=24）。
 */
export const LEVEL_PLAN: Readonly<Record<ProbeLevel, LevelPlan>> = {
  1: { networkAttempts: 2, officialRequests: 0, goRequests: 2 },
  2: { networkAttempts: 12, officialRequests: 6, goRequests: 6 },
  3: { networkAttempts: 24, officialRequests: 12, goRequests: 12 },
}

/** 探针统计（与 `probe.ts` 的 `PairStats` 同形；`p` 是二项检验 p 值）。 */
export interface ProbeRoundStats {
  n: number
  validPairs: number
  b: number
  c: number
  delta: number
  p: number
  officialCorrectCount: number
}

/** `probe.ts` 的 `RunRoundResult` 形状（本模块只依赖这些字段）。 */
export interface RunProbeRoundOutput {
  level: ProbeLevel
  bankVersion: number
  seed: number
  l1Verdict?: RoundVerdict
  outcomes: unknown[]
  stats?: ProbeRoundStats
  confirmation?: { verdict: 'CONFIRMED' | 'NOT_CONFIRMED' | 'INCONCLUSIVE'; reasons: string[] }
  recovery?: { met: boolean; reasons: string[] }
  scoring: unknown[]
  requestsSent: { go: number; official: number }
  technicalFailures: number
}

/** 调度依赖（全部注入，见 SPEC §3.1）。 */
export interface SchedulerDeps {
  /** 发一轮探针（通常是 `probe.ts` 的 `runRound` 绑定）。 */
  runProbeRound(input: {
    level: ProbeLevel
    round: unknown
    transport: ProbeTransport
    limits: { maxInputTokens: number; maxOutputTokens: number }
  }): Promise<RunProbeRoundOutput>
  buildRound(input: { level: ProbeLevel; seed: number }): unknown
  transport: ProbeTransport
  /** 预算账本（本机 `ledger.ts` 的形状）。 */
  budget: {
    reserve(input: unknown): Promise<{ ok: boolean; reason?: string; detail?: string }>
    /**
     * 逐 attempt 结算。
     *
     * 本模块**不解读**结算结果（只关心"是否已记账"），因此这里放宽到"只要可能带
     * `duplicate`/`ok`/`reason`"即可——真实 `ledger.ts` 的 `SettleResult` 既有成功变体
     * （`{ok:true, duplicate:false, …}`）也有失败变体（`{ok:false, reason, detail}`），
     * 只有放宽才能直接接线。
     */
    settle(input: unknown): Promise<{ duplicate?: boolean; ok?: boolean; reason?: string; windowShifted?: boolean }>
    releaseRound(input: { roundId: string; now: number; reason: string }): Promise<{ released: boolean }>
  }
  /**
   * 状态机（本机 `statemachine.ts` 的形状）。
   *
   * - `corrupt` 是可选的结构化标记：真实 `StateMachine` 的 `corrupt` getter 直接满足它；
   *   为 `true` 时本轮直接 `CORRUPT_STATE`（能力状态不可信，不做任何主动请求）。
   * - `route()` 只用于**只读探测**：它抛错同样视为状态损坏。
   */
  state: {
    recordRound(input: unknown): unknown
    route(routeKey: string): { state: string } | undefined
    /** 真正把状态快照写盘；写失败必须可被调度层看见，不能只改内存。 */
    flush?(): Promise<void>
    corrupt?: boolean
  }
  /** 审计落盘（由 index 接到有界队列）。 */
  emitAudit(record: Record<string, unknown>): void
  /** 配置。 */
  config: SchedulerConfig
  now?: () => number
  /**
   * 恢复判定（V0.3）：从**真实调度入口**把 L0 信号的清除结论交给状态机。
   *
   * - 返回 `undefined`：该路由当前没有待清除的 L0 信号（例如只是因为 L1 失败进入
   *   SUSPECT），状态机不得据此要求 `l0SignalCleared`。
   * - 返回 `true` / `false`：本次 L1 轮次前后是否存在"同一路由、对应规则、可比分组
   *   的新鲜 NORMAL 证据"。
   *
   * 只有这里显式返回 `true`，`SUSPECT → HEALTHY` 才有可能发生（见 statemachine）。
   */
  l0SignalClearedFor?: (input: { routeKey: string; now: number }) => boolean | undefined
}

/** 调度配置（`SchedulerConfig` 的字段全部来自用户显式声明或 profile）。 */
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
  /**
   * 被测路由的 routeKey。
   *
   * `routeKey` 由 `redact.ts` 的 HMAC 派生（`observe.ts` / `index.ts` 的
   * `#routeKeyOf`），本模块不能自行计算（不持有 hashKey、也不 import 脱敏模块），
   * 因此由主代理算出后传入。缺省时退化为确定性的占位键
   * `mqg:<provider>:<model>:<effort>`，**只适合演练/测试**（生产必须传真实键，否则
   * 状态机记录会与观察器统计的键对不上）。
   */
  routeKey?: string
}

/** 跳过原因。 */
export type SkipReason =
  | 'AUDIT_DISABLED'
  | 'ROUTE_NOT_COMPARABLE'
  | 'COST_UNCOMPUTABLE'
  | 'BUDGET_DENIED'
  | 'L3_REQUIRES_CONFIRMATION'
  | 'CORRUPT_STATE'

/** `checkLevel()` 的结果。 */
export type CheckOutcome =
  | { kind: 'skipped'; reason: SkipReason; detail: string }
  | { kind: 'completed'; level: ProbeLevel; roundId: string; result: RunProbeRoundOutput; transition?: unknown }
  | { kind: 'failed'; level: ProbeLevel; roundId: string; reason: string; detail: string }

/** 每日首启判定状态（调用方持有并持久化）。 */
export interface DailyTriggerState {
  lastAutoL1DayKey?: string
}

/** 默认的 routeKey 占位前缀（生产必须传真实 routeKey）。 */
const FALLBACK_ROUTE_KEY_PREFIX = 'mqg'

/** 一轮的最坏情况（与 `ledger.ts` 的 `WorstCase` 同形）。 */
interface WorstCasePlan {
  networkAttempts: number
  officialRequests: number
  goRequests: number
  officialCostUSD: number
  goAllowancePercent: number
}

/** 规范化 reasoning 档位（`undefined`/空串 → `'default'`，与观察器键约定一致）。 */
function normalizeEffort(effort: string | undefined): string {
  return effort !== undefined && effort.length > 0 ? effort : 'default'
}

/** 确定性占位 routeKey（仅供演练；生产必须传 `config.routeKey`）。 */
export function fallbackRouteKey(route: ProbeRouteConfig): string {
  return `${FALLBACK_ROUTE_KEY_PREFIX}:${route.provider}:${route.model}:${normalizeEffort(route.reasoningEffort)}`
}

/** 实际生效的 routeKey。 */
function resolveRouteKey(config: SchedulerConfig): string {
  const explicit = config.routeKey
  if (explicit !== undefined && explicit.length > 0) return explicit
  return fallbackRouteKey(config.go)
}

/** 只接受有限非负数字（防止假/坏结果导致死循环或 NaN 污染）。 */
function countOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** 美元文本（`Infinity` 明确写成"不可计算"，避免被误读成 0）。 */
function usdText(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(6)} USD` : 'Infinity（单价未配置）'
}

/** 错误类名（**不读** `error.message`）。 */
function errorClassName(error: unknown): string {
  if (error instanceof Error) {
    const name = error.constructor?.name
    return typeof name === 'string' && name.length > 0 ? name : 'Error'
  }
  return typeof error === 'object' && error !== null ? 'Unknown' : 'unknown'
}

/**
 * 从 roundId 派生可复现的种子（FNV-1a → `[0, 2^31)`）。
 *
 * 好处：审计里只存 `roundId` 与 `seed` 就能重放同一轮题目（题库版本相同前提下），
 * 调用方无需额外维护种子状态。
 */
function deriveSeed(roundId: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < roundId.length; index += 1) {
    hash ^= roundId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % 2 ** 31
}

/** 进程内递增序号，保证同毫秒内生成的 roundId 不撞（撞了会被账本判 ALREADY_RESERVED）。 */
let roundSeq = 0

/** 缺省 roundId：`mqg-<level>-<now36>-<seq36>`（幂等键，调用方通常显式传入）。 */
function defaultRoundId(level: ProbeLevel, now: number): string {
  roundSeq += 1
  return `mqg-${level}-${now.toString(36)}-${roundSeq.toString(36)}`
}

/** 计算最坏情况（纯函数，不做任何 I/O）。 */
function planWorstCase(config: SchedulerConfig, level: ProbeLevel): WorstCasePlan {
  const plan = LEVEL_PLAN[level]
  return {
    networkAttempts: plan.networkAttempts,
    officialRequests: plan.officialRequests,
    goRequests: plan.goRequests,
    officialCostUSD: worstCaseOfficialCostUSD(
      plan.officialRequests,
      config.maxProbeInputTokens,
      config.maxProbeOutputTokens,
      config.price,
    ),
    goAllowancePercent: config.goRoundAllowancePercent,
  }
}

/** 只读探测状态是否损坏：显式标记或 `route()` 抛错都算。 */
function detectStateCorruption(deps: SchedulerDeps, routeKey: string): boolean {
  if (deps.state.corrupt === true) return true
  try {
    deps.state.route(routeKey)
    return false
  } catch {
    return true
  }
}

/** 只挑统计字段（审计白名单：绝不整包写入 `result`）。 */
function pickStats(stats: ProbeRoundStats): Record<string, number> {
  const picked: Record<string, number> = {}
  const keys: (keyof ProbeRoundStats)[] = [
    'n',
    'validPairs',
    'b',
    'c',
    'delta',
    'p',
    'officialCorrectCount',
  ]
  for (const key of keys) {
    const value = stats[key]
    if (typeof value === 'number' && Number.isFinite(value)) picked[key] = value
  }
  return picked
}

/** 只挑标签字段（`reasons` 是稳定机器可读串，允许落盘）。 */
function pickLabels(value: { reasons?: unknown } | undefined): { reasons: string[] } | undefined {
  if (value === undefined) return undefined
  const reasons = Array.isArray(value.reasons) ? value.reasons.filter((item): item is string => typeof item === 'string') : []
  return { reasons }
}

/** 构造跳过结果。 */
function skipped(reason: SkipReason, detail: string): CheckOutcome {
  return { kind: 'skipped', reason, detail }
}

/**
 * 执行一个等级的检查/探针轮次。
 *
 * 判定顺序严格按 SPEC §3.2（顺序会影响 skip reason 断言）：
 *
 * 1. L3 未二次确认 → `L3_REQUIRES_CONFIRMATION`
 * 2. 真实主动审计未开启 → `AUDIT_DISABLED`
 * 3. L2/L3 两侧路由不可比 → `ROUTE_NOT_COMPARABLE`（L1 只有 Go 侧，不检查）
 * 4. 状态损坏 → `CORRUPT_STATE`（规格判定表未给此原因排位，故放在已排位原因之后、
 *    任何副作用之前；语义是"能力状态不可信，不做主动请求"）
 * 5. 最坏费用/Go 额度占用不可计算 → `COST_UNCOMPUTABLE`
 * 6. 预留失败 → `BUDGET_DENIED`
 * 7. 发轮次（不重试）
 * 8. 逐 attempt 结算
 * 9. 状态转移 + 审计
 * 10. 返回 `completed`
 */
export async function checkLevel(input: {
  deps: SchedulerDeps
  level: ProbeLevel
  /** L3 的二次确认标记（`/mqg check 3 confirm`）。 */
  confirmed?: boolean
  /** 幂等键；缺省由调用方生成。 */
  roundId?: string
}): Promise<CheckOutcome> {
  const { deps, level } = input
  const config = deps.config
  const clock = deps.now ?? Date.now
  const now = clock()
  const roundId = input.roundId !== undefined && input.roundId.length > 0 ? input.roundId : defaultRoundId(level, now)
  const plan = LEVEL_PLAN[level]
  const worstCase = planWorstCase(config, level)
  const routeKey = resolveRouteKey(config)
  /** 是否已进入可能产生网络请求的阶段；一旦为 true，异常时不能释放 held。 */
  let dispatchStarted = false

  try {
    // 1. L3 必须显式二次确认（把将发生的请求数与最坏费用摆给用户看）。
    if (level === 3 && input.confirmed !== true) {
      return skipped(
        'L3_REQUIRES_CONFIRMATION',
        `L3 是恢复轮，必须显式二次确认：/mqg check 3 confirm。确认后将发出 ${plan.networkAttempts} 次请求` +
          `（Go ${plan.goRequests} + 官方 ${plan.officialRequests}），官方侧最坏费用 ${usdText(worstCase.officialCostUSD)}。`,
      )
    }

    // 2. 真实主动审计默认关闭。
    if (config.activeAuditEnabled !== true) {
      return skipped(
        'AUDIT_DISABLED',
        '真实主动审计未开启（config.activeAuditEnabled !== true）；默认只做被动观察，不发任何探针请求。',
      )
    }

    // 3. L2/L3 需要两侧可比才谈得上对照；L1 只有 Go 侧，不需要比对。
    if (level !== 1) {
      const comparability = comparabilityOf(config.go, config.official)
      if (!comparability.comparable) {
        return skipped(
          'ROUTE_NOT_COMPARABLE',
          `两侧路由不可比：${comparability.reason}` +
            `（go=${config.go.provider}/${config.go.model}/${normalizeEffort(config.go.reasoningEffort)}，` +
            `official=${config.official.provider}/${config.official.model}/${normalizeEffort(config.official.reasoningEffort)}）。` +
            '无法证明可比时只能给 INCONCLUSIVE，因此不发请求。',
        )
      }
    }

    // 4. 状态损坏：能力状态不可信，不做主动请求。
    if (detectStateCorruption(deps, routeKey)) {
      return skipped('CORRUPT_STATE', '状态文件存在中间损坏，能力状态不可信；本轮不发请求（先修复 state.jsonl）。')
    }

    // 5. 能不能保守预留？算不出来就不发。
    if (worstCase.officialRequests > 0 && !Number.isFinite(worstCase.officialCostUSD)) {
      return skipped(
        'COST_UNCOMPUTABLE',
        '官方侧最坏费用不可计算：请显式配置 officialInputUSDPerMTok 与 officialOutputUSDPerMTok（均需 > 0）；' +
          '本机没有货币费率接口，零单价不能被当作"免费"。',
      )
    }
    if (worstCase.goRequests > 0 && !(config.goRoundAllowancePercent > 0)) {
      return skipped(
        'COST_UNCOMPUTABLE',
        `Go 侧额度占用未知：请显式配置 goRoundAllowancePercent > 0（当前 ${String(config.goRoundAllowancePercent)}；` +
          `goRemainingPercent=${String(config.goRemainingPercent)}）；额度占用为 0 无法证明不会动用额外用量。`,
      )
    }

    // 6. 整轮最坏情况原子预留。
    const reserved = await deps.budget.reserve({ roundId, level, now, worstCase })
    if (reserved.ok !== true) {
      const reason = reserved.reason ?? 'UNKNOWN'
      const detail = reserved.detail !== undefined && reserved.detail.length > 0 ? `：${reserved.detail}` : ''
      return skipped('BUDGET_DENIED', `预算拒绝（${reason}）${detail}`)
    }

    // 7. 发轮次：本轮不重试（重试策略属于调用方）。
    const seed = deriveSeed(roundId)
    const round = deps.buildRound({ level, seed })
    // 从这里开始会有真实分发：之后任何异常都不再释放 held（发没发出不可证明）。
    dispatchStarted = true
    const result = await deps.runProbeRound({
      level,
      round,
      transport: deps.transport,
      limits: { maxInputTokens: config.maxProbeInputTokens, maxOutputTokens: config.maxProbeOutputTokens },
    })

    // 8. 逐 attempt 结算：Go 侧先发（i 从 0 开始），官方侧随后。
    //
    // attemptId 必须与 `ledger.ts#/#buildReservation` 预留时的约定一致：
    // 账本按 `${roundId}#${index + 1}` 编号（1-based），因此这里也是 1-based。
    // 用 0-based 会让每次 settle 落到"预留时没规划到的 attemptId"分支：金额记 0，
    // 而真正预留的槽位永远停在 held，导致整轮最坏金额被长期占用、后续轮次被拒。
    const goSent = countOrZero(result.requestsSent.go)
    const officialSent = countOrZero(result.requestsSent.official)
    let windowShifted = false
    const settleAttempt = async (attemptId: string): Promise<void> => {
      // 用结算当下的实时时钟：跨午夜后仍按原预留窗口记账，并让 windowShifted 暴露。
      const settled = await deps.budget.settle({
        roundId,
        attemptId,
        now: clock(),
        actual: { status: 'unknown' },
      })
      if (settled !== undefined && settled.ok === false) {
        throw new Error(`SETTLE_FAILED:${settled.reason ?? 'UNKNOWN'}`)
      }
      if (settled?.windowShifted === true) windowShifted = true
    }
    for (let index = 0; index < goSent; index += 1) {
      await settleAttempt(`${roundId}#${index + 1}`)
    }
    for (let index = 0; index < officialSent; index += 1) {
      await settleAttempt(`${roundId}#${goSent + index + 1}`)
    }
    // 正常返回的轮次里，未计入 requestsSent 的槽位可以证明未发出：释放 held。
    // unknown 不会被 releaseRound 释放，保守占用保持原样。
    try {
      await deps.budget.releaseRound({ roundId, now: clock(), reason: 'UNUSED_ATTEMPTS_AFTER_ROUND' })
    } catch {
      // 释放失败只会让 held 继续出现在 unsettledReservations；不伪造本轮结论为成功/失败。
    }
    const finishedAt = clock()

    // 9. 状态转移：确认即能力失败（与状态机语义对齐）。
    const transitionInput: Record<string, unknown> = {
      routeKey,
      provider: config.go.provider,
      model: config.go.model,
      reasoningEffort: normalizeEffort(config.go.reasoningEffort),
      level,
      now: finishedAt,
    }
    if (level === 1) {
      transitionInput.verdict = result.l1Verdict ?? 'INCONCLUSIVE'
    } else {
      const confirmationVerdict = result.confirmation?.verdict ?? 'INCONCLUSIVE'
      if (level === 3 && result.recovery?.met === true) {
        // H1：DEGRADED → RECOVERING 要求 recoveryMet 且 verdict=PASS；
        // 恢复轮指标（b<=1）与 CONFIRMED（Δ>=0.5）互斥，不能把恢复轮写成 INCONCLUSIVE。
        transitionInput.verdict = 'PASS'
        transitionInput.recoveryMet = true
      } else if (confirmationVerdict === 'CONFIRMED') {
        transitionInput.verdict = 'FAIL'
        transitionInput.confirmed = true
      } else {
        transitionInput.verdict = 'INCONCLUSIVE'
      }
    }
    const stats = result.stats
    if (stats !== undefined) {
      // 只转交计数类证据：`b`/`c`/`n` 与状态机的证据语义一致；`p` 在状态机里是
      // "无法归类的题数"，而探针统计的 `p` 是二项检验 p 值，语义不同，故不转交。
      if (typeof stats.b === 'number' && Number.isFinite(stats.b)) transitionInput.b = stats.b
      if (typeof stats.c === 'number' && Number.isFinite(stats.c)) transitionInput.c = stats.c
      if (typeof stats.n === 'number' && Number.isFinite(stats.n)) transitionInput.n = stats.n
    }
    // 9. 恢复判定（V0.3）：L1 轮次从真实调度入口注入"L0 信号是否已被新鲜 NORMAL 清除"。
    if (level === 1 && deps.l0SignalClearedFor !== undefined) {
      const cleared = deps.l0SignalClearedFor({ routeKey, now: finishedAt })
      if (cleared !== undefined) transitionInput.l0SignalCleared = cleared
    }
    const transition = deps.state.recordRound(transitionInput)
    // 状态转移必须先真正落盘；flush 失败由外层 catch 转成 failed，不能假报 completed。
    if (deps.state.flush !== undefined) await deps.state.flush()

    // 审计：只写统计与标签，题面/答卷（rawOutput）绝不出现。
    const audit: Record<string, unknown> = {
      kind: 'probe-round',
      v: 1,
      t: finishedAt,
      roundId,
      level,
      bankVersion: result.bankVersion,
      seed: result.seed,
      requestsSent: { go: goSent, official: officialSent },
      technicalFailures: countOrZero(result.technicalFailures),
    }
    if (result.l1Verdict !== undefined) audit.l1Verdict = result.l1Verdict
    if (stats !== undefined) audit.stats = pickStats(stats)
    const confirmationLabels = pickLabels(result.confirmation)
    if (confirmationLabels !== undefined) {
      audit.confirmation = { verdict: result.confirmation?.verdict ?? 'INCONCLUSIVE', ...confirmationLabels }
    }
    const recoveryLabels = pickLabels(result.recovery)
    if (recoveryLabels !== undefined) {
      audit.recovery = { met: result.recovery?.met === true, ...recoveryLabels }
    }
    if (config.dryRun === true) audit.dryRun = true
    if (windowShifted) audit.windowShifted = true
    deps.emitAudit(audit)

    // 10. 完成。
    return { kind: 'completed', level, roundId, result, transition }
  } catch (error) {
    // 异常绝不外泄。只有**尚未进入网络阶段**时才能证明没有请求发出，才可释放；
    // 探测开始后抛错（包括结算失败/并发 worker 部分成功）一律保留 held/unknown。
    const detail = errorClassName(error)
    if (!dispatchStarted) {
      try {
        await deps.budget.releaseRound({ roundId, now, reason: `INTERNAL:${detail}` })
      } catch {
        // 释放失败不影响结论：账本里的 held 会在 unsettledReservations() 里暴露。
      }
    }
    return { kind: 'failed', level, roundId, reason: 'INTERNAL', detail }
  }
}

/**
 * 判断本次是否应该自动跑 L1（只处理"每日首启"这一条）。
 *
 * 规格：自动触发只来自首次接入/路由更新、每日首次启动会话、L0 MODEL_SIGNAL，
 * 以及失败/恢复复核。每日首启在同一额度池每天最多一次。
 *
 * 语义细节：
 * - `timeZoneOffsetMinutes` 为**东正**，缺省由 `getTimezoneOffset()` 反号推导
 *   （与 `ledger.ts#windowKeys` 一致，但不 import 它）；
 * - 返回 `should: true` 时**会把 `state.lastAutoL1DayKey` 更新为当天 dayKey**，
 *   因此同一 `state` 对象上同一天第二次调用返回 `should: false`（调用方负责持久化该状态）。
 */
export function shouldRunDailyFirstBoot(input: {
  state: DailyTriggerState
  now: number
  timeZoneOffsetMinutes?: number
}): { should: boolean; dayKey: string; reason?: 'ALREADY_RAN_TODAY' } {
  const offset =
    input.timeZoneOffsetMinutes !== undefined && Number.isFinite(input.timeZoneOffsetMinutes)
      ? input.timeZoneOffsetMinutes
      : -new Date(input.now).getTimezoneOffset()
  const dayKey = new Date(input.now + offset * 60_000).toISOString().slice(0, 10)
  if (input.state.lastAutoL1DayKey === dayKey) {
    return { should: false, dayKey, reason: 'ALREADY_RAN_TODAY' }
  }
  input.state.lastAutoL1DayKey = dayKey
  return { should: true, dayKey }
}
