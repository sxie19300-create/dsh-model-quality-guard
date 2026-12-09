/**
 * Step 6 验收测试 · 真实 Provider 通道（`src/transport.ts`）。
 *
 * 原则：**全部离线**，`llm` 一律是假实现，绝不发真实网络请求。
 * 这里验证的是"流怎么被读"、"失败怎么被收敛"、"超时怎么被清理"，不是真实 provider 行为。
 *
 * 运行：`node --test tests/transport.test.ts`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  comparabilityOf,
  createLlmProbeTransport,
  DEFAULT_GO_ROUTE,
  DEFAULT_OFFICIAL_ROUTE,
  DEFAULT_PROBE_TIMEOUT_MS,
  worstCaseOfficialCostUSD,
  type LlmProbeTransportOptions,
  type LlmStreamService,
  type ProbeRequest,
  type ProbeSendResult,
  type ProbeTransport,
  type PriceConfig,
} from '../src/transport.ts'

/** `llm.stream()` 的参数类型（从最小契约里取出，避免自造类型）。 */
type StreamOptions = Parameters<LlmStreamService['stream']>[0]

/** 假 llm 装置：记录每次 `stream()` 的入参。 */
interface FakeLlm {
  llm: LlmStreamService
  calls: StreamOptions[]
}

/** 构造一个假 llm；`handler` 决定每次请求拿到什么流（可以同步抛错）。 */
function makeLlm(handler: (options: StreamOptions) => AsyncIterable<unknown>): FakeLlm {
  const calls: StreamOptions[] = []
  return {
    calls,
    llm: {
      stream(options: StreamOptions): AsyncIterable<unknown> {
        calls.push(options)
        return handler(options)
      },
    },
  }
}

/** 把若干块按顺序吐出来的流。 */
async function* chunksOf(items: readonly unknown[]): AsyncIterable<unknown> {
  for (const item of items) yield item
}

/** 一个**永不结束**的流（收到 abort 也不配合）——用来测超时兜底。 */
function neverEndingStream(): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      return {
        next(): Promise<IteratorResult<unknown>> {
          return new Promise<IteratorResult<unknown>>(() => {
            /* 永不 resolve */
          })
        },
      }
    },
  }
}

/** 合成题面（测试里不出现任何真实 Prompt）。 */
const SYNTHETIC_QUESTION = { id: '1:code-output:0', prompt: 'SYNTHETIC_PROMPT', answerKind: 'choice' }

/** 构造一次探针请求。 */
function request(patch: Partial<ProbeRequest> = {}): ProbeRequest {
  return {
    question: { ...SYNTHETIC_QUESTION },
    route: 'go',
    maxInputTokens: 1500,
    maxOutputTokens: 512,
    system: 'SYNTHETIC_SYSTEM',
    ...patch,
  }
}

/** 用固定块序列构造 transport。 */
function transportWith(
  items: readonly unknown[],
  options: Partial<LlmProbeTransportOptions> = {},
): { transport: ProbeTransport; fake: FakeLlm } {
  const fake = makeLlm(() => chunksOf(items))
  const transport = createLlmProbeTransport({
    llm: fake.llm,
    go: DEFAULT_GO_ROUTE,
    official: DEFAULT_OFFICIAL_ROUTE,
    ...options,
  })
  return { fake, transport }
}

/** 断言成功并取出结果（收窄类型）。 */
function okOf(result: ProbeSendResult): Extract<ProbeSendResult, { ok: true }> {
  if (!result.ok) assert.fail(`预期成功，实际 invalidReason=${result.invalidReason}`)
  return result
}

/** 断言失败并取出 invalidReason（收窄类型）。 */
function invalidOf(result: ProbeSendResult): string {
  if (result.ok) assert.fail(`预期失败，实际拿到了 rawOutput=${result.rawOutput}`)
  return result.invalidReason
}

// ---------------------------------------------------------------------------
// 1–3 / 8–10：流的读取
// ---------------------------------------------------------------------------

test('text-delta 逐块拼接成 rawOutput（其他块不参与）', async () => {
  const { transport } = transportWith([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'AB' },
    { type: 'text-delta', index: 0, text: 'C' },
    { type: 'block-end', index: 0, block: { type: 'text' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = okOf(await transport.send(request()))
  assert.equal(result.rawOutput, 'ABC')
})

test('finish.reason.kind === stop → ok 且记录 finishReason', async () => {
  const { transport } = transportWith([
    { type: 'text-delta', index: 0, text: 'B' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = okOf(await transport.send(request()))
  assert.equal(result.rawOutput, 'B')
  assert.equal(result.finishReason, 'stop')
})

test('finish.reason.kind === error → provider-error:<code>', async () => {
  const { transport } = transportWith([
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503 } } },
  ])
  const result = await transport.send(request())
  assert.equal(invalidOf(result), 'provider-error:SERVER')
})

test('finish.reason.kind === aborted → aborted:<code>', async () => {
  const { transport } = transportWith([
    { type: 'finish', reason: { kind: 'aborted', failure: { code: 'USER_CANCEL' } } },
  ])
  assert.equal(invalidOf(await transport.send(request())), 'aborted:USER_CANCEL')
})

test('aborted 缺少 code → aborted:unknown', async () => {
  const { transport } = transportWith([{ type: 'finish', reason: { kind: 'aborted' } }])
  assert.equal(invalidOf(await transport.send(request())), 'aborted:unknown')
})

test('没有 finish 的流按成功处理（rawOutput 可为空串）', async () => {
  const { transport } = transportWith([])
  const result = okOf(await transport.send(request()))
  assert.equal(result.rawOutput, '')
  assert.equal(result.finishReason, undefined)
})

test('reasoning-delta 的内容绝不进入 rawOutput', async () => {
  const { transport } = transportWith([
    { type: 'reasoning-delta', index: 0, text: 'SECRET_REASONING' },
    { type: 'text-delta', index: 0, text: 'ANSWER' },
    { type: 'reasoning-delta', index: 0, text: 'SECRET_REASONING_2' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = okOf(await transport.send(request()))
  assert.equal(result.rawOutput, 'ANSWER')
  assert.ok(!result.rawOutput.includes('SECRET'))
})

test('tool-call-delta 的 id/name/argumentsDelta 绝不进入 rawOutput', async () => {
  const { transport } = transportWith([
    {
      type: 'tool-call-delta',
      index: 1,
      id: 'SECRET_TOOL_ID',
      name: 'SECRET_TOOL_NAME',
      argumentsDelta: 'SECRET_ARGS',
    },
    { type: 'text-delta', index: 0, text: 'ANSWER' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  const result = okOf(await transport.send(request()))
  assert.equal(result.rawOutput, 'ANSWER')
  assert.equal(result.finishReason, 'tool-calls')
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('SECRET'))
})

test('usage chunk 被记录到 usage.inputTokens / outputTokens（只取数字）', async () => {
  const { transport } = transportWith([
    { type: 'text-delta', index: 0, text: 'A' },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 7, reasoningTokens: undefined } },
    { type: 'usage', usage: { inputTokens: Number.NaN, outputTokens: '12' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = okOf(await transport.send(request()))
  assert.equal(result.usage?.inputTokens, 100)
  assert.equal(result.usage?.outputTokens, 7)
})

// ---------------------------------------------------------------------------
// 4 / 5：失败只留机器可读原因，绝不留 message
// ---------------------------------------------------------------------------

/** 带消息的合成传输异常（类名稳定，便于断言）。 */
class SyntheticTransportFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyntheticTransportFailure'
  }
}

test('流抛异常 → transport:<类名>，且不泄漏异常 message', async () => {
  const fake = makeLlm(() => {
    throw new SyntheticTransportFailure('SECRET in exception message: sk-1234')
  })
  const transport = createLlmProbeTransport({
    llm: fake.llm,
    go: DEFAULT_GO_ROUTE,
    official: DEFAULT_OFFICIAL_ROUTE,
  })
  const invalidReason = invalidOf(await transport.send(request()))
  assert.equal(invalidReason, 'transport:SyntheticTransportFailure')
  assert.ok(!invalidReason.includes('SECRET'))
  assert.ok(!invalidReason.includes('sk-1234'))
})

test('流中途抛异常 → 同样只报类名，且不返回半截 rawOutput', async () => {
  const fake = makeLlm(() =>
    (async function* failing(): AsyncIterable<unknown> {
      yield { type: 'text-delta', index: 0, text: 'half' }
      throw new SyntheticTransportFailure('SECRET mid-stream')
    })(),
  )
  const transport = createLlmProbeTransport({
    llm: fake.llm,
    go: DEFAULT_GO_ROUTE,
    official: DEFAULT_OFFICIAL_ROUTE,
  })
  assert.equal(invalidOf(await transport.send(request())), 'transport:SyntheticTransportFailure')
})

test('provider error 的 failure.message 不被读取（含 SECRET 也不出现）', async () => {
  const { transport } = transportWith([
    {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'SECRET_PROVIDER_MESSAGE', status: 429 } },
    },
  ])
  const invalidReason = invalidOf(await transport.send(request()))
  assert.equal(invalidReason, 'provider-error:RATE_LIMIT')
  assert.ok(!invalidReason.includes('SECRET'))
})

// ---------------------------------------------------------------------------
// 6 / 7：超时
// ---------------------------------------------------------------------------

test('超时 → invalidReason=timeout（上游永不结束也能返回）', async () => {
  const fake = makeLlm(() => neverEndingStream())
  const transport = createLlmProbeTransport({
    llm: fake.llm,
    go: DEFAULT_GO_ROUTE,
    official: DEFAULT_OFFICIAL_ROUTE,
    timeoutMs: 10,
  })
  const startedAt = Date.now()
  const result = await transport.send(request())
  assert.equal(invalidOf(result), 'timeout')
  assert.ok(Date.now() - startedAt < 5_000)
})

test('超时会 abort 上游 signal 并清理定时器（不残留活跃句柄）', async () => {
  const runtime = globalThis as unknown as {
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
  }
  const originalSetTimeout = runtime.setTimeout
  const originalClearTimeout = runtime.clearTimeout
  const TIMEOUT_MS = 10
  const pending = new Set<{ handle: unknown; ms: number }>()
  const created: number[] = []

  runtime.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const entry: { handle: unknown; ms: number } = { handle: undefined, ms: typeof ms === 'number' ? ms : 0 }
    const handle = originalSetTimeout(() => {
      pending.delete(entry)
      handler(...args)
    }, ms)
    entry.handle = handle
    pending.add(entry)
    created.push(entry.ms)
    return handle
  }) as unknown as typeof setTimeout
  runtime.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    for (const entry of pending) {
      if (entry.handle === handle) pending.delete(entry)
    }
    originalClearTimeout(handle as Parameters<typeof clearTimeout>[0])
  }) as unknown as typeof clearTimeout

  try {
    let aborted = 0
    const fake = makeLlm((options) => {
      options.signal?.addEventListener('abort', () => {
        aborted += 1
      })
      return neverEndingStream()
    })
    const transport = createLlmProbeTransport({
      llm: fake.llm,
      go: DEFAULT_GO_ROUTE,
      official: DEFAULT_OFFICIAL_ROUTE,
      timeoutMs: TIMEOUT_MS,
    })
    assert.equal(invalidOf(await transport.send(request())), 'timeout')
    // 定时器确实被创建过（否则本测试没有证明力）……
    assert.ok(created.includes(TIMEOUT_MS), '预期创建过超时定时器')
    // ……且已经被 clearTimeout 掉。
    const leftovers = [...pending].filter((entry) => entry.ms === TIMEOUT_MS)
    assert.deepEqual(leftovers, [], '超时后不得留下活跃定时器')
    assert.equal(aborted, 1, '超时必须 abort 上游 signal')
  } finally {
    runtime.setTimeout = originalSetTimeout
    runtime.clearTimeout = originalClearTimeout
  }
})

test('未超时（正常收流）也会清理定时器', async () => {
  const runtime = globalThis as unknown as {
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
  }
  const originalSetTimeout = runtime.setTimeout
  const originalClearTimeout = runtime.clearTimeout
  const TIMEOUT_MS = 4_001
  const pending = new Set<{ handle: unknown; ms: number }>()
  runtime.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const entry: { handle: unknown; ms: number } = { handle: undefined, ms: typeof ms === 'number' ? ms : 0 }
    const handle = originalSetTimeout(() => {
      pending.delete(entry)
      handler(...args)
    }, ms)
    entry.handle = handle
    pending.add(entry)
    return handle
  }) as unknown as typeof setTimeout
  runtime.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    for (const entry of pending) {
      if (entry.handle === handle) pending.delete(entry)
    }
    originalClearTimeout(handle as Parameters<typeof clearTimeout>[0])
  }) as unknown as typeof clearTimeout
  try {
    const { transport } = transportWith([{ type: 'finish', reason: { kind: 'stop' } }], { timeoutMs: TIMEOUT_MS })
    assert.equal(okOf(await transport.send(request())).finishReason, 'stop')
    assert.deepEqual([...pending].filter((entry) => entry.ms === TIMEOUT_MS), [])
  } finally {
    runtime.setTimeout = originalSetTimeout
    runtime.clearTimeout = originalClearTimeout
  }
})

// ---------------------------------------------------------------------------
// 11–14：前置校验与请求参数
// ---------------------------------------------------------------------------

test('输入超限 → input-too-large，且**根本不调用** llm.stream', async () => {
  const { transport, fake } = transportWith([{ type: 'finish', reason: { kind: 'stop' } }])
  const longPrompt = 'x'.repeat(4_000)
  const result = await transport.send(
    request({ question: { ...SYNTHETIC_QUESTION, prompt: longPrompt }, maxInputTokens: 100 }),
  )
  assert.equal(invalidOf(result), 'input-too-large')
  assert.equal(fake.calls.length, 0, '输入超限必须在发请求前拦截')
})

test('输入恰好等于上限（chars/4 ≤ maxInputTokens）时照常发请求', async () => {
  const { transport, fake } = transportWith([{ type: 'text-delta', index: 0, text: 'A' }])
  const result = await transport.send(
    request({ question: { ...SYNTHETIC_QUESTION, prompt: 'x'.repeat(40) }, maxInputTokens: 10 }),
  )
  assert.equal(okOf(result).rawOutput, 'A')
  assert.equal(fake.calls.length, 1)
})

test('maxTokens 被正确传给 llm.stream', async () => {
  const { transport, fake } = transportWith([{ type: 'finish', reason: { kind: 'stop' } }])
  await transport.send(request({ maxOutputTokens: 123 }))
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0]?.maxTokens, 123)
})

test('system 与用户消息（user + text）被正确传给 llm.stream', async () => {
  const { transport, fake } = transportWith([{ type: 'finish', reason: { kind: 'stop' } }])
  const sent = request({ system: 'SYNTHETIC_SYSTEM_2' })
  await transport.send(sent)
  const options = fake.calls[0]
  assert.ok(options !== undefined)
  assert.equal(options.system, 'SYNTHETIC_SYSTEM_2')
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0]?.role, 'user')
  assert.deepEqual(options.messages[0]?.content, [{ type: 'text', text: SYNTHETIC_QUESTION.prompt }])
})

test('go 侧走 go 路由，official 侧走 official 路由（provider/model/effort）', async () => {
  const { transport, fake } = transportWith([{ type: 'finish', reason: { kind: 'stop' } }])
  await transport.send(request({ route: 'go' }))
  await transport.send(request({ route: 'official' }))
  assert.equal(fake.calls[0]?.provider, DEFAULT_GO_ROUTE.provider)
  assert.equal(fake.calls[0]?.model, DEFAULT_GO_ROUTE.model)
  assert.equal(fake.calls[0]?.reasoningEffort, DEFAULT_GO_ROUTE.reasoningEffort)
  assert.equal(fake.calls[1]?.provider, DEFAULT_OFFICIAL_ROUTE.provider)
  assert.equal(fake.calls[1]?.model, DEFAULT_OFFICIAL_ROUTE.model)
  assert.equal(fake.calls[1]?.reasoningEffort, DEFAULT_OFFICIAL_ROUTE.reasoningEffort)
})

test('注入的自定义路由优先于默认值', async () => {
  const fake = makeLlm(() => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]))
  const transport = createLlmProbeTransport({
    llm: fake.llm,
    go: { provider: 'go-x', model: 'go-model', reasoningEffort: 'minimal' },
    official: { provider: 'official-x', model: 'official-model' },
  })
  await transport.send(request({ route: 'go' }))
  await transport.send(request({ route: 'official' }))
  assert.equal(fake.calls[0]?.provider, 'go-x')
  assert.equal(fake.calls[0]?.reasoningEffort, 'minimal')
  assert.equal(fake.calls[1]?.provider, 'official-x')
  assert.equal(fake.calls[1]?.reasoningEffort, undefined)
})

test('默认超时常量与规格一致（60s）', () => {
  assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 60_000)
})

// ---------------------------------------------------------------------------
// 15–17：可比性
// ---------------------------------------------------------------------------

test('comparabilityOf：同 model 同 effort → comparable', () => {
  const result = comparabilityOf(
    { provider: 'a', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
    { provider: 'b', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
  )
  assert.deepEqual(result, { comparable: true })
})

test('comparabilityOf：默认路由留空 → ROUTE_MISSING（不把"都是空串"当成可比）', () => {
  assert.deepEqual(comparabilityOf(DEFAULT_GO_ROUTE, DEFAULT_OFFICIAL_ROUTE), {
    comparable: false,
    reason: 'ROUTE_MISSING',
  })
})

test('comparabilityOf：显式配置后同名同档位 → 可比', () => {
  const go = { provider: 'go-channel', model: 'shared-model', reasoningEffort: 'high' }
  const official = { provider: 'official-channel', model: 'shared-model', reasoningEffort: 'high' }
  assert.deepEqual(comparabilityOf(go, official), { comparable: true })
})

test('comparabilityOf：model 不同 → MODEL_MISMATCH', () => {
  const result = comparabilityOf(
    { provider: 'a', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
    { provider: 'b', model: 'deepseek-flash', reasoningEffort: 'high' },
  )
  assert.deepEqual(result, { comparable: false, reason: 'MODEL_MISMATCH' })
})

test('comparabilityOf：effort 不同 → EFFORT_MISMATCH（含 undefined 与 default 等价）', () => {
  assert.deepEqual(
    comparabilityOf(
      { provider: 'a', model: 'm', reasoningEffort: 'high' },
      { provider: 'b', model: 'm', reasoningEffort: 'low' },
    ),
    { comparable: false, reason: 'EFFORT_MISMATCH' },
  )
  assert.deepEqual(
    comparabilityOf({ provider: 'a', model: 'm' }, { provider: 'b', model: 'm', reasoningEffort: 'high' }),
    { comparable: false, reason: 'EFFORT_MISMATCH' },
  )
  assert.deepEqual(
    comparabilityOf({ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }),
    { comparable: true },
  )
})

// ---------------------------------------------------------------------------
// 18–20：最坏费用
// ---------------------------------------------------------------------------

/** 有限单价（美元 / 百万 token）。 */
const PRICE: PriceConfig = { officialInputUSDPerMTok: 0.5, officialOutputUSDPerMTok: 2 }

test('worstCaseOfficialCostUSD：按 requests × (in + out) / 1e6 计算', () => {
  // 6 次官方请求 × (1500 × 0.5 + 512 × 2) = 6 × 1774 = 10644 → 0.010644 USD
  assert.equal(worstCaseOfficialCostUSD(6, 1500, 512, PRICE), (6 * (1500 * 0.5 + 512 * 2)) / 1e6)
  assert.equal(worstCaseOfficialCostUSD(0, 1500, 512, PRICE), 0)
})

test('worstCaseOfficialCostUSD：requests=0 → 0（不算 Infinity，否则 L1 会被误拒）', () => {
  assert.equal(worstCaseOfficialCostUSD(0, 1500, 512, { officialInputUSDPerMTok: 0, officialOutputUSDPerMTok: 0 }), 0)
})

test('worstCaseOfficialCostUSD：任一侧单价为 0 → Infinity（绝不返回 0 放行预算）', () => {
  assert.equal(worstCaseOfficialCostUSD(6, 1500, 512, { officialInputUSDPerMTok: 0, officialOutputUSDPerMTok: 2 }), Infinity)
  assert.equal(worstCaseOfficialCostUSD(6, 1500, 512, { officialInputUSDPerMTok: 0.5, officialOutputUSDPerMTok: 0 }), Infinity)
  assert.equal(worstCaseOfficialCostUSD(1, 0, 0, { officialInputUSDPerMTok: 0, officialOutputUSDPerMTok: 0 }), Infinity)
})

test('worstCaseOfficialCostUSD：非有限/负单价 → Infinity', () => {
  assert.equal(
    worstCaseOfficialCostUSD(6, 1500, 512, {
      officialInputUSDPerMTok: Number.POSITIVE_INFINITY,
      officialOutputUSDPerMTok: 2,
    }),
    Infinity,
  )
  assert.equal(
    worstCaseOfficialCostUSD(6, 1500, 512, { officialInputUSDPerMTok: Number.NaN, officialOutputUSDPerMTok: 2 }),
    Infinity,
  )
  assert.equal(worstCaseOfficialCostUSD(6, 1500, 512, { officialInputUSDPerMTok: -1, officialOutputUSDPerMTok: 2 }), Infinity)
  // 正常单价仍然算得出有限值（上面这些 Infinity 不是"永远不可算"）
  assert.equal(
    worstCaseOfficialCostUSD(6, 1500, 512, { officialInputUSDPerMTok: 0.5, officialOutputUSDPerMTok: 2 }),
    (6 * (1500 * 0.5 + 512 * 2)) / 1e6,
  )
})
