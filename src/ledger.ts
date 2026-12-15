/**
 * 联合预算账本（Step 3 / SPEC §四-5）：reserve → execute → settle。
 *
 * 职责边界：**只记账，不发请求**。任何网络尝试之前，调用方先 `reserve()` 一次性预留
 * 整轮最坏情况；每个 attempt 结束再用 `settle()` 把 held 转 used（或释放）。所有记录
 * 落在 `audit.jsonl`（预算属于审计域），所以构造时要传**另一个** `JsonlFile` 实例，
 * 不能和 `StateMachine` 的 `state.jsonl` 混用。
 *
 * 关键性质：
 * - **原子性**：`reserve()` 的"读账本 → 判定 → 追加"整体在一个
 *   `JsonlFile.runExclusive()` 内完成（同进程 Promise 链 + 跨进程 `withFileLock`）。
 *   因此同进程 `Promise.all` 并发 20 个 reserve 也不会超支，跨进程同样不会。
 *   判定永远基于**锁内刚读到的文件内容**重放出的状态，而不是内存缓存。
 * - **保守占用**：只有能证明没发出去（`status:'not-sent'`）才释放；
 *   `'unknown'` 一律保留占用；崩溃后没 settle 的预留保持 held 并在
 *   `unsettledReservations()` 里报告。
 * - **Go 额度查不到**：本机无法查询 OpenCode Go 的额度窗口（Step 0 已核实），
 *   所以 `goAllowancePercent` 必须由调用方按最坏情况给。给不出（缺省/NaN/Infinity）
 *   一律 `GO_ALLOWANCE_CAP` 保守拒绝——不假装能查、也不跳过检查。
 * - **中间损坏**：`load()` 发现 `corruptAt` 后账本标记不可用，`reserve()` 直接返回
 *   `LEDGER_CORRUPT`；锁内重读时若发现新的中间损坏，同样立即进入不可用态。
 *
 * 所有类型都定义在本文件内并导出：并行的 Step 2 任务占用着 `src/types.ts`。
 */

import { parseJsonlText, tailAnchorOf, type JsonlFile, type LockedFileAccess } from './state.ts'
import type { ProbeRoundLevel } from './statemachine.ts'

/** 预算上限（SPEC §四-5）。 */
export interface BudgetLimits {
  /** L1/L2 的 Go+官方合计网络尝试上限（每日）。 */
  maxRoutineRequestsPerDay: number
  /** 探针输入 token 上限。 */
  maxProbeInputTokens: number
  /** 探针输出 token 上限。 */
  maxProbeOutputTokens: number
  /** 官方（付费）成本每日上限。 */
  maxOfficialCostPerDayUSD: number
  /** 官方（付费）成本每月上限。 */
  maxOfficialCostPerMonthUSD: number
  /** Go 审计额度每日最多占用的百分比。 */
  maxGoAuditAllowancePercent: number
  /** 预留后必须保留的 Go 额度剩余百分比。 */
  minRemainingGoAllowancePercent: number
  /** 是否允许使用订阅之外的额外用量。 */
  allowExtraUsage: boolean
  /** 是否允许付费兜底。 */
  allowPaidFallback: boolean
  /** L3 单轮最大尝试数。 */
  l3MaxAttempts: number
}

/** 默认上限（与 SPEC §四-5 一致）。 */
export const DEFAULT_BUDGET_LIMITS: BudgetLimits = {
  maxRoutineRequestsPerDay: 12,
  maxProbeInputTokens: 1500,
  maxProbeOutputTokens: 512,
  maxOfficialCostPerDayUSD: 0.05,
  maxOfficialCostPerMonthUSD: 1.0,
  maxGoAuditAllowancePercent: 1,
  minRemainingGoAllowancePercent: 20,
  allowExtraUsage: false,
  allowPaidFallback: false,
  l3MaxAttempts: 24,
}

/** 一轮的最坏情况（由调用方按等级给映射）。 */
export interface WorstCase {
  /** L1=2、L2=12、L3=24（Go+官方合计网络尝试）。 */
  networkAttempts: number
  /** 其中的官方请求数（L1=0、L2=6、L3=12 或调用方给的映射）。 */
  officialRequests: number
  /** 其中的 Go 请求数。 */
  goRequests: number
  /** 最坏计费量（美元）。无法可靠计算时传 `Infinity` 表示"不可预留"。 */
  officialCostUSD: number
  /** 本轮最坏占各受限 Go 窗口额度的百分比。查不到额度时必须如实给最坏值。 */
  goAllowancePercent: number
}

/** 单次 attempt 的结算结果。 */
export type AttemptOutcome = 'sent' | 'not-sent' | 'unknown'

/** attempt 的占用状态：held=未结算；released=被整轮释放。 */
export type AttemptHoldStatus = 'held' | AttemptOutcome | 'released'

/** 一个 attempt 的占用记录。 */
export interface AttemptHold {
  attemptId: string
  /** 该 attempt 分摊到的保守金额（= 本轮最坏成本 / 尝试数）。 */
  share: number
  status: AttemptHoldStatus
  /** 当前计入用量的金额：held/unknown 为 share，sent 为实际值（不低于 share），释放为 0。 */
  officialCostUSD: number
  inputTokens?: number
  outputTokens?: number
}

/** 一次整轮预留。 */
export interface Reservation {
  roundId: string
  level: ProbeRoundLevel
  /** 预留时算出的本地日/月键；结算按它们归属窗口（保守）。 */
  dayKey: string
  monthKey: string
  createdAt: number
  worstCase: WorstCase
  attempts: AttemptHold[]
}

/** 拒绝原因（顺序即判定顺序，见 `#decide`）。 */
export type BudgetDenyReason =
  | 'ROUTINE_DAILY_CAP'
  | 'OFFICIAL_DAILY_COST'
  | 'OFFICIAL_MONTHLY_COST'
  | 'GO_ALLOWANCE_CAP'
  | 'GO_MIN_REMAINING'
  | 'COST_UNCOMPUTABLE'
  | 'EXTRA_USAGE_UNPROVEN'
  | 'L3_ATTEMPTS_CAP'
  | 'ALREADY_RESERVED'
  | 'LEDGER_CORRUPT'

/** `reserve()` 的输入。 */
export interface ReserveInput {
  /** 由调用方生成的幂等键。 */
  roundId: string
  level: ProbeRoundLevel
  now: number
  /** 本地时区偏移（分钟，东为正）；缺省取 `-new Date(now).getTimezoneOffset()`。 */
  timeZoneOffsetMinutes?: number
  worstCase: WorstCase
}

/** `reserve()` 的结果。 */
export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; reason: BudgetDenyReason; detail: string }

/** `settle()` 里的实际值。 */
export interface SettleActual {
  officialCostUSD?: number
  inputTokens?: number
  outputTokens?: number
  status: AttemptOutcome
}

/** `settle()` 的输入。 */
export interface SettleInput {
  roundId: string
  attemptId: string
  now: number
  /** 本地时区偏移（分钟，东为正）；缺省取 `-new Date(now).getTimezoneOffset()`。 */
  timeZoneOffsetMinutes?: number
  actual: SettleActual
}

/** settle 失败原因。 */
export type SettleFailureReason = 'UNKNOWN_ROUND' | 'LEDGER_CORRUPT'

/** `settle()` 的结果。`duplicate:true` 表示同 (roundId, attemptId) 已经被结算过，本次无效果。 */
export type SettleResult =
  | {
      ok: true
      duplicate: boolean
      /** 结算时的本地日/月与预留时不同：已按预留窗口记账，调用方决定是否取消未发送部分。 */
      windowShifted: boolean
      attemptStatus: AttemptHoldStatus
      /** 该轮当前计入用量的保守总金额。 */
      roundCommittedUSD: number
    }
  | { ok: false; reason: SettleFailureReason; detail: string }

/** 日用量。 */
export interface DayUsage {
  dayKey: string
  routineRequests: number
  officialCostUSD: number
  goAllowancePercent: number
}

/** 月用量。 */
export interface MonthUsage {
  monthKey: string
  officialCostUSD: number
  goAllowancePercent: number
}

/** `load()` 的结果。 */
export interface LedgerLoadResult {
  reservations: number
  /** 首个中间损坏行号（1-based）；存在时账本进入不可用态。 */
  corruptAt?: number
  repairs: number
}

/** 账本内部状态：只由记录重放得到，不做增量猜测。 */
interface LedgerSnapshot {
  reservations: Map<string, Reservation>
}

/** 窗口键。 */
interface WindowKeys {
  dayKey: string
  monthKey: string
}

/** 一次判定用到的聚合量。 */
interface UsageTotals {
  routineRequests: number
  officialCostUSD: number
  goAllowancePercent: number
  monthOfficialCostUSD: number
  monthGoAllowancePercent: number
}

/** 判断一个未知值是不是普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 取有限数字，否则回退。 */
function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 取非负整数（计数类）。 */
function countOr(value: unknown): number {
  const numeric = numberOr(value, 0)
  return numeric > 0 ? Math.floor(numeric) : 0
}

/** 取可选有限数字。 */
function numberOpt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 从记录里还原 worstCase；缺 Go 百分比时保留 `NaN`（→ GO_ALLOWANCE_CAP）。 */
function worstCaseFrom(value: unknown): WorstCase {
  if (!isRecord(value)) {
    return {
      networkAttempts: 0,
      officialRequests: 0,
      goRequests: 0,
      officialCostUSD: 0,
      goAllowancePercent: Number.NaN,
    }
  }
  return {
    networkAttempts: countOr(value.networkAttempts),
    officialRequests: countOr(value.officialRequests),
    goRequests: countOr(value.goRequests),
    officialCostUSD: numberOr(value.officialCostUSD, 0),
    goAllowancePercent: numberOpt(value.goAllowancePercent) ?? Number.NaN,
  }
}

/** 从记录里还原 attempts。 */
function attemptsFrom(value: unknown): AttemptHold[] {
  if (!Array.isArray(value)) return []
  const attempts: AttemptHold[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.attemptId !== 'string') continue
    const status = item.status
    const normalized: AttemptHoldStatus =
      status === 'sent' || status === 'not-sent' || status === 'unknown' || status === 'released' ? status : 'held'
    const hold: AttemptHold = {
      attemptId: item.attemptId,
      share: numberOr(item.share, 0),
      status: normalized,
      officialCostUSD: numberOr(item.officialCostUSD, 0),
    }
    const inputTokens = numberOpt(item.inputTokens)
    if (inputTokens !== undefined) hold.inputTokens = inputTokens
    const outputTokens = numberOpt(item.outputTokens)
    if (outputTokens !== undefined) hold.outputTokens = outputTokens
    attempts.push(hold)
  }
  return attempts
}

/** 把一次结算作用到 attempt 上（保守：sent 的用量不低于预留分摊）。 */
function applySettlement(
  attempt: AttemptHold,
  status: AttemptOutcome,
  actual: { officialCostUSD?: unknown; inputTokens?: unknown; outputTokens?: unknown },
): void {
  if (status === 'not-sent') {
    // 唯一允许释放的路径：能证明没发出去。
    attempt.status = 'not-sent'
    attempt.officialCostUSD = 0
    delete attempt.inputTokens
    delete attempt.outputTokens
    return
  }
  if (status === 'unknown') {
    // 发没发出去不可证明 → 保留保守占用。
    attempt.status = 'unknown'
    attempt.officialCostUSD = attempt.share
    return
  }
  attempt.status = 'sent'
  const claimed = numberOpt(actual.officialCostUSD)
  attempt.officialCostUSD = Math.max(0, attempt.share, claimed ?? 0)
  const inputTokens = numberOpt(actual.inputTokens)
  if (inputTokens !== undefined) attempt.inputTokens = inputTokens
  const outputTokens = numberOpt(actual.outputTokens)
  if (outputTokens !== undefined) attempt.outputTokens = outputTokens
}

/** 把一条账本记录应用到快照（增量重放与全量重放共用同一套语义）。 */
function applyLedgerRecord(snapshot: LedgerSnapshot, record: unknown): void {
  if (!isRecord(record)) return
  const kind = record.kind
    if (kind === 'budget-reserve') {
      const roundId = record.roundId
      if (typeof roundId !== 'string' || roundId.length === 0) return
      if (snapshot.reservations.has(roundId)) return
      const level = record.level === 2 ? 2 : record.level === 3 ? 3 : 1
      snapshot.reservations.set(roundId, {
        roundId,
        level,
        dayKey: typeof record.dayKey === 'string' ? record.dayKey : '',
        monthKey: typeof record.monthKey === 'string' ? record.monthKey : '',
        createdAt: numberOr(record.t, 0),
        worstCase: worstCaseFrom(record.worstCase),
        attempts: attemptsFrom(record.attempts),
      })
      return
    }
    if (kind === 'budget-settle') {
      const roundId = record.roundId
      const attemptId = record.attemptId
      if (typeof roundId !== 'string' || typeof attemptId !== 'string') return
      const reservation = snapshot.reservations.get(roundId)
      if (reservation === undefined) return
      const status = record.status
      const outcome: AttemptOutcome = status === 'not-sent' ? 'not-sent' : status === 'unknown' ? 'unknown' : 'sent'
      const actual = isRecord(record.actual) ? record.actual : {}
      let attempt = reservation.attempts.find((item) => item.attemptId === attemptId)
      if (attempt === undefined) {
        // 预留时没规划到的 attemptId：share 视为 0，只记用量。
        attempt = { attemptId, share: 0, status: 'held', officialCostUSD: 0 }
        reservation.attempts.push(attempt)
      }
      applySettlement(attempt, outcome, actual)
      return
    }
    if (kind === 'budget-release') {
      const roundId = record.roundId
      if (typeof roundId !== 'string') return
      const reservation = snapshot.reservations.get(roundId)
      if (reservation === undefined) return
      // 只释放仍处于 held 的 attempt；unknown 不能释放（不可证明未发出）。
      for (const attempt of reservation.attempts) {
        if (attempt.status !== 'held') continue
        attempt.status = 'released'
        attempt.officialCostUSD = 0
      }
    }
}

/** 把账本记录重放成状态（唯一的状态来源）。 */
function replayLedger(records: readonly unknown[]): LedgerSnapshot {
  const snapshot: LedgerSnapshot = { reservations: new Map() }
  for (const record of records) applyLedgerRecord(snapshot, record)
  return snapshot
}

/** 计算本地日/月键。`offsetMinutes` 为东正（Asia/Shanghai = +480）。 */
export function windowKeys(now: number, offsetMinutes?: number): WindowKeys {
  const offset =
    offsetMinutes !== undefined && Number.isFinite(offsetMinutes)
      ? offsetMinutes
      : -new Date(now).getTimezoneOffset()
  const iso = new Date(now + offset * 60_000).toISOString()
  return { dayKey: iso.slice(0, 10), monthKey: iso.slice(0, 7) }
}

/** 聚合某个日/月窗口的用量。只统计"还在占用"（held/unknown/sent）的 attempt。 */
function usageTotals(snapshot: LedgerSnapshot, keys: WindowKeys): UsageTotals {
  const totals: UsageTotals = {
    routineRequests: 0,
    officialCostUSD: 0,
    goAllowancePercent: 0,
    monthOfficialCostUSD: 0,
    monthGoAllowancePercent: 0,
  }
  for (const reservation of snapshot.reservations.values()) {
    let activeAttempts = 0
    for (const attempt of reservation.attempts) {
      if (attempt.status === 'not-sent' || attempt.status === 'released') continue
      activeAttempts += 1
      if (reservation.level <= 2 && reservation.dayKey === keys.dayKey) totals.routineRequests += 1
      if (reservation.dayKey === keys.dayKey) totals.officialCostUSD += attempt.officialCostUSD
      if (reservation.monthKey === keys.monthKey) totals.monthOfficialCostUSD += attempt.officialCostUSD
    }
    if (activeAttempts > 0) {
      const percent = reservation.worstCase.goAllowancePercent
      if (reservation.dayKey === keys.dayKey) totals.goAllowancePercent += percent
      if (reservation.monthKey === keys.monthKey) totals.monthGoAllowancePercent += percent
    }
  }
  return totals
}

/** 某轮当前计入用量的保守总金额。 */
function committedUSD(reservation: Reservation): number {
  let total = 0
  for (const attempt of reservation.attempts) {
    if (attempt.status === 'not-sent' || attempt.status === 'released') continue
    total += attempt.officialCostUSD
  }
  return total
}

/** 拷贝一次预留（对外返回，避免调用方改到内部状态）。 */
function cloneReservation(reservation: Reservation): Reservation {
  return {
    roundId: reservation.roundId,
    level: reservation.level,
    dayKey: reservation.dayKey,
    monthKey: reservation.monthKey,
    createdAt: reservation.createdAt,
    worstCase: { ...reservation.worstCase },
    attempts: reservation.attempts.map((attempt) => ({ ...attempt })),
  }
}

/** 构造拒绝结果。 */
function deny(reason: BudgetDenyReason, detail: string): ReserveResult {
  return { ok: false, reason, detail }
}

/** 判定结果：要么写出预留记录，要么拒绝。 */
type Decision =
  | { ok: true; record: Record<string, unknown>; reservation: Reservation }
  | { ok: false; reason: BudgetDenyReason; detail: string }

/** 预算账本。 */
export class BudgetLedger {
  readonly #file: JsonlFile
  readonly #limits: BudgetLimits
  #snapshot: LedgerSnapshot = { reservations: new Map() }
  #corrupt = false
  #corruptAt: number | undefined
  /** 已应用到 #snapshot 的文件字节偏移，以及该位置之前至多 128 字节的锚点。 */
  #offset = 0
  #anchor: Buffer = Buffer.alloc(0)
  /** 当前快照是否可从 #offset 继续增量读取（首次/尾部残片时回退全文）。 */
  #hasSnapshot = false

  /**
   * @param file `audit.jsonl` 的 `JsonlFile` 实例（**不要**与状态机的 `state.jsonl` 共用）。
   * @param limits 覆盖默认上限（测试与联调按需收紧）。
   */
  constructor(file: JsonlFile, limits: Partial<BudgetLimits> = {}) {
    this.#file = file
    this.#limits = { ...DEFAULT_BUDGET_LIMITS, ...limits }
  }

  /** 底层 `audit.jsonl` 实例。 */
  get file(): JsonlFile {
    return this.#file
  }

  /** 生效的预算上限。 */
  get limits(): BudgetLimits {
    return this.#limits
  }

  /** 是否处于"中间损坏"状态：为 true 时 `reserve()` 一律拒绝。 */
  get corrupt(): boolean {
    return this.#corrupt
  }

  /** 首个中间损坏行号（1-based）；未损坏时 undefined。 */
  get corruptAt(): number | undefined {
    return this.#corruptAt
  }

  /**
   * 打开并重放 `audit.jsonl`（尾部半行修复沿用 Step 1，中间损坏 → 账本不可用）。
   *
   * `fileAlreadyOpened` 只给 Store 使用：Store.open() 刚完成了 open 的修复/扫描，
   * 这里无需再做一次同样的全文件读取与解析。
   */
  async load(options: { fileAlreadyOpened?: boolean } = {}): Promise<LedgerLoadResult> {
    const opened = options.fileAlreadyOpened === true ? undefined : await this.#file.open()
    const text = await this.#file.runExclusive((access) => access.read())
    const parsed = parseJsonlText(text)
    const corruptAt = parsed.corruptAt ?? opened?.corruptAt
    this.#corrupt = corruptAt !== undefined
    this.#corruptAt = corruptAt
    this.#snapshot = replayLedger(parsed.records)
    const bytes = Buffer.from(text, 'utf8')
    this.#offset = bytes.length
    this.#anchor = tailAnchorOf(bytes)
    // 没有换行结尾的尾残片不被消费：下一次操作退回全文重读。
    this.#hasSnapshot = corruptAt === undefined && (text.length === 0 || text.endsWith('\n'))
    const result: LedgerLoadResult = { reservations: this.#snapshot.reservations.size, repairs: opened?.repairs.length ?? 0 }
    if (corruptAt !== undefined) result.corruptAt = corruptAt
    return result
  }

  /**
   * 文件被保留压缩替换后，重新建立账本快照并释放旧预留历史占用的内存。
   * 在 JsonlFile 的同进程串行链 + 文件锁内完成读取与替换，与 reserve/settle 串行。
   */
  async reload(): Promise<LedgerLoadResult> {
    return this.#file.runExclusive(async (access): Promise<LedgerLoadResult> => {
      const text = await access.read()
      const parsed = parseJsonlText(text)
      this.#corrupt = parsed.corruptAt !== undefined
      this.#corruptAt = parsed.corruptAt
      this.#snapshot = replayLedger(parsed.records)
      const bytes = Buffer.from(text, 'utf8')
      this.#offset = bytes.length
      this.#anchor = tailAnchorOf(bytes)
      this.#hasSnapshot = this.#corruptAt === undefined && (text.length === 0 || text.endsWith('\n'))
      const result: LedgerLoadResult = { reservations: this.#snapshot.reservations.size, repairs: 0 }
      if (this.#corruptAt !== undefined) result.corruptAt = this.#corruptAt
      return result
    })
  }

  /**
   * 锁内把内存快照追到文件最新。
   *
   * 常规路径只读上次消费位置之后的完整行（通常 1 条记录），不再每轮 reserve/settle
   * 都重读并重放整份 audit.jsonl；文件被截断/压缩/替换（尾部锚点不符）时自动退回
   * 全文重放，因此跨实例/跨进程的正确性不依赖调用方先刷新缓存。
   */
  async #syncSnapshot(access: LockedFileAccess): Promise<{ ok: true } | { ok: false; corruptAt: number }> {
    if (this.#hasSnapshot) {
      const tail = await access.readFrom(this.#offset, this.#anchor)
      if (!tail.reset) {
        if (tail.text.length > 0) {
          const parsed = parseJsonlText(tail.text)
          if (parsed.corruptAt !== undefined) {
            this.#corrupt = true
            this.#corruptAt = parsed.corruptAt
            return { ok: false, corruptAt: parsed.corruptAt }
          }
          for (const record of parsed.records) applyLedgerRecord(this.#snapshot, record)
        }
        this.#offset = tail.nextOffset
        this.#anchor = tail.anchor
        return { ok: true }
      }
    }
    const text = await access.read()
    const parsed = parseJsonlText(text)
    if (parsed.corruptAt !== undefined) {
      this.#corrupt = true
      this.#corruptAt = parsed.corruptAt
      return { ok: false, corruptAt: parsed.corruptAt }
    }
    this.#snapshot = replayLedger(parsed.records)
    const bytes = Buffer.from(text, 'utf8')
    this.#offset = bytes.length
    this.#anchor = tailAnchorOf(bytes)
    this.#hasSnapshot = text.length === 0 || text.endsWith('\n')
    return { ok: true }
  }

  /** 记下本实例刚追加的字节，让下一次读取从它的末尾继续。 */
  #rememberAppend(appended: Buffer): void {
    if (!this.#hasSnapshot) return
    this.#offset += appended.length
    this.#anchor = tailAnchorOf(Buffer.concat([this.#anchor, appended]))
  }

  /**
   * 整轮最坏情况原子预留：判定与写记录在同一个文件锁内完成。
   *
   * 判定顺序严格按 SPEC §1.2-3（先便宜的检查）：
   * `ALREADY_RESERVED` → `LEDGER_CORRUPT` → `COST_UNCOMPUTABLE` → `L3_ATTEMPTS_CAP` →
   * `ROUTINE_DAILY_CAP` → `OFFICIAL_DAILY_COST` → `OFFICIAL_MONTHLY_COST` →
   * `GO_ALLOWANCE_CAP` → `GO_MIN_REMAINING`，最后才是规格判定表里没排位的
   * `EXTRA_USAGE_UNPROVEN`（见 `#decide` 注释）。
   */
  async reserve(input: ReserveInput): Promise<ReserveResult> {
    // 最便宜的两项先用内存快照挡掉（不需要 I/O）。
    if (this.#snapshot.reservations.has(input.roundId)) {
      return deny('ALREADY_RESERVED', `roundId ${input.roundId} 已经预留过`)
    }
    if (this.#corrupt) {
      return deny('LEDGER_CORRUPT', `audit.jsonl 存在中间损坏${this.#corruptAt === undefined ? '' : `（第 ${this.#corruptAt} 行）`}，预算判定已停用`)
    }
    return this.#file.runExclusive(async (access): Promise<ReserveResult> => {
      const synced = await this.#syncSnapshot(access)
      if (!synced.ok) {
        return deny('LEDGER_CORRUPT', `audit.jsonl 第 ${synced.corruptAt} 行损坏，预算判定已停用`)
      }
      const snapshot = this.#snapshot
      if (snapshot.reservations.has(input.roundId)) {
        return deny('ALREADY_RESERVED', `roundId ${input.roundId} 已经预留过`)
      }
      const decision = this.#decide(snapshot, input)
      if (!decision.ok) return deny(decision.reason, decision.detail)
      // 先落盘，成功后才把同一记录应用到内存快照；失败时不会留下“内存已预留”的假象。
      const appended = await access.append(decision.record)
      applyLedgerRecord(snapshot, decision.record)
      this.#rememberAppend(appended)
      return { ok: true, reservation: cloneReservation(decision.reservation) }
    })
  }

  /**
   * 逐 attempt 幂等结算。
   *
   * - 同一 `(roundId, attemptId)` 重复结算 → `{ duplicate: true }`，不写记录、不改状态；
   * - `not-sent` 才释放占用；`unknown` 保留保守占用；
   * - 结算时的日/月与预留时不同 → 仍按**预留窗口**记账，并返回 `windowShifted: true`。
   */
  async settle(input: SettleInput): Promise<SettleResult> {
    if (this.#corrupt) {
      return { ok: false, reason: 'LEDGER_CORRUPT', detail: 'audit.jsonl 存在中间损坏，预算判定已停用' }
    }
    return this.#file.runExclusive(async (access): Promise<SettleResult> => {
      const synced = await this.#syncSnapshot(access)
      if (!synced.ok) {
        return { ok: false, reason: 'LEDGER_CORRUPT', detail: `audit.jsonl 第 ${synced.corruptAt} 行损坏` }
      }
      const snapshot = this.#snapshot
      const reservation = snapshot.reservations.get(input.roundId)
      if (reservation === undefined) {
        return { ok: false, reason: 'UNKNOWN_ROUND', detail: `roundId ${input.roundId} 没有预留记录` }
      }
      const attempt = reservation.attempts.find((item) => item.attemptId === input.attemptId)
      if (attempt !== undefined && attempt.status !== 'held') {
        // 已经结算/释放过：幂等返回，不再写记录。
        return {
          ok: true,
          duplicate: true,
          windowShifted: false,
          attemptStatus: attempt.status,
          roundCommittedUSD: committedUSD(reservation),
        }
      }
      const keys = windowKeys(input.now, input.timeZoneOffsetMinutes)
      const windowShifted = keys.dayKey !== reservation.dayKey || keys.monthKey !== reservation.monthKey
      const actualField: Record<string, unknown> = {}
      if (input.actual.officialCostUSD !== undefined) actualField.officialCostUSD = input.actual.officialCostUSD
      if (input.actual.inputTokens !== undefined) actualField.inputTokens = input.actual.inputTokens
      if (input.actual.outputTokens !== undefined) actualField.outputTokens = input.actual.outputTokens
      const record: Record<string, unknown> = {
        kind: 'budget-settle',
        v: 1,
        t: input.now,
        roundId: input.roundId,
        attemptId: input.attemptId,
        status: input.actual.status,
        actual: actualField,
      }
      if (windowShifted) record.windowShifted = true
      // 先落盘，再应用同一条记录；失败时内存快照不会被提前改写。
      const appended = await access.append(record)
      applyLedgerRecord(snapshot, record)
      this.#rememberAppend(appended)
      const updated = snapshot.reservations.get(input.roundId)
      return {
        ok: true,
        duplicate: false,
        windowShifted,
        attemptStatus: input.actual.status,
        roundCommittedUSD: updated === undefined ? 0 : committedUSD(updated),
      }
    })
  }

  /**
   * 释放整轮未发送的预留（仅当能证明没有发出）。
   *
   * 只把仍处于 `held` 的 attempt 释放；已 `sent` 的用量保留，`unknown` 的保守占用保留
   * （不可证明未发出）。`heldAttempts` 返回操作后仍占用（held/unknown）的 attempt 数。
   */
  async releaseRound(input: { roundId: string; now: number; reason: string }): Promise<{ released: boolean; heldAttempts: number }> {
    return this.#file.runExclusive(async (access) => {
      const synced = await this.#syncSnapshot(access)
      if (!synced.ok) return { released: false, heldAttempts: 0 }
      const snapshot = this.#snapshot
      const reservation = snapshot.reservations.get(input.roundId)
      if (reservation === undefined) return { released: false, heldAttempts: 0 }
      let releasedAttempts = 0
      for (const attempt of reservation.attempts) {
        if (attempt.status === 'held') releasedAttempts += 1
      }
      if (releasedAttempts > 0) {
        const record: Record<string, unknown> = {
          kind: 'budget-release',
          v: 1,
          t: input.now,
          roundId: input.roundId,
          reason: input.reason,
          releasedAttempts,
        }
        const appended = await access.append(record)
        applyLedgerRecord(snapshot, record)
        this.#rememberAppend(appended)
      }
      let heldAttempts = 0
      for (const attempt of reservation.attempts) {
        if (attempt.status === 'held' || attempt.status === 'unknown') heldAttempts += 1
      }
      return { released: releasedAttempts > 0, heldAttempts }
    })
  }

  /**
   * 当前日窗口用量（按预留时记录的 dayKey 归属）。
   *
   * 读的是**本实例最后一次观察到的快照**：`reserve()`/`settle()` 每次都会在锁内重读并刷新它，
   * 所以单实例视角是准的；多写者（另一进程/另一实例刚写过）要拿权威值请先 `load()`。
   * 判定（`reserve`）永远用锁内重读的结果，绝不读这个缓存。
   */
  dayUsage(now: number, tzOffsetMinutes?: number): DayUsage {
    const keys = windowKeys(now, tzOffsetMinutes)
    const totals = usageTotals(this.#snapshot, keys)
    return {
      dayKey: keys.dayKey,
      routineRequests: totals.routineRequests,
      officialCostUSD: totals.officialCostUSD,
      goAllowancePercent: totals.goAllowancePercent,
    }
  }

  /** 当前月窗口用量。 */
  monthUsage(now: number, tzOffsetMinutes?: number): MonthUsage {
    const keys = windowKeys(now, tzOffsetMinutes)
    const totals = usageTotals(this.#snapshot, keys)
    return {
      monthKey: keys.monthKey,
      officialCostUSD: totals.monthOfficialCostUSD,
      goAllowancePercent: totals.monthGoAllowancePercent,
    }
  }

  /**
   * 没有对应 settle 的预留（崩溃/超时/`unknown`），按保守占用报告。
   * 顺手用 `now` 过滤掉时间戳晚于当前时刻的预留（时钟回拨产生的"未来记录"不算占用，
   * 以免它们永久占住窗口）。
   */
  unsettledReservations(now: number): Reservation[] {
    const result: Reservation[] = []
    for (const reservation of this.#snapshot.reservations.values()) {
      if (reservation.createdAt > now) continue
      const unsettled = reservation.attempts.some(
        (attempt) => attempt.status === 'held' || attempt.status === 'unknown',
      )
      if (unsettled) result.push(cloneReservation(reservation))
    }
    return result
  }

  /**
   * 预算记录都在锁内即时落盘（`reserve`/`settle`/`releaseRound` 内部 `access.append`），
   * 没有额外队列要等；保留此 API 让调用方可以统一 flush 三个文件。
   */
  async flush(): Promise<void> {
    return Promise.resolve()
  }

  /** 判定 + 生成待写记录（调用方必须已持锁）。 */
  #decide(snapshot: LedgerSnapshot, input: ReserveInput): Decision {
    const limits = this.#limits
    const worst = input.worstCase
    const keys = windowKeys(input.now, input.timeZoneOffsetMinutes)
    // 1. COST_UNCOMPUTABLE：最坏成本算不出来就不能预留（不能当 0 放行）。
    if (!Number.isFinite(worst.officialCostUSD)) {
      return { ok: false, reason: 'COST_UNCOMPUTABLE', detail: '本轮最坏官方成本不可计算（Infinity/NaN），拒绝预留' }
    }
    // 2. 不允许付费兜底时，计划了官方请求却声称零成本 → 无法证明不产生付费兜底。
    if (!limits.allowPaidFallback && worst.officialRequests > 0 && !(worst.officialCostUSD > 0)) {
      return {
        ok: false,
        reason: 'COST_UNCOMPUTABLE',
        detail: '未允许付费兜底，但本轮计划了官方请求且最坏成本为 0，无法证明不产生付费兜底',
      }
    }
    // 3. L3 尝试数硬上限。
    if (input.level === 3 && worst.networkAttempts > limits.l3MaxAttempts) {
      return {
        ok: false,
        reason: 'L3_ATTEMPTS_CAP',
        detail: `L3 单轮尝试 ${worst.networkAttempts} 超过上限 ${limits.l3MaxAttempts}`,
      }
    }
    const totals = usageTotals(snapshot, keys)
    // 4. 日常网络尝试（只限 L1/L2）。
    if (input.level <= 2 && totals.routineRequests + worst.networkAttempts > limits.maxRoutineRequestsPerDay) {
      return {
        ok: false,
        reason: 'ROUTINE_DAILY_CAP',
        detail: `当日已预留/结算 ${totals.routineRequests} 次，本轮再要 ${worst.networkAttempts} 次，超过每日 ${limits.maxRoutineRequestsPerDay} 次`,
      }
    }
    // 5/6. 官方成本日/月上限。
    if (totals.officialCostUSD + worst.officialCostUSD > limits.maxOfficialCostPerDayUSD) {
      return {
        ok: false,
        reason: 'OFFICIAL_DAILY_COST',
        detail: `当日已占用 $${totals.officialCostUSD}，本轮最坏 $${worst.officialCostUSD}，超过每日上限 $${limits.maxOfficialCostPerDayUSD}`,
      }
    }
    if (totals.monthOfficialCostUSD + worst.officialCostUSD > limits.maxOfficialCostPerMonthUSD) {
      return {
        ok: false,
        reason: 'OFFICIAL_MONTHLY_COST',
        detail: `当月已占用 $${totals.monthOfficialCostUSD}，本轮最坏 $${worst.officialCostUSD}，超过每月上限 $${limits.maxOfficialCostPerMonthUSD}`,
      }
    }
    // 7. Go 额度：本机查不到，必须调用方给最坏百分比；给不出就保守拒绝。
    const goPercent = worst.goAllowancePercent
    if (!Number.isFinite(goPercent)) {
      return {
        ok: false,
        reason: 'GO_ALLOWANCE_CAP',
        detail: '无法查询 Go 额度窗口，调用方也未提供本轮最坏额度占比，保守拒绝',
      }
    }
    if (!Number.isFinite(totals.goAllowancePercent)) {
      return {
        ok: false,
        reason: 'GO_ALLOWANCE_CAP',
        detail: '账本里存在无法解析的 Go 额度占比记录，保守拒绝',
      }
    }
    const goAfter = totals.goAllowancePercent + goPercent
    if (goAfter > limits.maxGoAuditAllowancePercent) {
      return {
        ok: false,
        reason: 'GO_ALLOWANCE_CAP',
        detail: `当日 Go 审计额度已用 ${totals.goAllowancePercent}%，本轮再要 ${goPercent}%，超过上限 ${limits.maxGoAuditAllowancePercent}%`,
      }
    }
    // 8. 预留后必须保留的 Go 额度剩余。
    if (100 - goAfter < limits.minRemainingGoAllowancePercent) {
      return {
        ok: false,
        reason: 'GO_MIN_REMAINING',
        detail: `本轮最坏占用后 Go 额度仅剩 ${100 - goAfter}%，低于必须保留的 ${limits.minRemainingGoAllowancePercent}%`,
      }
    }
    // 9. EXTRA_USAGE_UNPROVEN：Spec 的判定顺序表没有给它排位（只在拒绝原因里列出），
    //    因此放在最后，避免抢占任何已排位原因的断言。语义：不允许额外用量时，
    //    本轮却计划了 Go 请求而声称额度占比为 0 —— "零占用"无法证明，保守拒绝。
    if (!limits.allowExtraUsage && worst.goRequests > 0 && goPercent === 0) {
      return {
        ok: false,
        reason: 'EXTRA_USAGE_UNPROVEN',
        detail: '未允许额外用量，但本轮计划了 Go 请求且声称额度占用为 0%，无法证明不会动用额外用量',
      }
    }
    const reservation = this.#buildReservation(input, keys)
    return { ok: true, record: reservationRecord(reservation), reservation }
  }

  /** 按最坏情况规划 attempt 占用槽（每个网络尝试一个，金额平均分摊）。 */
  #buildReservation(input: ReserveInput, keys: WindowKeys): Reservation {
    const worst = input.worstCase
    const slots = Math.max(0, Math.floor(worst.networkAttempts))
    const share = slots > 0 ? worst.officialCostUSD / slots : 0
    const attempts: AttemptHold[] = []
    for (let index = 0; index < slots; index += 1) {
      attempts.push({
        attemptId: `${input.roundId}#${index + 1}`,
        share,
        status: 'held',
        officialCostUSD: share,
      })
    }
    return {
      roundId: input.roundId,
      level: input.level,
      dayKey: keys.dayKey,
      monthKey: keys.monthKey,
      createdAt: input.now,
      worstCase: {
        networkAttempts: worst.networkAttempts,
        officialRequests: worst.officialRequests,
        goRequests: worst.goRequests,
        officialCostUSD: worst.officialCostUSD,
        goAllowancePercent: worst.goAllowancePercent,
      },
      attempts,
    }
  }
}

/** 一条 `budget-reserve` 审计记录。 */
function reservationRecord(reservation: Reservation): Record<string, unknown> {
  return {
    kind: 'budget-reserve',
    v: 1,
    t: reservation.createdAt,
    roundId: reservation.roundId,
    level: reservation.level,
    dayKey: reservation.dayKey,
    monthKey: reservation.monthKey,
    worstCase: { ...reservation.worstCase },
    attempts: reservation.attempts.map((attempt) => ({ ...attempt })),
  }
}
