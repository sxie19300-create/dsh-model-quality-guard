/**
 * MQG（DSH Model Quality Guard）Step 1 的结构化本地类型。
 *
 * 为什么手写而不是 import DSH 的类型：本机是 Desktop 打包版（DSH 0.2.2-rc.5），
 * `lib/types/` 只有 `.js`、没有 `.d.ts`，从插件里 import DSH 包的类型属于私有导入，
 * 规格明确禁止。因此这里按 SPEC-STEP1.md §2 逐字抄下**已核实**的运行时形状，
 * 运行时行为只依赖这些字段。
 *
 * 运行时唯一真实导入的第三方包是 `@deepseek-ai/dsh-atomic-write`（见 state.ts）。
 * 注意：本文件是纯类型文件，被其他模块 `import type` 引用；因为 Node 24 在测试中
 * 直接运行 `.ts`，type-only import 会被类型剥离掉，不会触发 `.js` 路径解析。
 */

/* ------------------------------------------------------------------ *
 * §2.1 DSH 契约副本
 * ------------------------------------------------------------------ */

/** 一次模型请求的 token 用量。`inputTokens` 已扣除 cache（见 §2.2-7）。 */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** 结构化的模型失败信息（`llm/retry.failure` / `turn/end.reason.error`）。 */
export interface LlmFailure {
  message: string
  code: string
  status?: number
  providerRetryAfterMs?: number
  requestId?: string
}

/** `request/header.data.header.config`。 */
export interface EpochHeaderConfig {
  provider: string
  model: string
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
  stop?: string[]
}

/** `request/header.data.header`。 */
export interface EpochHeader {
  config: EpochHeaderConfig
  adapterDefaults?: { reasoningEffort?: true; maxTokens?: true }
  tools?: unknown[]
}

/** `request/context` 事件的数据体。 */
export interface RequestContext {
  provider: string
  model: string
  contextWindow?: number
  systemPromptUpdate?: string
}

/**
 * 流式块。**只有 `usage` 与 `finish` 允许被读取**；`text-delta` / `reasoning-delta`
 * 等携带模型正文的变体虽然在此声明（保持契约完整性），但实现里一律不访问其内容字段，
 * 更不落盘（见 observe.ts 的注释与测试 17）。
 */
export type StreamChunk =
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: { kind: string }; replayState?: unknown }
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'block-end'; index: number; block: unknown }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }

/**
 * 持久化的流式记录。`text-chunks` / `reasoning-chunks` / `tool-call-chunks` 携带正文
 * 或工具参数原文，**只允许在类型上声明，禁止读取内容字段**。只有 `chunk` 变体里
 * 的 `usage` / `finish` 是我们需要的。
 */
export type AssistantStreamRecord =
  | { type: 'text-chunks'; time: number; text: string }
  | { type: 'reasoning-chunks'; time: number; text: string }
  | { type: 'tool-call-chunks'; time: number; id: string; name?: string; argumentsChunks: string[] }
  | { type: 'chunk'; time: number; chunk: StreamChunk }

/** `turn/end.data.reason`。`error` 只在 `kind === 'error'` 时存在。 */
export interface TurnEndReason {
  kind: string
  error?: LlmFailure
  [k: string]: unknown
}

/** `assistant/message.data.message`：只读 `source`，绝不读正文。 */
export interface AssistantMessage {
  source?: { provider?: string; model?: string }
  [k: string]: unknown
}

/** `assistant/message` 事件数据体。 */
export interface AssistantMessageData {
  turn: number
  step: number
  message: AssistantMessage
  stream: AssistantStreamRecord[]
  usage?: TokenUsage
  interrupted?: true
}

/** `assistant/attempt` 事件数据体：没有顶层 usage，只能从 stream 取（§2.2-3）。 */
export interface AssistantAttemptData {
  turn: number
  step: number
  stream: AssistantStreamRecord[]
}

/** `llm/retry` 事件数据体。重试路径的结构化错误在这里（§2.2-4）。 */
export interface LlmRetryData {
  retryId: string
  turn: number
  step: number
  provider: string
  mode: 'normal' | 'always'
  policyKey: string
  retry: number
  maxRetries?: number
  delayMs: number
  failure: LlmFailure
}

/** `llm/retry-started` 事件数据体。 */
export interface LlmRetryStartedData {
  retryId: string
  turn: number
  step: number
  retry: number
}

/**
 * `session/event` 信封。`seq` 会话内单调递增且唯一 —— 幂等去重的权威键；
 * `time` 是 Unix epoch 毫秒，延迟计算只用它，不用 `Date.now()`。
 */
export interface SessionEvent<D = Record<string, unknown>> {
  type: string
  seq: number
  time: number
  data: D
}

/* ------------------------------------------------------------------ *
 * §3 记录类型
 * ------------------------------------------------------------------ */

/** 协议族：由 provider 名静态映射（见 observe.ts 的 PROVIDER_PROTOCOL）。 */
export type Protocol = 'anthropic-messages' | 'openai-completions' | 'unknown'

/**
 * usage 各桶。字段可能整体缺失（适配器没给或字段不存在），因此全部可选：
 * **缺失 = 键不存在**，与"值为 0"严格区分（§2.2-8）。
 */
export interface UsageBuckets {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** usage 来源：`message` = `data.usage`；`stream` = 流里最后一个 usage chunk；`none`。 */
export type UsageSource = 'message' | 'stream' | 'none'

/** 一致性判定结果。 */
export type UsageVerdict = 'consistent' | 'disagrees' | 'unverifiable' | 'no-usage'

/**
 * telemetry.jsonl 的主记录：每次真实模型 attempt 一条。
 * 用显式字面量对象构造（禁止 spread 来源对象），防止字段泄漏。
 */
export interface UsageRecord {
  kind: 'usage'
  v: 1
  /** 事件 `time`（Unix epoch 毫秒）。 */
  t: number
  routeKey: string
  session: string
  /** 本机 agent 与 session 1:1，取同一个 pseudonym（见 observe.ts 注释）。 */
  agent: string
  turn: number
  step: number
  /** 1-based attempt 序号（同一 `turn:step` 内递增）。 */
  attempt: number
  /** 该 durable 事件的 seq。 */
  seq: number
  eventType: 'assistant/message' | 'assistant/attempt'
  provider?: string
  model?: string
  /** 本机没有端点字段，恒 false（§3.2）。 */
  endpointKnown: boolean
  modelVersionKnown: boolean
  protocol: Protocol
  finishReason?: string
  interrupted?: true
  usageSource: UsageSource
  normalized?: UsageBuckets
  /** V0.3：同一 attempt 的顶层 / 流内 usage 口径冲突字段（逗号分隔）。 */
  usageConflict?: string
  latencyMs?: number
  errorClass?: string
  errorStatus?: number
  /** `pseudonym('request', LlmFailure.requestId)`。 */
  requestId?: string
  retryIndex: number
  afterFailureCode?: string
  verdict: UsageVerdict
  /** 稳定排序（字典序）的检查标记。 */
  checks: string[]
  countsAsCapabilitySample: boolean
}

/**
 * audit.jsonl 的归属记录：`turn/end` 的 `error` / `aborted` 归因到该 turn 的最后一条
 * attempt。telemetry 行 append-only，不做事后改写。
 */
export interface ErrorAttribution {
  kind: 'error-attribution' | 'abort-attribution'
  v: 1
  t: number
  session: string
  turn: number
  step: number
  /** 被归因的 attempt 事件的 seq。 */
  seq: number
  errorClass?: string
  errorStatus?: number
  requestId?: string
}

/** `open()` 报告的尾部半行修复。 */
export interface Repair {
  kind: 'tail-repair'
  t: number
  /** 残片字节数（UTF-8）。 */
  bytes: number
  /** 残片 sha256（hex）。 */
  sha256: string
  /** 残片字符数（不含任何正文判定，仅长度）。 */
  previewLength: number
}

/** state.jsonl 的首条元记录：hashKey 只存这里，绝不进 telemetry/audit。 */
export interface TelemetryMeta {
  kind: 'meta'
  v: 1
  /** 32 字节随机密钥的 base64。 */
  hashKey: string
}

/** state.jsonl 的 store 版本记录（首次创建时写一次）。 */
export interface StoreVersionRecord {
  kind: 'store'
  v: 1
  t: number
  store: 'model-quality-guard'
}

/* ------------------------------------------------------------------ *
 * §3.7 配置与 Cordis 最小接口
 * ------------------------------------------------------------------ */

/** `/mqg` 全部配置。Step 1 只用到 `enabled` / `storeDir` / `activeAuditEnabled`。 */
export interface MqgConfig {
  maxRoutineRequestsPerDay: number
  maxProbeInputTokens: number
  maxProbeOutputTokens: number
  maxOfficialCostPerDayUSD: number
  maxOfficialCostPerMonthUSD: number
  maxGoAuditAllowancePercent: number
  minRemainingGoAllowancePercent: number
  allowExtraUsage: boolean
  allowPaidFallback: boolean
  enabled: boolean
  storeDir: string
  activeAuditEnabled: boolean
  /**
   * 是否把 `/mqg unlock` 当作**人工授权**。
   *
   * 本机 DSH 命令不携带可校验的发起者身份（Step 0 已核实），因此默认 `false`：
   * unlock 一律返回 `OPERATOR_UNVERIFIED`，门禁只拒不放。用户显式改成 `true`
   * 表示"我知道这个信号不可验证、但我接受由本会话显式命令来放行"，
   * status 会同时显示 `operator: unverified` 与 `unlock: command-asserted`。
   */
  unlockOperatorVerified: boolean
  /**
   * **仅供本机验收使用**：把这些 provider 的路由当作 `DEGRADED` 处理。
   *
   * 为什么需要：规格 Step 4 要求在真宿主上验证"拒绝确实阻止执行体"，而正常触发
   * DEGRADED 需要跑完 L1→L2 整条探针链（会真实花额度）。这个开关让验收可以在不
   * 花钱的情况下把门禁激活。
   *
   * 安全性：它**只能让门禁更严格**（多加一个降级路由），永远不能把门禁关掉或放行
   * 任何东西。非空时 `/mqg status` 会显式标注 `debug: FORCED-DEGRADED`，不会静默生效。
   * 默认空数组（生产不启用）。
   */
  debugForceDegradedProviders: string[]

  /* ---- Step 6：探针两侧路由与预算事实 ---- */

  /** Go 侧探针路由（provider）。 */
  goProvider: string
  /** Go 侧探针路由（model）。 */
  goModel: string
  /** Go 侧 reasoning 档位；必须与官方侧一致才可比。 */
  goReasoningEffort: string
  /** 官方侧探针路由（provider）。 */
  officialProvider: string
  /** 官方侧探针路由（model）。 */
  officialModel: string
  /** 官方侧 reasoning 档位。 */
  officialReasoningEffort: string
  /**
   * 用户声明的"一轮探针最多占用 Go 受限窗口额度的百分比"。0 = 未知。
   *
   * Go 的额度窗口本机**无法查询**（无接口），因此这个值只能由用户提供。
   * 为 0 时所有需要 Go 请求的真实审计都会被拒绝。
   */
  goRoundAllowancePercent: number
  /** 用户声明的 Go 剩余额度百分比（仅用于提示，不参与拒绝判定）。 */
  goRemainingPercent: number
  /**
   * 官方输入单价（**美元 / 百万 token**）。0 = 使用内置价目表。
   *
   * 默认 0 表示"按 `officialModel` + 时段 + 汇率从 `pricing.ts` 自动换算"，
   * 用户不需要自己查价格。只有价目表里没有该模型时才需要手工填；
   * 否则真实官方审计会以 `COST_UNCOMPUTABLE` 被拒绝（保守方向）。
   */
  officialInputUSDPerMTok: number
  /** 官方输出单价（美元 / 百万 token）。0 = 使用内置价目表。 */
  officialOutputUSDPerMTok: number
  /** 人民币兑美元汇率（只用于把内置的官方人民币价换算成预算用的美元）。 */
  cnyPerUsd: number
  /** 官方计价时段：`peak`（默认，预留取最坏）或 `off-peak`。 */
  officialPriceWindow: 'peak' | 'off-peak'

  /* ---- V0.3：Reasoning 双轨采集 ---- */

  /**
   * 是否启用 Proxy 双轨采集（**默认 false**）。
   *
   * 启用后只在可信 Usage 缺失 reasoning 字段时，同步、局部、有界地统计可见思考文本
   * 的 UTF-8 字节数；不保存正文、不缓存正文、不计算正文哈希、不输出正文。
   */
  reasoningProxyEnabled: boolean

  /* ---- V0.3.2：有界保留与定时压缩 ---- */

  /** telemetry / audit 记录的最大保留天数（默认 30）。 */
  retentionDays: number
  /** 维护定时器周期，分钟（默认 60；最小 1）。 */
  retentionIntervalMinutes: number
  /** telemetry.jsonl 的字节上限（默认 8 MiB，按最新记录保留）。 */
  telemetryMaxBytes: number
  /** audit.jsonl 的非预算记录软上限（默认 8 MiB）；预算记录安全优先。 */
  auditMaxBytes: number
}

/** 命令返回体：不抛异常，统一用这个形状。 */
export type CommandResult = { kind: 'success'; text: string } | { kind: 'error'; text: string }

/** 命令调用参数（本机核实的最小结构副本）。 */
export interface CommandInvocation {
  /** 活 Agent（Step 1 不读取，仅保留形状）。 */
  agent?: unknown
  /** 原始输入字符串。 */
  rawInput: string
}

/** 命令定义（本机核实的最小结构副本）。 */
export interface CommandDefinition {
  name: string
  description: string
  input?: { hint: string }
  handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
}

/** 模型可见内容块（只用到 text，其余类型不参与本插件）。 */
export type ContentBlock = { type: 'text'; text: string }

/**
 * 工具自有的权威输出契约（本机核实，`dsh-tools/src/contracts.ts:17-24`）。
 *
 * **注意**：`schema` 会被真实校验器逐条施加到 `execute` 返回的每一个成功值上，
 * 所以它必须与返回值的实际形状一致；`render` 负责把该值投影成模型可见内容。
 */
export interface ToolOutputDefinition {
  schema: Record<string, unknown>
  render(args: unknown, value: unknown): ContentBlock[]
}

/**
 * 工具定义（本机核实的最小结构副本，`dsh-tools/src/contracts.ts:26-40`）。
 *
 * **关键**：执行函数在真实契约里叫 `execute`，且 `output` 是必填项——
 * 早期草案写的 `handler` 根本不存在的字段，真机注册会被拒绝/不可调用。
 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: ToolOutputDefinition
  execute(args: unknown, exec: unknown): Promise<unknown>
}

/**
 * Cordis `Ctx` 的最小结构副本。
 *
 * **这是本机核实的结构副本，不 import DSH 私有类型**（打包版没有 `.d.ts`）。
 * 只声明用到的成员：没有 `logger`、没有 `llm`、没有 storage。
 */
export interface Ctx {
  on(event: string, listener: (...args: any[]) => void): () => void
  effect(fn: () => (() => void) | void): () => void
  get(service: string): unknown
  commands: { register(definition: CommandDefinition): () => void }
  tools: {
    register(definition: ToolDefinition, options?: unknown): () => void
    /**
     * 注册**单调**执行守卫（`dsh-tools/src/index.ts:379-386`）。
     *
     * 可选：老宿主或受限上下文里可能没有这个成员，此时门禁降级为"只有
     * pre-execute 拒绝、没有最终否决权"，必须在 status 里如实说明。
     */
    guard?: (guard: (execution: any) => unknown) => () => void
  }
}

/* ------------------------------------------------------------------ *
 * §3 Step 2（工具轨迹与循环检测）追加类型
 *
 * 这里只在文件末尾追加，不动 Step 1 已核实的任何声明。
 * 与 Step 1 一样：这些是**本地结构副本**，不 import DSH 私有 `.d.ts`。
 * ------------------------------------------------------------------ */

/** 工具族：由工具名静态映射（见 trajectory.ts 的 TOOL 表，未知一律 `other`）。 */
export type ToolFamily = 'read' | 'write' | 'exec' | 'network' | 'other'

/** 工具 target 的种类（digest 之前的原始语义标签）。 */
export type ToolTargetKind = 'path' | 'verb' | 'url' | 'name'

/**
 * telemetry.jsonl 的工具轨迹记录：**每次配对的 tool/call → tool/result 一条**，
 * `turn/end` 时为未配对的 call 补 `CALL_ABANDONED`。
 *
 * `args` / `target` 恒为 HMAC digest：原始参数、真实路径、URL、查询词**永不落盘**。
 */
export interface ToolRecord {
  kind: 'tool'
  v: 1
  /** `tool/result` 的 `event.time`（被放弃的 call 用 `turn/end` 的 time）。 */
  t: number
  /** `pseudonym('session', sessionId)`。 */
  session: string
  /** 本机 session 与 agent 1:1，取同一个 pseudonym（见 observe.ts 的注释）。 */
  agent: string
  turn: number
  step: number
  /** `pseudonym('id', callId)`。 */
  call: string
  /** 工具名字面量（非敏感数据，不是用户内容）。 */
  tool: string
  family: ToolFamily
  /** fail-closed：未知工具 / 无法解析的 exec 一律 `true`。 */
  mutating: boolean
  /** `argsDigest(tool + '\0' + 稳定键序参数 JSON)`，超 256 KiB 截断后追加 `|len=`。 */
  args: string
  /** `targetDigest(规范化目标)`；无法确定时省略键。 */
  target?: string
  targetKind?: ToolTargetKind
  status: 'ok' | 'error'
  /** 结构化错误码（`tool/result.error.code`）；放弃的调用为 `CALL_ABANDONED`。 */
  errorClass?: string
  /** 同一 callId 的 `tool/call` → `tool/result` 时间差（毫秒）。 */
  durationMs?: number
}

/** 循环检测规则（只含真正会产出 `tool-signal` 的六条）。 */
export type ToolRule =
  | 'LOOP_REPEAT_FAILURE'
  | 'LOOP_PATTERN_AB'
  | 'LOOP_PATTERN_ABC'
  | 'SCHEMA_FAILURE_STREAK'
  | 'REPEAT_EDIT_FAILURE'
  | 'SAME_ERROR_NO_ADJUST'

/**
 * audit.jsonl 的循环信号：命中的规则 + 有界证据。
 * `tools` 是工具名字面量（非敏感），`targets` 是 target digest（最多 3 个），
 * **不含任何参数原文**。
 */
export interface ToolSignal {
  kind: 'tool-signal'
  v: 1
  t: number
  session: string
  agent: string
  turn: number
  rule: ToolRule
  evidence: {
    /** 检查窗口大小。 */
    window: number
    /** 命中次数 / 不一致数。 */
    count: number
    tools: string[]
    targets: string[]
    errorClasses: string[]
  }
  severity: 'signal'
}

/** 规则不可用的原因（本机能力缺口，必须显式报告，不得当成"0 次失败"）。 */
export type ToolRuleReason = 'NO_VALIDATION_EVENT_SOURCE' | 'NO_USER_INTENT_SIGNAL' | 'NO_PARENT_AGENT_SIGNAL'

/**
 * audit.jsonl 的规则可用性记录：说明某条规则在本会话里**能否被评估**。
 *
 * 注意 `rule` 是字符串而不是 `ToolRule`：能力缺口规则（用户明确要求的重复、
 * 父子 agent 身份）不是信号规则，但同样必须报告。
 */
export interface ToolRuleStatus {
  kind: 'tool-rule-status'
  v: 1
  t: number
  session: string
  rule: string
  available: boolean
  reason?: ToolRuleReason
}