/**
 * Step 2：Coding 工具轨迹与循环检测（**纯计算**，绝不 await 磁盘、绝不发网络请求）。
 *
 * 输入是 `session/event`（`tool/call` / `tool/result` / `turn/end`），输出是 0..n 条待落盘
 * 记录（`ToolRecord` → telemetry.jsonl，`ToolSignal` / `ToolRuleStatus` → audit.jsonl），
 * 通过同步 `emit` 回调交给 index.ts 的有界队列。持久化、节流、失败处理都在 index.ts。
 *
 * 三条不可违反的规则：
 * 1. `tool/call` **只登记不产记录**；`tool/result` 才产记录；`turn/end` 把未配对的 call
 *    补成 `CALL_ABANDONED`（每次最多 32 条）。
 * 2. 所有 `args` / `target` 都是 HMAC digest。规范化只是**无损的形状归一**
 *    （不解析符号链接、不做真实路径归一，全部零 I/O），原文永不外泄。
 * 3. `mutating` 对未知工具与无法解析的 exec 一律 `true`（fail-closed）。
 *
 * 所有状态有界：全局 ≤ 512 会话，每会话循环窗口 ≤ 24 条，见下方常量。
 */

import { BoundedSet, MAX_SEEN_SEQ, MAX_SESSIONS } from './observe.ts'
import type { Pseudonymizer } from './redact.ts'
import type {
  SessionEvent,
  ToolFamily,
  ToolRecord,
  ToolRule,
  ToolRuleReason,
  ToolRuleStatus,
  ToolSignal,
  ToolTargetKind,
} from './types.ts'

/* ------------------------------------------------------------------ *
 * 有界上限（全部导出，便于测试断言"不会无界增长"）
 * ------------------------------------------------------------------ */

/** 每会话循环窗口上限（最近的合格调用条数）。 */
export const MAX_TRAJECTORY_WINDOW = 24
/** 每会话未配对 call 上限（超出按最旧淘汰，防止崩溃前无限堆积）。 */
export const MAX_PENDING_CALLS = 64
/** `turn/end` 每次最多补多少条 CALL_ABANDONED。 */
export const MAX_ABANDONED_PER_TURN = 32
/** 每会话"已投递过 result 的 callId"上限（幂等去重）。 */
export const MAX_SEEN_RESULTS = 256
/** 每会话信号去重键上限。 */
export const MAX_SIGNAL_KEYS = 64
/** 规则 3 的"最近尝试"环形缓冲上限。 */
export const MAX_ATTEMPT_RING = 10
/** 全局延迟样本上限。 */
export const MAX_LATENCY_SAMPLES = 256
/** 每会话延迟样本上限（只为有界，status 只用全局分位）。 */
export const MAX_SESSION_LATENCY_SAMPLES = 32
/** errorClass 直方图键上限，超出归 `OTHER`。 */
export const MAX_ERROR_CLASS_KEYS = 16
/** args 规范化输入上限：256 KiB（超出截断并追加 `|len=<总字节数>`）。 */
export const MAX_ARGS_BYTES = 256 * 1024
/** 每会话"最近成功写过的 target"上限（用于 READ_AFTER_WRITE 判定）。 */
export const MAX_RECENT_WRITES = 32
/** 信号证据里的 target 最多几个。 */
export const MAX_SIGNAL_TARGETS = 3
/** status 里 topErrorClasses 最多几个。 */
export const MAX_TOP_ERROR_CLASSES = 5

/**
 * exec 的**只读动词**白名单。
 *
 * 这是**静态启发式，不是命令语义解析**：只按命令的第一个词做字符串判定，
 * 无法解析（引号、管道、包装器、绝对路径等）的一律按 `mutating: true` 处理（fail-closed）。
 *
 * 特别注意：`git` / `npm` / `node` / `pnpm` / `tsc` / `python` 这些**能改状态**的词
 * **不在**白名单里（`git checkout`、`npm install`、`node script.js` 都会写盘）。
 * SPEC-STEP2.md §3.2 的表格文字里一度把 `git`/`node` 列进白名单，但同段紧接着要求
 * "它们能改状态，所以只有纯观察类动词进白名单"，因此以实现更保守的列表为准。
 */
export const READONLY_VERBS: readonly string[] = [
  'ls',
  'dir',
  'cat',
  'type',
  'head',
  'tail',
  'echo',
  'pwd',
  'whoami',
  'grep',
  'rg',
  'find',
  'stat',
  'wc',
]

/** 测试迭代类动词（`EXCLUDED_TEST_ITERATION` 只对这些 verb 的连续 exec 豁免，最多 5 条）。 */
export const TEST_ITERATION_VERBS: readonly string[] = [
  'pytest',
  'npm',
  'pnpm',
  'yarn',
  'cargo',
  'go',
  'make',
  'dotnet',
  'tsc',
  'node',
]

/** 工具名 → 家族静态映射（未知一律 `other` + `mutating: true`）。 */
const READ_TOOLS: ReadonlySet<string> = new Set(['read', 'read_image', 'glob', 'grep'])
const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'str_replace_editor'])
const EXEC_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash', 'terminal'])
const FETCH_TOOLS: ReadonlySet<string> = new Set(['web_fetch'])
const SEARCH_TOOLS: ReadonlySet<string> = new Set(['web_search', 'meme-search__search'])
const READONLY_TOOLS: ReadonlySet<string> = new Set(['mqg_status'])

/** 工具族稳定顺序（status / 测试用）。 */
export const TOOL_FAMILIES: readonly ToolFamily[] = ['read', 'write', 'exec', 'network', 'other']

/** 规则 id 常量（status 与 audit 记录共用，避免字面量散落）。 */
export const TRAJECTORY_RULES = {
  repeatFailure: 'LOOP_REPEAT_FAILURE',
  patternAB: 'LOOP_PATTERN_AB',
  patternABC: 'LOOP_PATTERN_ABC',
  schemaStreak: 'SCHEMA_FAILURE_STREAK',
  repeatEditFailure: 'REPEAT_EDIT_FAILURE',
  sameErrorNoAdjust: 'SAME_ERROR_NO_ADJUST',
  /** 能力缺口：无法证明"重复是用户明确要求的"。 */
  userIntent: 'EXCLUDED_USER_REQUESTED_REPEAT',
  /** 能力缺口：无法证明某会话的父会话身份。 */
  parentAgent: 'PARENT_AGENT_SEPARATION',
} as const

/* ------------------------------------------------------------------ *
 * 事件取值辅助（data 是 Record<string, unknown>，逐字段做形状检查）
 * ------------------------------------------------------------------ */

/** 普通对象判定。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** 取有限数值字段。 */
function numField(source: Record<string, unknown> | undefined, key: string): number | undefined {
  if (source === undefined) return undefined
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 取非空字符串字段。 */
function strField(source: Record<string, unknown> | undefined, key: string): string | undefined {
  if (source === undefined) return undefined
  const value = source[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/* ------------------------------------------------------------------ *
 * 规范化（纯字符串运算，零 I/O）
 * ------------------------------------------------------------------ */

/** 解析 `tool/call.arguments`（模型产出的原始未解析 JSON 字符串）；失败返回 undefined。 */
function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/**
 * 稳定键序 JSON：对象键按字典序、数组保持顺序。
 *
 * `JSON.stringify` 的键序依赖对象插入顺序，同一语义参数可能产生不同摘要；
 * 这里递归重排，保证"同一份参数 → 同一个 digest"。
 */
export function stableStringify(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'number':
    case 'boolean':
    case 'string':
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
      const source = value as Record<string, unknown>
      const keys = Object.keys(source).sort()
      const parts: string[] = []
      for (const key of keys) parts.push(`${JSON.stringify(key)}:${stableStringify(source[key])}`)
      return `{${parts.join(',')}}`
    }
    default:
      // undefined / function / symbol 不是合法 JSON，统一归一为 null。
      return 'null'
  }
}

/**
 * 按 UTF-8 字节截断到 `limit`，并在末尾追加 `|len=<总字节数>`。
 *
 * 目的：一条 `write` 的参数可能是几 MB 文件内容，不能整串进 HMAC；
 * 截断后仍保留"总长度"这一形状信息，避免不同长文撞成同一摘要。
 */
function truncateBytes(text: string, limit: number): string {
  // 单个 UTF-16 码元的 UTF-8 编码最多 3 字节，先做零分配快速判定。
  if (text.length * 3 <= limit) return text
  const total = Buffer.byteLength(text, 'utf8')
  if (total <= limit) return text
  const head = Buffer.from(text, 'utf8').subarray(0, limit).toString('utf8')
  return `${head}|len=${String(total)}`
}

/**
 * path 规范化：`\` → `/`、折叠重复 `/`、去尾部 `/`、`toLowerCase()`。
 *
 * **不解析符号链接、不做真实路径归一**（无 I/O）：这是"同一路径的稳定摘要"，
 * 不是"同一文件的判定"。大小写折叠在大小写敏感的平台上会误合并，但为了
 * "`C:\a\b.TS` 与 `C:/a/b.ts` 同摘要"只能这么做（规格明确要求）。
 */
export function normalizePath(raw: string): string {
  let value = raw.replace(/\\/gu, '/')
  value = value.replace(/\/{2,}/gu, '/')
  if (value.length > 1) {
    const trimmed = value.replace(/\/+$/u, '')
    if (trimmed.length > 0) value = trimmed
  }
  return value.toLowerCase()
}

/** verb 规范化：按空白取第一个词，去掉首尾引号，`toLowerCase()`。 */
export function normalizeVerb(command: string): string {
  const first = command.trim().split(/\s+/u)[0] ?? ''
  const unquoted = first.replace(/^['"`]+/u, '').replace(/['"`]+$/u, '')
  return unquoted.toLowerCase()
}

/** url 规范化：`protocol//host`（**丢弃 path 与 query**，最小化摘要输入）。 */
export function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}`
  } catch {
    // `new URL` 失败：按规格退回整串（不做任何猜测性解析）。
    return raw
  }
}

/** 从参数对象里按顺序取第一个存在的字符串字段。 */
function pickString(source: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (source === undefined) return undefined
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** 一次工具调用的静态画像（在 `tool/call` 时算好，`tool/result` 时复用）。 */
export interface CallProfile {
  family: ToolFamily
  mutating: boolean
  /**
   * **已 digest 的** target（`pseudonym('target', 规范化目标)`）。
   * 规范化只是归一形状，真正的原文在这一步就被 HMAC 吃掉，绝不进任何记录。
   */
  target?: string
  targetKind?: ToolTargetKind
  /** 仅 exec：规范化后的第一个词（用于只读白名单与测试迭代豁免）。 */
  verb?: string
}

/**
 * 按 SPEC-STEP2.md §3.2 的表格给工具调用归类。
 *
 * 注意：这里返回的 `target` 是**规范化后的原文**（相对路径/verb/url/query），
 * 由调用方立即 `digestTarget()` 成 HMAC 摘要后才允许进状态或记录。
 *
 * 未知工具（MCP、子代理、脚本等）一律 `other` + `mutating: true`：宁可多报一次
 * "可能写盘"，也不放过一个真实写入。
 */
export function profileForCall(tool: string, argumentsRaw: string): CallProfile {
  const parsed = asRecord(parseArguments(argumentsRaw))
  if (READ_TOOLS.has(tool)) {
    const path = pickString(parsed, ['file_path', 'path', 'pattern'])
    if (path === undefined) return { family: 'read', mutating: false }
    return { family: 'read', mutating: false, target: normalizePath(path), targetKind: 'path' }
  }
  if (WRITE_TOOLS.has(tool)) {
    const path = pickString(parsed, ['file_path', 'path'])
    if (path === undefined) return { family: 'write', mutating: true }
    return { family: 'write', mutating: true, target: normalizePath(path), targetKind: 'path' }
  }
  if (EXEC_TOOLS.has(tool)) {
    const command = pickString(parsed, ['command'])
    if (command === undefined) return { family: 'exec', mutating: true }
    const verb = normalizeVerb(command)
    if (verb.length === 0) return { family: 'exec', mutating: true }
    // 只有纯观察动词才 mutating:false；其余（含无法解析的）一律 fail-closed。
    return {
      family: 'exec',
      mutating: !READONLY_VERBS.includes(verb),
      target: verb,
      targetKind: 'verb',
      verb,
    }
  }
  if (FETCH_TOOLS.has(tool)) {
    const url = pickString(parsed, ['url'])
    if (url === undefined) return { family: 'network', mutating: false }
    return { family: 'network', mutating: false, target: normalizeUrl(url), targetKind: 'url' }
  }
  if (SEARCH_TOOLS.has(tool)) {
    const query = pickString(parsed, ['query'])
    if (query === undefined) return { family: 'network', mutating: false }
    // 查询词原文不落盘：只作为 target digest 的输入。
    return { family: 'network', mutating: false, target: query, targetKind: 'name' }
  }
  if (READONLY_TOOLS.has(tool)) return { family: 'other', mutating: false }
  return { family: 'other', mutating: true }
}

/* ------------------------------------------------------------------ *
 * 统计与 status 形状
 * ------------------------------------------------------------------ */

/** 家族计数（calls / errors）。 */
export interface FamilyCounts {
  calls: number
  errors: number
}

/** 排除类型计数。 */
export interface ExcludedCounts {
  readAfterWrite: number
  polling: number
  testIteration: number
}

/** 每会话 / 全局都维护的计数器。 */
interface Counters {
  calls: number
  errors: number
  abandoned: number
  signals: number
}

/** 规则可用性（status 与 audit 共用）。 */
export interface RuleAvailability {
  rule: string
  available: boolean
  reason?: ToolRuleReason
}

/** 供 `statusValue()` / `statusText()` 使用的轨迹摘要（纯内存、有界）。 */
export interface TrajectorySummary {
  toolCalls: number
  toolErrors: number
  errorRate: number
  abandoned: number
  byFamily: Record<ToolFamily, FamilyCounts>
  topErrorClasses: Array<{ errorClass: string; count: number }>
  latency: { p50: number | null; p95: number | null; samples: number }
  excluded: ExcludedCounts
  signals: { total: number; byRule: Record<ToolRule, number> }
  sessions: { active: number; evicted: number }
  /** 观测到的最大循环窗口长度（用于断言有界）。 */
  windowMax: number
  /** `规则 id → 'available' | 'unavailable:<REASON>'`。 */
  rules: Record<string, string>
}

/** 规模统计（测试用来断言有界性）。 */
export interface TrajectoryStats {
  sessions: number
  sessionEvictions: number
  toolCalls: number
  toolErrors: number
  abandoned: number
  maxWindowSize: number
  latencySamples: number
  signalKeysEvicted: number
}

/** 家族计数零值。 */
function emptyFamilyCounts(): Record<ToolFamily, FamilyCounts> {
  return {
    read: { calls: 0, errors: 0 },
    write: { calls: 0, errors: 0 },
    exec: { calls: 0, errors: 0 },
    network: { calls: 0, errors: 0 },
    other: { calls: 0, errors: 0 },
  }
}

/** 排除计数零值。 */
function emptyExcludedCounts(): ExcludedCounts {
  return { readAfterWrite: 0, polling: 0, testIteration: 0 }
}

/** 计数器零值。 */
function emptyCounters(): Counters {
  return { calls: 0, errors: 0, abandoned: 0, signals: 0 }
}

/** 规则计数零值。 */
function emptyRuleCounts(): Record<ToolRule, number> {
  return {
    LOOP_REPEAT_FAILURE: 0,
    LOOP_PATTERN_AB: 0,
    LOOP_PATTERN_ABC: 0,
    SCHEMA_FAILURE_STREAK: 0,
    REPEAT_EDIT_FAILURE: 0,
    SAME_ERROR_NO_ADJUST: 0,
  }
}

/** 分位数（先排序，再取最近秩）。 */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  const rank = Math.ceil((p / 100) * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index] ?? null
}

/** 把 samples 原地裁剪到上限（丢最旧）。 */
function pushBounded(samples: number[], value: number, limit: number): void {
  samples.push(value)
  while (samples.length > limit) samples.shift()
}

/* ------------------------------------------------------------------ *
 * 会话状态
 * ------------------------------------------------------------------ */

/** 已登记、等待 `tool/result` 的调用。 */
interface PendingCall {
  /** `tool/call` 的 event.time（用于 durationMs）。 */
  t: number
  tool: string
  profile: CallProfile
  /** 已算好的 args digest。 */
  args: string
  turn: number
  step: number
}

/** 循环窗口里的一条合格调用（**不含**被排除的记录）。 */
interface WindowEntry {
  tool: string
  args: string
  family: ToolFamily
  mutating: boolean
  status: 'ok' | 'error'
  errorClass?: string
  target?: string
  turn: number
}

/** 规则 3 用的"最近尝试"环（不受 progress 截断影响）。 */
interface AttemptEntry {
  tool: string
  status: 'ok' | 'error'
  errorClass?: string
}

interface SessionState {
  key: string
  /** 当前 turn（窗口按 turn 隔离）。 */
  turn: number
  pending: Map<string, PendingCall>
  /** 与会话事件合同一致：同一 seq 的重复投递必须零记录。 */
  seenSeq: BoundedSet<number>
  seenResults: BoundedSet<string>
  window: WindowEntry[]
  signalKeys: BoundedSet<string>
  recentAttempts: AttemptEntry[]
  /** 最近成功写入过的 target digest（READ_AFTER_WRITE 判定；命中后消费掉）。 */
  recentWriteTargets: string[]
  /** 连续成功读同一 target 的计数（POLLING 判定）。 */
  pollKey: string | undefined
  pollCount: number
  /** 连续测试迭代类 exec 的计数（TEST_ITERATION 豁免）。 */
  testIterStreak: number
  /** 本会话是否累计观测到 INVALID_ARGS（规则 3 可用性）。 */
  sawInvalidArgs: boolean
  /** 规则 3 是否已就当前状态发过信号（避免重复刷屏）。 */
  schemaAnnounced: boolean
  /** 上次上报给 audit 的规则 3 可用性（仅在变化时上报）。 */
  schemaRuleReported: boolean | undefined
  /** 两条能力缺口规则是否已上报过（每会话一次）。 */
  gapsReported: boolean
  counters: Counters
  byFamily: Record<ToolFamily, FamilyCounts>
  excluded: ExcludedCounts
  latencies: number[]
  lastActive: number
}

/** Trajectory 依赖：脱敏器 + 同步 emit 回调（index.ts 接到有界队列）。 */
export interface TrajectoryDeps {
  pseudonymizer: Pseudonymizer
  emit: (record: ToolRecord | ToolSignal | ToolRuleStatus) => void
}

/**
 * 工具轨迹采集 + 循环检测。
 *
 * 线程内单例，按 sessionKey 隔离状态（本机 `session.id` 与 agent 1:1，见 §3.3 的说明）。
 * 所有方法都是同步纯计算。
 */
export class Trajectory {
  readonly #deps: TrajectoryDeps
  readonly #sessions = new Map<string, SessionState>()
  readonly #byFamily = emptyFamilyCounts()
  readonly #counters = emptyCounters()
  readonly #errorHistogram = new Map<string, number>()
  readonly #excluded = emptyExcludedCounts()
  readonly #signalsByRule = emptyRuleCounts()
  readonly #latencies: number[] = []
  #sessionEvictions = 0
  #maxWindowSize = 0
  /** 全局是否累计观测到过 INVALID_ARGS（规则 3 可用性，status 用）。 */
  #sawInvalidArgs = false
  /** 信号去重键被淘汰的累计数（有界 set 的淘汰统计）。 */
  #signalKeysEvicted = 0

  constructor(deps: TrajectoryDeps) {
    this.#deps = deps
  }

  /** 规模统计（测试断言有界性）。 */
  get stats(): TrajectoryStats {
    return {
      sessions: this.#sessions.size,
      sessionEvictions: this.#sessionEvictions,
      toolCalls: this.#counters.calls,
      toolErrors: this.#counters.errors,
      abandoned: this.#counters.abandoned,
      maxWindowSize: this.#maxWindowSize,
      latencySamples: this.#latencies.length,
      signalKeysEvicted: this.#signalKeysEvicted,
    }
  }

  /**
   * 每条规则的可用性。
   *
   * **必须显式包含两条能力缺口**（`NO_USER_INTENT_SIGNAL`、`NO_PARENT_AGENT_SIGNAL`）：
   * 本机没有任何可靠信号能证明"重复是用户要求的"，也没有任何事件字段能证明父会话身份。
   */
  rules(): RuleAvailability[] {
    return ruleAvailability(this.#sawInvalidArgs)
  }

  /** 供 status 使用的纯内存摘要。 */

  /** 供 status 使用的纯内存摘要。 */
  summary(): TrajectorySummary {
    const sortedLatency = [...this.#latencies].sort((a, b) => a - b)
    const topErrorClasses = [...this.#errorHistogram.entries()]
      .map(([errorClass, count]) => ({ errorClass, count }))
      .sort((a, b) => (b.count - a.count !== 0 ? b.count - a.count : a.errorClass < b.errorClass ? -1 : 1))
      .slice(0, MAX_TOP_ERROR_CLASSES)
    const rules: Record<string, string> = {}
    for (const item of this.rules()) {
      rules[item.rule] = item.available ? 'available' : `unavailable:${item.reason ?? 'unknown'}`
    }
    return {
      toolCalls: this.#counters.calls,
      toolErrors: this.#counters.errors,
      errorRate: this.#counters.calls === 0 ? 0 : Math.round((this.#counters.errors / this.#counters.calls) * 10000) / 10000,
      abandoned: this.#counters.abandoned,
      byFamily: this.#cloneFamilyCounts(this.#byFamily),
      topErrorClasses,
      latency: { p50: percentile(sortedLatency, 50), p95: percentile(sortedLatency, 95), samples: sortedLatency.length },
      excluded: { ...this.#excluded },
      signals: { total: Object.values(this.#signalsByRule).reduce((sum, value) => sum + value, 0), byRule: { ...this.#signalsByRule } },
      sessions: { active: this.#sessions.size, evicted: this.#sessionEvictions },
      windowMax: this.#maxWindowSize,
      rules,
    }
  }

  /** 家族计数的深拷贝（避免外部改到内部状态）。 */
  #cloneFamilyCounts(source: Record<ToolFamily, FamilyCounts>): Record<ToolFamily, FamilyCounts> {
    return {
      read: { ...source.read },
      write: { ...source.write },
      exec: { ...source.exec },
      network: { ...source.network },
      other: { ...source.other },
    }
  }

  /**
   * 处理一条 `session/event`。只认 `tool/call` / `tool/result` / `turn/end`，
   * 其余事件直接返回（Step 1 的 Observer 已消费它们）。
   */
  handle(sessionId: string, event: SessionEvent): void {
    const envelope = asRecord(event)
    if (envelope === undefined) return
    const type = strField(envelope, 'type')
    const time = numField(envelope, 'time')
    if (type === undefined || time === undefined) return
    const data = asRecord(envelope.data) ?? {}
    if (type !== 'tool/call' && type !== 'tool/result' && type !== 'turn/end') return
    const raw = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'unknown'
    const sessionKey = this.#deps.pseudonymizer.session(raw)
    const state = this.#session(sessionKey, time)
    // 与 Observer 共用同一份事件去重语义：重放/重投相同 seq 不重复计数或伪造轨迹。
    const seq = numField(envelope, 'seq')
    if (seq !== undefined) {
      if (state.seenSeq.has(seq)) return
      state.seenSeq.add(seq)
    }
    if (type === 'tool/call') {
      this.#onCall(state, data, time)
      return
    }
    if (type === 'tool/result') {
      this.#onResult(state, data, time)
      return
    }
    this.#onTurnEnd(state, data, time)
  }

  /* ------------------------------ 会话状态 ------------------------------ */

  /** 会话状态取用/创建（超过 512 个按最久未活动淘汰）。 */
  #session(key: string, now: number): SessionState {
    const existing = this.#sessions.get(key)
    if (existing !== undefined) {
      existing.lastActive = now
      return existing
    }
    if (this.#sessions.size >= MAX_SESSIONS) this.#evictOldestSession()
    const state: SessionState = {
      key,
      turn: 0,
      pending: new Map(),
      seenSeq: new BoundedSet<number>(MAX_SEEN_SEQ),
      seenResults: new BoundedSet<string>(MAX_SEEN_RESULTS),
      window: [],
      signalKeys: new BoundedSet<string>(MAX_SIGNAL_KEYS),
      recentAttempts: [],
      recentWriteTargets: [],
      pollKey: undefined,
      pollCount: 0,
      testIterStreak: 0,
      sawInvalidArgs: false,
      schemaAnnounced: false,
      schemaRuleReported: undefined,
      gapsReported: false,
      counters: emptyCounters(),
      byFamily: emptyFamilyCounts(),
      excluded: emptyExcludedCounts(),
      latencies: [],
      lastActive: now,
    }
    this.#sessions.set(key, state)
    return state
  }

  /** 淘汰最久未活动的会话。 */
  #evictOldestSession(): void {
    let oldestKey: string | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, state] of this.#sessions) {
      if (state.lastActive < oldestAt) {
        oldestAt = state.lastActive
        oldestKey = key
      }
    }
    if (oldestKey !== undefined) {
      this.#sessions.delete(oldestKey)
      this.#sessionEvictions += 1
    }
  }

  /**
   * turn 变化时隔离窗口：把旧 turn 内未配对的 call 补成 `CALL_ABANDONED`，
   * 清空循环窗口与各类连续计数（"循环窗口按 turn 隔离"）。
   */
  #syncTurn(state: SessionState, turn: number, time: number): void {
    if (state.turn === turn) return
    const previous = state.turn
    state.turn = turn
    if (previous !== 0) this.#abandonCalls(state, previous, time)
    state.window.length = 0
    state.pollKey = undefined
    state.pollCount = 0
    state.testIterStreak = 0
  }

  /* ------------------------------ 事件处理 ------------------------------ */

  /** `tool/call`：只登记，**不产记录**。 */
  #onCall(state: SessionState, data: Record<string, unknown>, time: number): void {
    const turn = numField(data, 'turn')
    const step = numField(data, 'step') ?? 0
    if (turn === undefined) return
    this.#syncTurn(state, turn, time)
    const callId = strField(data, 'callId')
    if (callId === undefined) return
    const tool = strField(data, 'name') ?? 'unknown'
    const rawArguments = typeof data.arguments === 'string' ? data.arguments : ''
    const call = this.#deps.pseudonymizer.shortId(callId)
    state.pending.set(call, {
      t: time,
      tool,
      profile: this.#profile(tool, rawArguments),
      args: this.#digestArgs(tool, rawArguments),
      turn,
      step,
    })
    // 有界：崩溃/取消导致未配对堆积时丢最旧，不在内存里无界增长。
    while (state.pending.size > MAX_PENDING_CALLS) {
      const oldest = state.pending.keys().next()
      if (oldest.done === true) break
      state.pending.delete(oldest.value)
    }
  }

  /** `tool/result`：产出轨迹记录（同一 callId 重复投递只产一条）。 */
  #onResult(state: SessionState, data: Record<string, unknown>, time: number): void {
    const message = asRecord(data.message)
    const source = asRecord(message?.source)
    const callId = strField(source, 'callId') ?? strField(message, 'toolCallId')
    if (callId === undefined) return
    const call = this.#deps.pseudonymizer.shortId(callId)
    // 幂等：同一 callId 的 result 重复投递（重放/重投）只产一条记录。
    if (state.seenResults.has(call)) return
    state.seenResults.add(call)
    const pending = state.pending.get(call)
    if (pending !== undefined) state.pending.delete(call)
    const turn = numField(data, 'turn') ?? pending?.turn
    const step = pending?.step ?? numField(data, 'step') ?? 0
    if (turn === undefined) return
    this.#syncTurn(state, turn, time)

    const error = asRecord(data.error)
    const errorClass = strField(error, 'code')
    const isError = message?.isError === true || errorClass !== undefined
    const tool = pending?.tool ?? 'unknown'
    const profile: CallProfile = pending?.profile ?? { family: 'other', mutating: true }
    const record: ToolRecord = {
      kind: 'tool',
      v: 1,
      t: time,
      session: state.key,
      agent: state.key,
      turn,
      step,
      call,
      tool,
      family: profile.family,
      mutating: profile.mutating,
      args: pending?.args ?? this.#digestArgs(tool, ''),
      status: isError ? 'error' : 'ok',
    }
    if (profile.target !== undefined) {
      record.target = profile.target
      if (profile.targetKind !== undefined) record.targetKind = profile.targetKind
    }
    if (errorClass !== undefined) record.errorClass = errorClass
    if (pending !== undefined) record.durationMs = Math.max(0, time - pending.t)
    this.#deps.emit(record)
    this.#track(state, record, profile)
  }

  /** `turn/end`：补齐未配对的 call，清窗口，上报规则可用性。 */
  #onTurnEnd(state: SessionState, data: Record<string, unknown>, time: number): void {
    const turn = numField(data, 'turn') ?? state.turn
    this.#abandonCalls(state, turn, time)
    state.window.length = 0
    state.pollKey = undefined
    state.pollCount = 0
    state.testIterStreak = 0
    this.#reportRuleStatus(state, time)
  }

  /** 把某 turn 内未配对的 call 补成 `CALL_ABANDONED`（每次最多 32 条）。 */
  #abandonCalls(state: SessionState, turn: number, time: number): void {
    const orphans: Array<[string, PendingCall]> = []
    for (const [key, call] of state.pending) {
      if (call.turn === turn) orphans.push([key, call])
    }
    // 无论是否超过上限都要从 pending 里移除，避免永远残留。
    for (const [key] of orphans) state.pending.delete(key)
    const limited = orphans.slice(0, MAX_ABANDONED_PER_TURN)
    for (const [call, pendingCall] of limited) {
      const record: ToolRecord = {
        kind: 'tool',
        v: 1,
        t: time,
        session: state.key,
        agent: state.key,
        turn: pendingCall.turn,
        step: pendingCall.step,
        call,
        tool: pendingCall.tool,
        family: pendingCall.profile.family,
        mutating: pendingCall.profile.mutating,
        args: pendingCall.args,
        status: 'error',
        errorClass: 'CALL_ABANDONED',
      }
      if (pendingCall.profile.target !== undefined) {
        record.target = pendingCall.profile.target
        if (pendingCall.profile.targetKind !== undefined) record.targetKind = pendingCall.profile.targetKind
      }
      this.#deps.emit(record)
      this.#track(state, record, pendingCall.profile)
    }
  }

  /** args digest 的规范化输入：`tool + '\0' + 稳定键序 JSON`（超 256 KiB 截断）。 */
  #digestArgs(tool: string, rawArguments: string): string {
    const parsed = parseArguments(rawArguments)
    const normalized = parsed === undefined ? rawArguments : stableStringify(parsed)
    return this.#deps.pseudonymizer.argsDigest(`${tool}\0${truncateBytes(normalized, MAX_ARGS_BYTES)}`)
  }

  /**
   * 工具画像 + **target digest**。
   *
   * `profileForCall` 返回的是规范化原文（路径/verb/url/query）；这里立刻 HMAC 成
   * 摘要，之后的任何状态与记录里都只有摘要。规范化原文只活在这个函数栈上。
   */
  #profile(tool: string, rawArguments: string): CallProfile {
    const profile = profileForCall(tool, rawArguments)
    if (profile.target !== undefined) {
      profile.target = this.#deps.pseudonymizer.pseudonym('target', profile.target)
    }
    return profile
  }

  /* ------------------------------ 统计与规则 ------------------------------ */

  /** 更新统计、尝试环、排除判定与循环窗口。 */
  #track(state: SessionState, record: ToolRecord, profile: CallProfile): void {
    // ---- 计数 ----
    state.counters.calls += 1
    this.#counters.calls += 1
    const family = record.family
    state.byFamily[family].calls += 1
    this.#byFamily[family].calls += 1
    if (record.status === 'error') {
      state.counters.errors += 1
      this.#counters.errors += 1
      state.byFamily[family].errors += 1
      this.#byFamily[family].errors += 1
    }
    if (record.errorClass !== undefined) this.#bumpErrorClass(record.errorClass)
    if (record.errorClass === 'CALL_ABANDONED') {
      state.counters.abandoned += 1
      this.#counters.abandoned += 1
    }
    if (record.errorClass === 'INVALID_ARGS') {
      state.sawInvalidArgs = true
      this.#sawInvalidArgs = true
    }
    if (record.durationMs !== undefined) {
      pushBounded(state.latencies, record.durationMs, MAX_SESSION_LATENCY_SAMPLES)
      pushBounded(this.#latencies, record.durationMs, MAX_LATENCY_SAMPLES)
    }

    // ---- 规则 3 的"最近尝试"环（不受 progress 截断影响）----
    const attempt: AttemptEntry = { tool: record.tool, status: record.status }
    if (record.errorClass !== undefined) attempt.errorClass = record.errorClass
    state.recentAttempts.push(attempt)
    while (state.recentAttempts.length > MAX_ATTEMPT_RING) state.recentAttempts.shift()
    this.#checkSchemaStreak(state, record)

    // ---- 排除判定（排除的记录不进循环窗口、也不算 progress）----
    const excluded = this.#classifyExclusion(state, record, profile)
    if (excluded !== undefined) {
      state.excluded[excluded] += 1
      this.#excluded[excluded] += 1
      return
    }

    // ---- 进展（progress）截断窗口：成功写入 / 成功网络请求 ----
    // 注意：**不清空 testIterStreak**——测试迭代的成功 exec 本身就是 progress，
    // 若在这里清零，"连续 5 条测试迭代"的豁免永远累计不起来。
    const progress = record.status === 'ok' && (record.mutating || record.family === 'network')
    if (progress) {
      state.window.length = 0
      return
    }

    state.window.push({
      tool: record.tool,
      args: record.args,
      family: record.family,
      mutating: record.mutating,
      status: record.status,
      ...(record.errorClass !== undefined ? { errorClass: record.errorClass } : {}),
      ...(record.target !== undefined ? { target: record.target } : {}),
      turn: record.turn,
    })
    while (state.window.length > MAX_TRAJECTORY_WINDOW) state.window.shift()
    if (state.window.length > this.#maxWindowSize) this.#maxWindowSize = state.window.length
    this.#evaluate(state, record)
  }

  /** errorClass 直方图（最多 16 个键，超出归 `OTHER`）。 */
  #bumpErrorClass(errorClass: string): void {
    const known = this.#errorHistogram.get(errorClass)
    if (known !== undefined) {
      this.#errorHistogram.set(errorClass, known + 1)
      return
    }
    // 键数到顶（预留 OTHER 的位置）后，新错误类一律归 OTHER，保证键数 ≤ 16。
    if (this.#errorHistogram.has('OTHER') || this.#errorHistogram.size >= MAX_ERROR_CLASS_KEYS - 1) {
      this.#errorHistogram.set('OTHER', (this.#errorHistogram.get('OTHER') ?? 0) + 1)
      return
    }
    this.#errorHistogram.set(errorClass, 1)
  }

  /**
   * 规则 3 `SCHEMA_FAILURE_STREAK`：最近 10 次尝试中 ≥3 条 `INVALID_ARGS`。
   *
   * 只在**跨越阈值**时发一次（避免同一段连续失败每次尝试都刷一条），
   * 计数回落到 3 以下后允许再次触发。
   */
  #checkSchemaStreak(state: SessionState, record: ToolRecord): void {
    let invalidCount = 0
    const tools: string[] = []
    for (const attempt of state.recentAttempts) {
      if (attempt.errorClass !== 'INVALID_ARGS') continue
      invalidCount += 1
      if (!tools.includes(attempt.tool)) tools.push(attempt.tool)
    }
    if (invalidCount < 3) {
      state.schemaAnnounced = false
      return
    }
    if (state.schemaAnnounced) return
    state.schemaAnnounced = true
    this.#signal(state, TRAJECTORY_RULES.schemaStreak, record.turn, record.t, {
      window: state.recentAttempts.length,
      count: invalidCount,
      tools,
      targets: [],
      errorClasses: ['INVALID_ARGS'],
    })
  }

  /**
   * 排除判定（`EXCLUDED_*`）。返回排除类型（并累加），`undefined` 表示正常记录。
   *
   * 顺序：READ_AFTER_WRITE > POLLING > TEST_ITERATION（三者按 family 基本互斥）。
   */
  #classifyExclusion(
    state: SessionState,
    record: ToolRecord,
    profile: CallProfile,
  ): 'readAfterWrite' | 'polling' | 'testIteration' | undefined {
    const isSuccessfulRead = record.family === 'read' && record.status === 'ok' && record.target !== undefined
    const isSuccessfulWrite = record.family === 'write' && record.status === 'ok' && record.target !== undefined

    // POLLING 的连续读计数：任何非"成功读同一 target"都打断连续。
    if (isSuccessfulRead) {
      const key = `${record.tool}\u0000${record.target ?? ''}`
      if (state.pollKey === key) {
        state.pollCount += 1
      } else {
        state.pollKey = key
        state.pollCount = 1
      }
    } else {
      state.pollKey = undefined
      state.pollCount = 0
    }

    // TEST_ITERATION 的连续计数：只对测试迭代类 exec 的连续调用累加。
    const isTestIteration =
      record.family === 'exec' &&
      profile.verb !== undefined &&
      TEST_ITERATION_VERBS.includes(profile.verb) &&
      record.status === 'ok'
    state.testIterStreak = isTestIteration ? state.testIterStreak + 1 : 0

    // 成功写入登记到"最近写过的 target"（READ_AFTER_WRITE 判定用）。
    if (isSuccessfulWrite && record.target !== undefined) {
      state.recentWriteTargets.push(record.target)
      while (state.recentWriteTargets.length > MAX_RECENT_WRITES) state.recentWriteTargets.shift()
    }

    // EXCLUDED_READ_AFTER_WRITE：write/edit 成功后对同一 path 的 read（正常改后重读）。
    if (isSuccessfulRead && record.target !== undefined) {
      const index = state.recentWriteTargets.indexOf(record.target)
      if (index >= 0) {
        state.recentWriteTargets.splice(index, 1)
        return 'readAfterWrite'
      }
    }

    // EXCLUDED_POLLING：同一 read target 连续 ≥3 次成功且期间无 progress（已知轮询）。
    if (isSuccessfulRead && record.target !== undefined && state.pollCount >= 3) {
      // 前两条"其实也是轮询"：把它们从窗口尾部摘掉，不让轮询污染循环判定。
      while (state.window.length > 0) {
        const last = state.window[state.window.length - 1]
        if (last === undefined) break
        if (last.family !== 'read' || last.status !== 'ok' || last.target !== record.target) break
        state.window.pop()
      }
      return 'polling'
    }

    // EXCLUDED_TEST_ITERATION：连续测试迭代类 exec，最多豁免 5 条（第 2..6 条），
    // 超过后不再豁免（长跑测试的重复执行可能是真问题，不能无限豁免）。
    if (isTestIteration && state.testIterStreak >= 2 && state.testIterStreak <= 6) return 'testIteration'

    return undefined
  }

  /** 四条规则（1 / 2 / 4a / 4b）的窗口检查；规则 3 在 #track 里单独做。 */
  #evaluate(state: SessionState, record: ToolRecord): void {
    const window = state.window
    const turn = record.turn
    if (window.length >= 3) {
      const first = window[window.length - 3]
      const second = window[window.length - 2]
      const last = window[window.length - 1]
      if (first !== undefined && second !== undefined && last !== undefined) {
        const allFailed = first.status === 'error' && second.status === 'error' && last.status === 'error'
        const sameClass =
          first.errorClass !== undefined && first.errorClass === second.errorClass && second.errorClass === last.errorClass
        // 规则 1：同样的 (tool, args, errorClass) 连续 3 次（窗口已由 progress 截断，天然"中间无进展"）。
        if (allFailed && sameClass && first.tool === second.tool && second.tool === last.tool && first.args === second.args && second.args === last.args) {
          this.#signal(state, TRAJECTORY_RULES.repeatFailure, turn, record.t, {
            window: 3,
            count: 3,
            tools: [last.tool],
            targets: collectTargets([first, second, last]),
            errorClasses: [last.errorClass ?? 'UNKNOWN'],
          })
        }
        // 规则 4a：同一 target 连续 3 次 write/edit 失败。
        if (
          allFailed &&
          first.family === 'write' &&
          second.family === 'write' &&
          last.family === 'write' &&
          first.target !== undefined &&
          first.target === second.target &&
          second.target === last.target
        ) {
          this.#signal(state, TRAJECTORY_RULES.repeatEditFailure, turn, record.t, {
            window: 3,
            count: 3,
            tools: unique([first.tool, second.tool, last.tool]),
            targets: collectTargets([first, second, last]),
            errorClasses: uniqueClass([first, second, last]),
          })
        }
        // 规则 4b：同一 errorClass 连续 3 次（跨工具也算）。
        if (allFailed && sameClass) {
          this.#signal(state, TRAJECTORY_RULES.sameErrorNoAdjust, turn, record.t, {
            window: 3,
            count: 3,
            tools: unique([first.tool, second.tool, last.tool]),
            targets: collectTargets([first, second, last]),
            errorClasses: [last.errorClass ?? 'UNKNOWN'],
          })
        }
      }
    }

    // 规则 2a：最近 6 条内出现连续 3 轮 A B A B A B（A ≠ B，按 (tool,args) 判等）。
    if (window.length >= 6) {
      const tail = window.slice(-6)
      const [a0, a1, a2, a3, a4, a5] = tail
      if (
        a0 !== undefined &&
        a1 !== undefined &&
        a2 !== undefined &&
        a3 !== undefined &&
        a4 !== undefined &&
        a5 !== undefined &&
        sameCall(a0, a2) &&
        sameCall(a2, a4) &&
        sameCall(a1, a3) &&
        sameCall(a3, a5) &&
        !sameCall(a0, a1)
      ) {
        this.#signal(state, TRAJECTORY_RULES.patternAB, turn, record.t, {
          window: 6,
          count: 3,
          tools: unique([a0.tool, a1.tool]),
          targets: collectTargets([a0, a1]),
          errorClasses: uniqueClass([a0, a1]),
        })
      }
    }

    // 规则 2b：最近 9 条内出现连续 3 轮 A B C A B C A B C（A/B/C 两两不同）。
    if (window.length >= 9) {
      const tail = window.slice(-9)
      const [b0, b1, b2, b3, b4, b5, b6, b7, b8] = tail
      if (
        b0 !== undefined &&
        b1 !== undefined &&
        b2 !== undefined &&
        b3 !== undefined &&
        b4 !== undefined &&
        b5 !== undefined &&
        b6 !== undefined &&
        b7 !== undefined &&
        b8 !== undefined &&
        sameCall(b0, b3) &&
        sameCall(b3, b6) &&
        sameCall(b1, b4) &&
        sameCall(b4, b7) &&
        sameCall(b2, b5) &&
        sameCall(b5, b8) &&
        !sameCall(b0, b1) &&
        !sameCall(b1, b2) &&
        !sameCall(b0, b2)
      ) {
        this.#signal(state, TRAJECTORY_RULES.patternABC, turn, record.t, {
          window: 9,
          count: 3,
          tools: unique([b0.tool, b1.tool, b2.tool]),
          targets: collectTargets([b0, b1, b2]),
          errorClasses: uniqueClass([b0, b1, b2]),
        })
      }
    }
  }

  /**
   * 发一条循环信号（同一 `(turn, rule, tools 排序后 join)` 在同一 turn 内只发一次）。
   */
  #signal(
    state: SessionState,
    rule: ToolRule,
    turn: number,
    t: number,
    evidence: { window: number; count: number; tools: string[]; targets: string[]; errorClasses: string[] },
  ): void {
    const key = `${String(turn)}\u0000${rule}\u0000${[...evidence.tools].sort().join(',')}`
    if (state.signalKeys.has(key)) return
    const evictedBefore = state.signalKeys.evicted
    state.signalKeys.add(key)
    if (state.signalKeys.evicted > evictedBefore) {
      this.#signalKeysEvicted += state.signalKeys.evicted - evictedBefore
    }
    const record: ToolSignal = {
      kind: 'tool-signal',
      v: 1,
      t,
      session: state.key,
      agent: state.key,
      turn,
      rule,
      evidence: {
        window: evidence.window,
        count: evidence.count,
        tools: evidence.tools,
        targets: evidence.targets.slice(0, MAX_SIGNAL_TARGETS),
        errorClasses: evidence.errorClasses,
      },
      severity: 'signal',
    }
    state.counters.signals += 1
    this.#signalsByRule[rule] += 1
    this.#deps.emit(record)
  }

  /**
   * 上报规则可用性（audit）：
   * - 规则 3：仅在可用性**变化**时上报（`available:false` 带 `NO_VALIDATION_EVENT_SOURCE`）；
   * - 两条能力缺口：每个会话上报一次（`NO_USER_INTENT_SIGNAL` / `NO_PARENT_AGENT_SIGNAL`）。
   */
  #reportRuleStatus(state: SessionState, time: number): void {
    const schemaAvailable = state.sawInvalidArgs
    if (state.schemaRuleReported !== schemaAvailable) {
      const record: ToolRuleStatus = {
        kind: 'tool-rule-status',
        v: 1,
        t: time,
        session: state.key,
        rule: TRAJECTORY_RULES.schemaStreak,
        available: schemaAvailable,
      }
      if (!schemaAvailable) record.reason = 'NO_VALIDATION_EVENT_SOURCE'
      this.#deps.emit(record)
      state.schemaRuleReported = schemaAvailable
    }
    if (state.gapsReported) return
    state.gapsReported = true
    this.#deps.emit({
      kind: 'tool-rule-status',
      v: 1,
      t: time,
      session: state.key,
      rule: TRAJECTORY_RULES.userIntent,
      available: false,
      reason: 'NO_USER_INTENT_SIGNAL',
    })
    this.#deps.emit({
      kind: 'tool-rule-status',
      v: 1,
      t: time,
      session: state.key,
      rule: TRAJECTORY_RULES.parentAgent,
      available: false,
      reason: 'NO_PARENT_AGENT_SIGNAL',
    })
  }
}

/** 两条窗口记录是否按 `(tool, args)` 判等（规则 2 的 A/B/C 判等键）。 */
function sameCall(left: WindowEntry, right: WindowEntry): boolean {
  return left.tool === right.tool && left.args === right.args
}

/** 去重保序。 */
function unique(values: readonly string[]): string[] {
  const result: string[] = []
  for (const value of values) if (!result.includes(value)) result.push(value)
  return result
}

/** 收集窗口记录里的 target digest（去重、最多 3 个）。 */
function collectTargets(entries: readonly WindowEntry[]): string[] {
  const targets: string[] = []
  for (const entry of entries) {
    if (entry.target !== undefined && !targets.includes(entry.target)) targets.push(entry.target)
  }
  return targets.slice(0, MAX_SIGNAL_TARGETS)
}

/** 收集窗口记录里的 errorClass（去重）。 */
function uniqueClass(entries: readonly WindowEntry[]): string[] {
  const classes: string[] = []
  for (const entry of entries) {
    if (entry.errorClass !== undefined && !classes.includes(entry.errorClass)) classes.push(entry.errorClass)
  }
  return classes
}

/**
 * 规则可用性表（status 与 audit 共用）。
 *
 * 两条能力缺口是**必须显式报告的事实**，不是"暂时没实现"：
 * - `NO_USER_INTENT_SIGNAL`：`session/event` 不携带任何用户意图字段，无法区分
 *   "模型在死循环"与"用户明确要求重复"；
 * - `NO_PARENT_AGENT_SIGNAL`：`session/event` 的回调只给 `session`，父会话身份需要
 *   `ctx.subagents.rootOf()`，而该 API 不在事件里。
 */
function ruleAvailability(sawInvalidArgs: boolean): RuleAvailability[] {
  return [
    { rule: TRAJECTORY_RULES.repeatFailure, available: true },
    { rule: TRAJECTORY_RULES.patternAB, available: true },
    { rule: TRAJECTORY_RULES.patternABC, available: true },
    sawInvalidArgs
      ? { rule: TRAJECTORY_RULES.schemaStreak, available: true }
      : { rule: TRAJECTORY_RULES.schemaStreak, available: false, reason: 'NO_VALIDATION_EVENT_SOURCE' },
    { rule: TRAJECTORY_RULES.repeatEditFailure, available: true },
    { rule: TRAJECTORY_RULES.sameErrorNoAdjust, available: true },
    // 能力缺口：本机无可靠"用户明确要求重复"信号。
    { rule: TRAJECTORY_RULES.userIntent, available: false, reason: 'NO_USER_INTENT_SIGNAL' },
    // 能力缺口：`session/event` 不携带 agent 对象，无法用 `ctx.subagents.rootOf()` 证明父子关系。
    { rule: TRAJECTORY_RULES.parentAgent, available: false, reason: 'NO_PARENT_AGENT_SIGNAL' },
  ]
}

/** store 尚未就绪 / 无事件时的空摘要（status 用，保证字段形状恒定）。 */
export function emptyTrajectorySummary(): TrajectorySummary {
  const rules: Record<string, string> = {}
  for (const item of ruleAvailability(false)) {
    rules[item.rule] = item.available ? 'available' : `unavailable:${item.reason ?? 'unknown'}`
  }
  return {
    toolCalls: 0,
    toolErrors: 0,
    errorRate: 0,
    abandoned: 0,
    byFamily: emptyFamilyCounts(),
    topErrorClasses: [],
    latency: { p50: null, p95: null, samples: 0 },
    excluded: emptyExcludedCounts(),
    signals: { total: 0, byRule: emptyRuleCounts() },
    sessions: { active: 0, evicted: 0 },
    windowMax: 0,
    rules,
  }
}
