/**
 * 测试夹具：只构造**合成**事件，绝不包含真实 Prompt、reasoning 原文或用户数据。
 * 需要正文占位时统一用 `'SYNTHETIC'`（测试 17 用 `'SECRET_PROMPT'` 显式验证不落盘）。
 *
 * 注意扩展名：测试用 Node 24 原生类型剥离直接跑 `.ts`，因此导入 src 必须写 `.ts`。
 */

import type { AssistantStreamRecord, SessionEvent, TokenUsage } from '../src/types.ts'

/** 构造一条 `session/event` 信封。 */
export function ev(seq: number, time: number, type: string, data: unknown): SessionEvent {
  return { type, seq, time, data: data as Record<string, unknown> }
}

/** `request/header` 的选项。 */
export interface HeaderOptions {
  reasoningEffort?: string
  adapterReasoningDefault?: boolean
}

/** 构造 `request/header.data.header`（`model` 省略即"模型未知"场景）。 */
export function header(provider: string, model?: string, opts: HeaderOptions = {}): Record<string, unknown> {
  const config: Record<string, unknown> = { provider }
  if (model !== undefined) config.model = model
  if (opts.reasoningEffort !== undefined) config.reasoningEffort = opts.reasoningEffort
  const result: Record<string, unknown> = { config }
  if (opts.adapterReasoningDefault === true) result.adapterDefaults = { reasoningEffort: true }
  return result
}

/** 一条 `request/header` 事件。 */
export function headerEvent(
  seq: number,
  time: number,
  provider: string,
  model?: string,
  opts: HeaderOptions = {},
): SessionEvent {
  return ev(seq, time, 'request/header', { header: header(provider, model, opts), reason: 'initial' })
}

/**
 * 把若干 usage 变成流式记录：每个 usage 一条 `{type:'chunk', chunk:{type:'usage'}}`。
 * 用来模拟"同一 attempt 的 stream 逐条保留多个 usage 快照"的真实行为。
 */
export function usageStream(...usages: TokenUsage[]): AssistantStreamRecord[] {
  const base = 1_700_000_000_000
  return usages.map((usage, index) => ({ type: 'chunk', time: base + index, chunk: { type: 'usage', usage } }))
}

/** attempt 类事件的公共选项。 */
export interface AttemptOptions {
  stream?: AssistantStreamRecord[]
  /** `assistant/message` 才有的顶层 usage（权威值）。 */
  usage?: TokenUsage
  interrupted?: true
  /** 结构化失败（只带 code/status/requestId，message 恒为合成文本）。 */
  failure?: { code: string; status?: number; requestId?: string }
  seq?: number
  time?: number
}

/** 由 (turn, step) 推导稳定的默认 seq/time，便于"同一事件投递两次"的幂等测试。 */
function deriveSeq(turn: number, step: number): number {
  return turn * 100 + step
}

/** 构造 `assistant/message` 事件（成功路径；`usage` 顶层字段可选）。 */
export function messageEvent(turn: number, step: number, opts: AttemptOptions = {}): SessionEvent {
  const seq = opts.seq ?? deriveSeq(turn, step)
  const time = opts.time ?? 1_700_000_000_000 + seq
  const data: Record<string, unknown> = {
    turn,
    step,
    message: { source: { provider: 'synthetic', model: 'synthetic' } },
    stream: opts.stream ?? [],
  }
  if (opts.usage !== undefined) data.usage = opts.usage
  if (opts.interrupted === true) data.interrupted = true
  if (opts.failure !== undefined) data.failure = { message: 'SYNTHETIC', ...opts.failure }
  return ev(seq, time, 'assistant/message', data)
}

/** 构造 `assistant/attempt` 事件（没有顶层 usage，只能从 stream 取）。 */
export function attemptEvent(turn: number, step: number, opts: AttemptOptions = {}): SessionEvent {
  const seq = opts.seq ?? deriveSeq(turn, step)
  const time = opts.time ?? 1_700_000_000_000 + seq
  const data: Record<string, unknown> = { turn, step, stream: opts.stream ?? [] }
  if (opts.failure !== undefined) data.failure = { message: 'SYNTHETIC', ...opts.failure }
  return ev(seq, time, 'assistant/attempt', data)
}

/** 构造 `llm/retry` 事件（重试路径的结构化错误来源）。 */
export function retryEvent(
  seq: number,
  time: number,
  turn: number,
  step: number,
  retry: number,
  failure: { code: string; status?: number; requestId?: string },
): SessionEvent {
  return ev(seq, time, 'llm/retry', {
    retryId: `retry-${String(seq)}`,
    turn,
    step,
    provider: 'deepseek-official',
    mode: 'normal',
    policyKey: 'synthetic-policy',
    retry,
    delayMs: 500,
    failure: { message: 'SYNTHETIC', ...failure },
  })
}

/** 构造 `turn/end` 事件。 */
export function turnEndEvent(seq: number, time: number, turn: number, reason: unknown): SessionEvent {
  return ev(seq, time, 'turn/end', { turn, reason })
}

/** 构造 `step/start` 事件（延迟计算的起点）。 */
export function stepStartEvent(seq: number, time: number, turn: number, step: number): SessionEvent {
  return ev(seq, time, 'step/start', { turn, step })
}