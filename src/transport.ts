/**
 * 真实 Provider 通道（Step 6 / SPEC-STEP6 §2）。
 *
 * 职责边界：这是**唯一**合法的主动请求入口的薄封装——把 `ctx.llm.stream()` 的流式块
 * 收敛成"一次探针请求的原始文本"。本模块：
 *
 * - **只读 `text-delta.text`** 拼答案；`reasoning-delta` / `tool-call-delta` / `block-*`
 *   一概不读其内容字段（类型上只按 `chunk.type` 分派，见 `readStream`）。
 * - **绝不读 `LlmFailure.message`**（自由文本可能带用户数据）；只读 `code`。
 * - **不发真实网络请求**的测试由调用方注入假 `llm`（测试见 `tests/transport.test.ts`）。
 * - `rawOutput` **只留在内存**，本模块不持久化、不打日志。
 *
 * 与 `probe.ts` 的 `ProbeTransport` 结构兼容：`createLlmProbeTransport()` 的返回值
 * 可直接传给 `probe.ts#runRound({ transport })`。
 */

/** 单次探针请求的默认超时（毫秒）：超时按 `invalid` 处理并 abort 上游流。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000

/** 粗估输入 token 的字符/token 比（保守：中文按 1 字≈1 token 算会更高，这里取 4：1）。 */
const CHARS_PER_TOKEN = 4

/** 一侧探针路由。 */
export interface ProbeRouteConfig {
  provider: string
  model: string
  /** 显式 reasoning 档位；两侧必须一致才可比。 */
  reasoningEffort?: string
}

/**
 * 默认 Go 侧（订阅制）路由。
 *
 * **故意留空**：具体 provider 与 model 属于部署环境，写进代码会让插件在别人的机器上
 * 悄悄打到错误的路由。用 `/mqg check` 前必须由配置给出两侧路由；未配置时
 * `index.ts` 会直接返回 `ROUTE_NOT_CONFIGURED`，不发请求也不占预算。
 */
export const DEFAULT_GO_ROUTE: ProbeRouteConfig = {
  provider: '',
  model: '',
  reasoningEffort: 'high',
}

/** 默认官方侧（付费参照）路由；同样留空，理由同上。 */
export const DEFAULT_OFFICIAL_ROUTE: ProbeRouteConfig = {
  provider: '',
  model: '',
  reasoningEffort: 'high',
}

/** 两侧不可比的原因。 */
export type IncomparableReason = 'MODEL_MISMATCH' | 'EFFORT_MISMATCH' | 'ROUTE_MISSING'

/** `comparabilityOf` 的结果。 */
export type ComparabilityResult = { comparable: true } | { comparable: false; reason: IncomparableReason }

/** 把 `undefined` 的 reasoning 档位归一成 `'default'`（与观察器/门禁的键约定一致）。 */
function effortOf(route: ProbeRouteConfig): string {
  const effort = route.reasoningEffort
  return effort !== undefined && effort.length > 0 ? effort : 'default'
}

/**
 * 两侧是否可比（规格要求"无法证明可比时给出 INCONCLUSIVE"）。
 *
 * 可比条件（全部满足才算可比）：
 *   1. 两侧 model 字面量相同（同一模型名的不同 provider 才谈得上对照）
 *   2. 两侧 reasoningEffort 相同
 *
 * **不要**因为"两个都是 deepseek"就判可比：provider 不同不构成不可比，但模型名或档位
 * 不同就一定不可比。
 */
export function comparabilityOf(go: ProbeRouteConfig, official: ProbeRouteConfig): ComparabilityResult {
  // 未配置的路由不算"可比"：两侧都是空串时 model 会相等，那是巧合而不是可比性。
  if (go.provider.trim() === '' || go.model.trim() === '' || official.provider.trim() === '' || official.model.trim() === '') {
    return { comparable: false, reason: 'ROUTE_MISSING' }
  }
  if (go.model !== official.model) return { comparable: false, reason: 'MODEL_MISMATCH' }
  if (effortOf(go) !== effortOf(official)) return { comparable: false, reason: 'EFFORT_MISMATCH' }
  return { comparable: true }
}

/** 一次探针请求（与 `probe.ts` 的 `runRound` 传入的形状一致）。 */
export interface ProbeRequest {
  question: { id: string; prompt: string; answerKind: string }
  route: 'go' | 'official'
  maxInputTokens: number
  maxOutputTokens: number
  system: string
}

/** 一次探针请求的结果：要么拿到原始文本，要么给出**稳定机器可读**的无效原因。 */
export type ProbeSendResult =
  | {
      ok: true
      rawOutput: string
      usage?: { inputTokens?: number; outputTokens?: number }
      finishReason?: string
    }
  | { ok: false; invalidReason: string }

/** `probe.ts` 的 `ProbeTransport.send` 就是这个签名，直接可用。 */
export interface ProbeTransport {
  send(request: ProbeRequest): Promise<ProbeSendResult>
}

/**
 * 宿主 `llm` 服务的**最小结构副本**（不 import DSH 私有类型）。
 *
 * 真实 `ctx.llm.stream()` 的参数比这里多，但结构上是它的超集，因此真实服务可直接传入。
 * 只需要 `provider` / `model` / `reasoningEffort` / `messages` / `system` / `maxTokens` /
 * `signal` 这几项——其余（tools、temperature、sessionId、purpose…）本模块**不填**。
 */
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

/** `createLlmProbeTransport()` 的选项。 */
export interface LlmProbeTransportOptions {
  llm: LlmStreamService
  go: ProbeRouteConfig
  official: ProbeRouteConfig
  /** 单次请求超时（默认 60_000）；超时按 invalid 处理并 abort。 */
  timeoutMs?: number
  /**
   * 测试注入的时钟。
   *
   * 本模块的判定**不依赖墙上时间**（超时用 `setTimeout` 的相对时限），保留此字段是为了
   * 与其它模块统一注入方式、便于将来记录耗时。
   */
  now?: () => number
}

/** `unknown` → 普通对象（数组/`null`/原始值一律返回 `undefined`）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  if (Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** 只接受有限数字（`usage` 里出现 `NaN`/字符串一律当"没给"）。 */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 只取错误类名：**绝不**把 `error.message` 写进任何返回值（可能含敏感内容）。 */
function errorClassName(error: unknown): string {
  if (error instanceof Error) {
    const name = error.constructor?.name
    return typeof name === 'string' && name.length > 0 ? name : 'Error'
  }
  if (typeof error === 'object' && error !== null) {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name
    if (typeof name === 'string' && name.length > 0) return name
  }
  return 'unknown'
}

/** 流式块的累计结果（`readStream` 的中间态）。 */
interface StreamAccumulator {
  output: string
  inputTokens?: number
  outputTokens?: number
  finishKind?: string
  failureCode?: string
}

/**
 * 消费一条流并把结果收敛成 `ProbeSendResult`。
 *
 * 只按 `chunk.type` 分派：
 * - `text-delta` → 只取 `text`（字符串）拼答案
 * - `finish` → 只取 `reason.kind` 与 `reason.failure.code`（**不读** `failure.message`）
 * - `usage` → 只取数字型 `inputTokens` / `outputTokens`
 * - 其他（`reasoning-delta` / `tool-call-delta` / `block-start` / `block-end`）→ 一律忽略
 */
async function readStream(stream: AsyncIterable<unknown>): Promise<ProbeSendResult> {
  const acc: StreamAccumulator = { output: '' }
  for await (const raw of stream) {
    const chunk = asRecord(raw)
    if (chunk === undefined) continue
    const type = chunk.type
    if (type === 'text-delta') {
      const text = chunk.text
      if (typeof text === 'string') acc.output += text
      continue
    }
    if (type === 'finish') {
      const reason = asRecord(chunk.reason)
      if (reason === undefined) continue
      if (typeof reason.kind === 'string') acc.finishKind = reason.kind
      const failure = asRecord(reason.failure)
      if (failure !== undefined && typeof failure.code === 'string') acc.failureCode = failure.code
      continue
    }
    if (type === 'usage') {
      const usage = asRecord(chunk.usage)
      if (usage === undefined) continue
      const inputTokens = finiteNumber(usage.inputTokens)
      const outputTokens = finiteNumber(usage.outputTokens)
      if (inputTokens !== undefined) acc.inputTokens = inputTokens
      if (outputTokens !== undefined) acc.outputTokens = outputTokens
      continue
    }
    // 其余 chunk 类型（reasoning-delta / tool-call-delta / block-*）刻意不读任何内容字段。
  }

  if (acc.finishKind === 'error') {
    return { ok: false, invalidReason: `provider-error:${acc.failureCode ?? 'unknown'}` }
  }
  if (acc.finishKind === 'aborted') {
    return { ok: false, invalidReason: `aborted:${acc.failureCode ?? 'unknown'}` }
  }
  const result: ProbeSendResult = { ok: true, rawOutput: acc.output }
  if (acc.inputTokens !== undefined || acc.outputTokens !== undefined) {
    const usage: { inputTokens?: number; outputTokens?: number } = {}
    if (acc.inputTokens !== undefined) usage.inputTokens = acc.inputTokens
    if (acc.outputTokens !== undefined) usage.outputTokens = acc.outputTokens
    result.usage = usage
  }
  if (acc.finishKind !== undefined) result.finishReason = acc.finishKind
  return result
}

/**
 * 构造真实通道。
 *
 * 判定优先级（与 SPEC §2.3 一致）：
 * 1. **前置输入校验**：估算输入 token 超过 `maxInputTokens` → `input-too-large`，**不发请求**；
 * 2. 超时 → `timeout`（abort + `clearTimeout`）；
 * 3. `finish.reason.kind === 'error'` → `provider-error:<code>`；
 * 4. `finish.reason.kind === 'aborted'` → `aborted:<code>`；
 * 5. 流抛异常 → `transport:<错误类名>`（**不含 message**）；
 * 6. 其余（`stop` / `tool-calls` / `max-tokens` / 没收到 `finish`）→ `ok: true`。
 */
export function createLlmProbeTransport(options: LlmProbeTransportOptions): ProbeTransport {
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_PROBE_TIMEOUT_MS

  return {
    async send(request: ProbeRequest): Promise<ProbeSendResult> {
      const prompt = typeof request.question?.prompt === 'string' ? request.question.prompt : ''
      // 前置校验：**发请求之前**拦掉超限输入（保守粗估，宁可错杀）。
      const estimatedInputTokens = Math.ceil(prompt.length / CHARS_PER_TOKEN)
      if (!(estimatedInputTokens <= request.maxInputTokens)) {
        return { ok: false, invalidReason: 'input-too-large' }
      }

      const route = request.route === 'official' ? options.official : options.go
      const controller = new AbortController()
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutSignal = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          // 先 abort 再判定：上游流收到 abort 后应尽快结束/抛错，但即使它不配合，
          // 下面的 `Promise.race` 也会按 timeout 返回（不会永远挂在流上）。
          controller.abort()
          resolve('timeout')
        }, timeoutMs)
      })

      try {
        const stream = options.llm.stream({
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          system: request.system,
          maxTokens: request.maxOutputTokens,
          signal: controller.signal,
        })
        const outcome = await Promise.race([readStream(stream), timeoutSignal])
        if (outcome === 'timeout') return { ok: false, invalidReason: 'timeout' }
        return outcome
      } catch (error) {
        if (timedOut) return { ok: false, invalidReason: 'timeout' }
        return { ok: false, invalidReason: `transport:${errorClassName(error)}` }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}

/**
 * 用户自填单价（美元 / 百万 token）。
 *
 * 本机没有货币费率接口（Step 0 核验），因此单价**必须**由用户显式提供；`0` 表示"未知"，
 * 此时最坏费用一律算不出来（见 `worstCaseOfficialCostUSD`）。
 */
export interface PriceConfig {
  officialInputUSDPerMTok: number
  officialOutputUSDPerMTok: number
}

/**
 * 一轮官方侧最坏费用。
 *
 * 公式：`requests * (maxInputTokens * inPrice + maxOutputTokens * outPrice) / 1e6`
 *
 * **任一侧单价为 0 或非有限 → 返回 `Infinity`**（表示不可计算，调用方必须据此拒绝真实审计）。
 * 绝不返回 `0` 让预算检查误以为"免费放行"——这是真实审计的安全闸。
 *
 * 注意：reasoning token 是否计入 output 上限本机无法证明，因此**按全部 output 计费**是
 * 保守上界（规格要求"不能保守预留时不发请求"）。
 */
export function worstCaseOfficialCostUSD(
  requests: number,
  maxInputTokens: number,
  maxOutputTokens: number,
  price: PriceConfig,
): number {
  if (!Number.isFinite(requests)) return Infinity
  if (requests <= 0) return 0
  const inPrice = price.officialInputUSDPerMTok
  const outPrice = price.officialOutputUSDPerMTok
  if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice)) return Infinity
  if (!(inPrice > 0) || !(outPrice > 0)) return Infinity
  if (!Number.isFinite(maxInputTokens) || !Number.isFinite(maxOutputTokens)) return Infinity
  if (maxInputTokens < 0 || maxOutputTokens < 0) return Infinity
  const cost = (requests * (maxInputTokens * inPrice + maxOutputTokens * outPrice)) / 1e6
  return Number.isFinite(cost) ? cost : Infinity
}
