/**
 * MQG V0.3 Phase 3 · Proxy 双轨采集与隐私哨兵。
 *
 * 覆盖：
 *   - `proxySignalFromStream()` 的完整体判定、去重（增量 vs block-end）、三分类不可用原因、
 *     扫描上限；
 *   - Usage 优先（含显式 `0`）与 Proxy 回退；
 *   - 启动缓冲净化：思考正文在进入缓冲前被剥离，Proxy 测量用剥离前的结果；
 *   - 哨兵字符串零泄漏：telemetry / audit / state / status 输出 / 异常路径 / 卸载路径；
 *   - 同一步重试与并发不串样；双轨基线隔离。
 *
 * 全部离线：不发请求、不联网。临时 store 目录测后清理。
 * 运行：`node --test tests/proxy-privacy.test.ts`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  Observer,
  PROXY_MAX_STREAM_ITEMS,
  REASONING_MEASUREMENT_VERSION,
  proxySignalFromStream,
} from '../src/observe.ts'
import { ModelSignalDetector, type ModelSignalSample } from '../src/modelsignal.ts'
import { Pseudonymizer, generateHashKey } from '../src/redact.ts'
import { QualityGuard, resolveConfig, sanitizeSessionEventForBuffer } from '../src/index.ts'
import { ev, headerEvent, messageEvent } from './fixtures.ts'

/** 哨兵：唯一、可搜索、绝不允许出现在任何落盘内容里。 */
const SENTINEL = 'MQG_SENTINEL_7f3a9c_绝不落盘_思考正文'

/** 构造持久化形状的完整思考流（reasoning-chunks + block-start/end + finish）。 */
function reasoningStream(
  text: string,
  options: { finishKind?: string; includeChunks?: boolean; includeEnd?: boolean; includeStart?: boolean } = {},
): unknown[] {
  const items: unknown[] = []
  if (options.includeStart !== false) {
    items.push({ type: 'chunk', time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } })
  }
  if (options.includeChunks !== false) {
    const mid = Math.ceil(text.length / 2)
    items.push({
      type: 'reasoning-chunks',
      time0: 2,
      index: 0,
      dt: [1, 1],
      texts: [text.slice(0, mid), text.slice(mid)],
    })
  }
  if (options.includeEnd !== false) {
    items.push({
      type: 'chunk',
      time: 3,
      chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text } },
    })
  }
  items.push({
    type: 'chunk',
    time: 4,
    chunk: { type: 'finish', reason: { kind: options.finishKind ?? 'stop' }, replayState: {} },
  })
  return items
}

/** 一条不带 reasoning 的完整流（只有 usage chunk 与 finish）。 */
function plainStream(finishKind = 'stop'): unknown[] {
  return [
    { type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 9000, outputTokens: 40, totalTokens: 9040 } } },
    { type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: finishKind }, replayState: {} } },
  ]
}

/** 造一个只用于采集的 Observer 装置。 */
function observerRig(options: { reasoningProxyEnabled: boolean }): {
  observer: Observer
  samples: ModelSignalSample[]
} {
  const samples: ModelSignalSample[] = []
  const observer = new Observer({
    pseudonymizer: new Pseudonymizer(generateHashKey()),
    emit: () => {},
    reasoningProxyEnabled: options.reasoningProxyEnabled,
    onSample: (sample) => samples.push(sample),
  })
  return { observer, samples }
}

/** 从样本里取测量（没有就失败）。 */
function measurementOfSample(sample: ModelSignalSample | undefined): NonNullable<ModelSignalSample['measurement']> {
  assert.ok(sample, '样本必须存在')
  assert.ok(sample.measurement, '样本必须带测量')
  return sample.measurement
}

/* ------------------------------------------------------------------ *
 * 1. proxySignalFromStream：完整体与去重
 * ------------------------------------------------------------------ */

test('1a. 完整思考流 → Proxy 字节数（增量与 block-end 不重复计数）', () => {
  const signal = proxySignalFromStream(reasoningStream(SENTINEL))
  assert.equal(signal.source, 'proxy')
  if (signal.source !== 'proxy') return
  assert.equal(signal.complete, true)
  assert.equal(signal.unit, 'utf8_bytes')
  assert.equal(signal.measurementVersion, REASONING_MEASUREMENT_VERSION)
  assert.equal(signal.value, Buffer.byteLength(SENTINEL, 'utf8'), '只数一次，不能把 block-end 再加一遍')
})

test('1b. 完整但没有思考内容 → Proxy 0（只有确认完整才允许 0）', () => {
  const signal = proxySignalFromStream(plainStream())
  assert.equal(signal.source, 'proxy')
  if (signal.source !== 'proxy') return
  assert.equal(signal.value, 0)
})

test('1c. 没有 reasoning-chunks、只有 block-start/end → 用 block-end 兜底', () => {
  const signal = proxySignalFromStream(reasoningStream(SENTINEL, { includeChunks: false }))
  assert.equal(signal.source, 'proxy')
  if (signal.source !== 'proxy') return
  assert.equal(signal.value, Buffer.byteLength(SENTINEL, 'utf8'))
})

test('1d. 中断 / 错误 / 缺 finish / 缺 block-end → unavailable（绝不算 0）', () => {
  const aborted = proxySignalFromStream(reasoningStream(SENTINEL, { finishKind: 'error' }))
  assert.equal(aborted.source, 'unavailable')
  if (aborted.source === 'unavailable') assert.equal(aborted.reason, 'FINISH_ERROR')

  const missingFinish = proxySignalFromStream(reasoningStream(SENTINEL).slice(0, 3))
  assert.equal(missingFinish.source, 'unavailable')
  if (missingFinish.source === 'unavailable') assert.equal(missingFinish.reason, 'MISSING_FINISH')

  const incomplete = proxySignalFromStream(reasoningStream(SENTINEL, { includeEnd: false }))
  assert.equal(incomplete.source, 'unavailable')
  if (incomplete.source === 'unavailable') assert.equal(incomplete.reason, 'INCOMPLETE_THINKING_BLOCK')

  assert.equal(proxySignalFromStream(undefined).source, 'unavailable')
  assert.equal(proxySignalFromStream('not-an-array').source, 'unavailable')
})

test('1e. 格式未知 / 达扫描上限 → unavailable（绝不猜）', () => {
  const unknownItem = [...reasoningStream(SENTINEL), { type: 'future-format', body: SENTINEL }]
  const unknown = proxySignalFromStream(unknownItem)
  assert.equal(unknown.source, 'unavailable')
  if (unknown.source === 'unavailable') assert.equal(unknown.reason, 'UNKNOWN_STREAM_FORMAT')

  const endWithoutStart = proxySignalFromStream(reasoningStream(SENTINEL, { includeStart: false }))
  assert.equal(endWithoutStart.source, 'unavailable')
  if (endWithoutStart.source === 'unavailable') assert.equal(endWithoutStart.reason, 'UNKNOWN_STREAM_FORMAT')

  const tooMany = Array.from({ length: PROXY_MAX_STREAM_ITEMS + 1 }, () => ({
    type: 'chunk',
    time: 1,
    chunk: { type: 'usage', usage: { inputTokens: 1 } },
  }))
  const limited = proxySignalFromStream(tooMany)
  assert.equal(limited.source, 'unavailable')
  if (limited.source === 'unavailable') assert.equal(limited.reason, 'SCAN_LIMIT')
})

/* ------------------------------------------------------------------ *
 * 2. Usage 优先（含显式 0）
 * ------------------------------------------------------------------ */

test('2a. Usage 显式 0 优先于 Proxy（即使思考流有内容）', () => {
  const rig = observerRig({ reasoningProxyEnabled: true })
  rig.observer.handle('s1', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  rig.observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 9000, outputTokens: 100, totalTokens: 9100, reasoningTokens: 0 },
      stream: reasoningStream(SENTINEL) as never,
    }),
  )
  const measurement = measurementOfSample(rig.samples[0])
  assert.equal(measurement.source, 'usage')
  assert.equal(measurement.value, 0)
  assert.equal(measurement.unit, 'tokens')
  const route = rig.observer.routes()[0]
  assert.equal(route?.reasoning.usage, 1)
  assert.equal(route?.reasoning.proxy, 0)
})

test('2b. Usage 缺 reasoning 字段且 Proxy 开启 → 走 Proxy 字节数', () => {
  const rig = observerRig({ reasoningProxyEnabled: true })
  rig.observer.handle('s1', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  rig.observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 9000, outputTokens: 100, totalTokens: 9100 },
      stream: reasoningStream(SENTINEL) as never,
    }),
  )
  const measurement = measurementOfSample(rig.samples[0])
  assert.equal(measurement.source, 'proxy')
  assert.equal(measurement.unit, 'utf8_bytes')
  assert.equal(measurement.value, Buffer.byteLength(SENTINEL, 'utf8'))
  assert.equal(rig.observer.routes()[0]?.reasoning.proxy, 1)
})

test('2c. Proxy 默认关闭 → unavailable（不伪造 0）', () => {
  const rig = observerRig({ reasoningProxyEnabled: false })
  rig.observer.handle('s1', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  rig.observer.handle(
    's1',
    messageEvent(1, 1, { seq: 2, time: 1_200, usage: { inputTokens: 9000, outputTokens: 100 }, stream: reasoningStream(SENTINEL) as never }),
  )
  assert.equal(rig.samples[0]?.measurement, undefined)
  const reasoning = rig.observer.routes()[0]?.reasoning
  assert.equal(reasoning?.unavailable, 1)
  assert.equal(reasoning?.lastUnavailableReason, 'PROXY_DISABLED')
})

/* ------------------------------------------------------------------ *
 * 3. 启动缓冲净化 + 哨兵零泄漏
 * ------------------------------------------------------------------ */

test('3a. 缓冲净化：思考正文在进入缓冲前就被剥离，Proxy 测量保留', () => {
  const event = messageEvent(1, 1, {
    seq: 2,
    time: 1_200,
    usage: { inputTokens: 9000, outputTokens: 100 },
    stream: reasoningStream(SENTINEL) as never,
  })
  const sanitized = sanitizeSessionEventForBuffer(event, { reasoningProxyEnabled: true })
  const serialized = JSON.stringify(sanitized.event)
  assert.equal(serialized.includes(SENTINEL), false, '净化后的事件里不能有思考正文')
  assert.ok(sanitized.reasoningSignal, '必须带剥离前算好的 Proxy 测量')
  if (sanitized.reasoningSignal?.source === 'proxy') {
    assert.equal(sanitized.reasoningSignal.value, Buffer.byteLength(SENTINEL, 'utf8'))
  }
  // 结构保留：条目数不变、finish 还在。
  const stream = (sanitized.event.data as { stream?: unknown[] }).stream ?? []
  assert.equal(stream.length, reasoningStream(SENTINEL).length)

  // Proxy 关闭时也要剥离（隐私红线不依赖开关）。
  const off = sanitizeSessionEventForBuffer(event, { reasoningProxyEnabled: false })
  assert.equal(JSON.stringify(off.event).includes(SENTINEL), false)
  assert.equal(off.reasoningSignal, undefined)
})

test('3b. 消息正文里的 reasoning 块也要剥离', () => {
  const event = ev(2, 1_200, 'assistant/message', {
    turn: 1,
    step: 1,
    usage: { inputTokens: 10, outputTokens: 5 },
    message: {
      role: 'assistant',
      source: { provider: 'synthetic', model: 'synthetic' },
      content: [
        { type: 'reasoning', text: SENTINEL },
        { type: 'text', text: 'OK' },
      ],
    },
    stream: [],
  })
  const sanitized = sanitizeSessionEventForBuffer(event, { reasoningProxyEnabled: true })
  assert.equal(JSON.stringify(sanitized.event).includes(SENTINEL), false)
})

/** 读一个文件；不存在返回空串。 */
async function readIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

/** 等待 store ready 且队列清空。 */
async function settle(guard: QualityGuard): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = guard.statusValue() as {
      storeReady?: boolean
      quality?: { available?: boolean }
      queue?: { pending?: number; inFlight?: number }
    }
    if (
      value.storeReady === true &&
      value.quality?.available === true &&
      (value.queue?.pending ?? 0) === 0 &&
      (value.queue?.inFlight ?? 0) === 0
    ) {
      return
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

/** 假 ctx：只记录监听器（够插件 attach 用）。 */
function fakeCtx(): { ctx: Record<string, unknown>; listeners: Map<string, ((...args: any[]) => unknown)[]> } {
  const listeners = new Map<string, ((...args: any[]) => unknown)[]>()
  const noop = (): void => {}
  const ctx = {
    on(event: string, listener: (...args: any[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return noop
    },
    effect(fn: () => (() => void) | void) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : noop
    },
    get() {
      return undefined
    },
    commands: { register: () => noop },
    tools: { register: () => noop, guard: () => noop },
  }
  return { ctx, listeners }
}

function emitSession(
  listeners: Map<string, ((...args: any[]) => unknown)[]>,
  sessionId: string,
  event: unknown,
): void {
  for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
}

test('3c. 启动缓冲 / 异常 / 卸载路径：哨兵字符串零泄漏', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-privacy-'))
  const { ctx, listeners } = fakeCtx()
  const guard = new QualityGuard(resolveConfig({ enabled: true, storeDir: dir, reasoningProxyEnabled: true }))
  guard.attach(ctx as never)

  // 立刻投递（store 尚未打开 → 走启动缓冲），事件里藏哨兵。
  emitSession(listeners, 'session-buffer', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  emitSession(
    listeners,
    'session-buffer',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 9000, outputTokens: 100 },
      stream: reasoningStream(SENTINEL) as never,
    }),
  )
  // 异常路径：错误 finish 的 attempt（含哨兵）。
  emitSession(
    listeners,
    'session-buffer',
    { type: 'assistant/attempt', seq: 3, time: 1_300, data: { turn: 1, step: 2, stream: reasoningStream(SENTINEL, { finishKind: 'error' }) } },
  )

  await settle(guard)

  // 卸载路径：dispose 后再投递一条带哨兵的事件。
  guard.dispose()
  emitSession(
    listeners,
    'session-buffer',
    messageEvent(1, 3, {
      seq: 4,
      time: 1_400,
      usage: { inputTokens: 9000, outputTokens: 100 },
      stream: reasoningStream(SENTINEL) as never,
    }),
  )

  const files = await Promise.all([
    readIfExists(join(dir, 'telemetry.jsonl')),
    readIfExists(join(dir, 'audit.jsonl')),
    readIfExists(join(dir, 'state.jsonl')),
  ])
  const outputs = [guard.statusText(), JSON.stringify(guard.statusValue())]
  for (const content of [...files, ...outputs]) {
    assert.equal(content.includes(SENTINEL), false, '哨兵绝不能出现在落盘内容或命令输出里')
  }

  // 采集本身仍然工作：Proxy 轨道观测到至少 1 条，且 store 已写入。
  const status = guard.statusValue() as { modelSignal?: { proxy?: { observed?: number } }; reasoningProxy?: { enabled?: boolean } }
  assert.equal(status.reasoningProxy?.enabled, true)
  assert.ok((status.modelSignal?.proxy?.observed ?? 0) >= 1, '启动缓冲里的 Proxy 测量必须被重放')

  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

/* ------------------------------------------------------------------ *
 * 4. 重试 / 并发不串样；双轨基线隔离
 * ------------------------------------------------------------------ */

test('4a. 同一步重试与并发：样本 id 与测量互不串', () => {
  const rig = observerRig({ reasoningProxyEnabled: true })
  rig.observer.handle('s1', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  // 同一 (turn, step) 的两次 attempt（重试），以及另一个并发会话的同一 (turn, step)。
  rig.observer.handle('s1', messageEvent(1, 1, { seq: 2, time: 1_200, usage: { inputTokens: 9000, outputTokens: 10 }, stream: reasoningStream('AAAA') as never }))
  rig.observer.handle('s1', messageEvent(1, 1, { seq: 3, time: 1_300, usage: { inputTokens: 9000, outputTokens: 10 }, stream: reasoningStream('BBBBBBBB') as never }))
  rig.observer.handle('s2', messageEvent(1, 1, { seq: 2, time: 1_400, usage: { inputTokens: 9000, outputTokens: 10 }, stream: reasoningStream('CCCCCCCCCCCC') as never }))

  assert.equal(rig.samples.length, 3)
  const ids = rig.samples.map((sample) => sample.id)
  assert.equal(new Set(ids).size, 3, '样本 id 必须唯一')
  const values = rig.samples.map((sample) => measurementOfSample(sample).value)
  assert.deepEqual(values, [4, 8, 12], '每条样本只数自己的思考流，绝不串样')
})

test('4b. 双轨基线隔离：Usage 与 Proxy 各自建组、各自达标', () => {
  const samples: ModelSignalSample[] = []
  const detector = new ModelSignalDetector()
  const observer = new Observer({
    pseudonymizer: new Pseudonymizer(generateHashKey()),
    emit: () => {},
    reasoningProxyEnabled: true,
    onSample: (sample) => {
      samples.push(sample)
      detector.observe(sample)
    },
  })

  const finish = (): unknown => [
    { type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'stop' }, replayState: {} } },
  ]
  observer.handle('dual', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  // 25 条 Usage（显式 reasoningTokens）→ Usage 轨道建立基线。
  for (let i = 0; i < 25; i += 1) {
    observer.handle(
      'dual',
      messageEvent(2 + i, 1, {
        seq: 10 + i,
        time: 1_200 + i,
        usage: { inputTokens: 9000, outputTokens: 1000, reasoningTokens: 200 },
        stream: finish() as never,
      }),
    )
  }
  // 27 条 Proxy（没有 reasoningTokens）→ Proxy 轨道建立基线（窗口 7）。
  for (let i = 0; i < 27; i += 1) {
    observer.handle(
      'dual',
      messageEvent(100 + i, 1, {
        seq: 100 + i,
        time: 2_000 + i,
        usage: { inputTokens: 9000, outputTokens: 100 },
        stream: reasoningStream('思考' + String(i)) as never,
      }),
    )
  }

  assert.equal(samples.length, 52)
  // 合成的样本时间在 1970 年量级：显式给一个靠近它们的 now，避免"过期"影响基线判定。
  const status = detector.status(3_000)
  assert.equal(status.usage.readyGroups, 1, 'Usage 轨道必须独立达标')
  assert.equal(status.proxy.readyGroups, 1, 'Proxy 轨道必须独立达标')
  assert.equal(status.usage.groups, 1)
  assert.equal(status.proxy.groups, 1)
})
