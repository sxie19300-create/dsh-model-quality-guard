/**
 * MQG V0.3 Phase 4 · Token 审计与按路由能力状态。
 *
 * 覆盖：
 *   1. 顶层显式 `0` 保留（不会被流内值覆盖或抹掉）；
 *   2. 同一 attempt / 同一口径时用流内快照补足顶层缺失的 `reasoningTokens`；
 *   3. 口径冲突 → 保留可确认的账面字段 + 冲突诊断，且不作为有效 Reasoning 样本；
 *   4. 流内快照 last-wins，禁止求和；
 *   5. Proxy 不进入 Token 审计（不进 normalized、不进费用/账单）；
 *   6. 两个状态入口（`/mqg status` 文本 / `mqg_status` 值）都按路由输出能力状态。
 *
 * 全部离线；临时 store 目录测后清理。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Observer } from '../src/observe.ts'
import type { ModelSignalSample } from '../src/modelsignal.ts'
import { Pseudonymizer, generateHashKey } from '../src/redact.ts'
import {
  QualityGuard,
  capabilityRowsOf,
  resolveConfig,
} from '../src/index.ts'
import { headerEvent, messageEvent } from './fixtures.ts'

/** 一条 usage 流元素。 */
function usageChunk(usage: Record<string, unknown>, time = 1): unknown {
  return { type: 'chunk', time, chunk: { type: 'usage', usage } }
}

/** 一条 finish 流元素。 */
function finishChunk(kind = 'stop'): unknown {
  return { type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind }, replayState: {} } }
}

/** Observer 装置：捕获记录与样本。 */
function rig(options: { reasoningProxyEnabled?: boolean } = {}): {
  observer: Observer
  records: Record<string, unknown>[]
  samples: ModelSignalSample[]
} {
  const records: Record<string, unknown>[] = []
  const samples: ModelSignalSample[] = []
  const observer = new Observer({
    pseudonymizer: new Pseudonymizer(generateHashKey()),
    emit: (record) => records.push(record as unknown as Record<string, unknown>),
    reasoningProxyEnabled: options.reasoningProxyEnabled === true,
    onSample: (sample) => samples.push(sample),
  })
  observer.handle('s1', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  return { observer, records, samples }
}

/** 取唯一一条 usage 记录。 */
function usageRecord(records: Record<string, unknown>[]): Record<string, unknown> {
  const found = records.filter((record) => record.kind === 'usage')
  assert.equal(found.length, 1, `期望 1 条 usage 记录，实际 ${String(found.length)}`)
  return found[0]!
}

/* ------------------------------------------------------------------ *
 * 1. 显式 0
 * ------------------------------------------------------------------ */

test('1a. 顶层显式 reasoningTokens=0 保留，且不被流内值覆盖', () => {
  const { observer, records } = rig()
  observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, reasoningTokens: 0 },
      // 流内快照声称 5：与顶层 0 冲突 → 保留 0 + 冲突诊断，不能悄悄改成 5。
      stream: [usageChunk({ inputTokens: 100, outputTokens: 50, totalTokens: 150, reasoningTokens: 5 }), finishChunk()] as never,
    }),
  )
  const record = usageRecord(records)
  const normalized = record.normalized as Record<string, number>
  assert.equal(normalized.reasoningTokens, 0, '显式 0 必须保留')
  assert.ok((record.checks as string[]).includes('USAGE_SCOPE_CONFLICT'))
  assert.equal(record.verdict, 'unverifiable')
})

test('1b. 顶层显式 0 且流内没有 reasoning 字段 → 无冲突，样本测量是 usage/0', () => {
  const { observer, records, samples } = rig()
  observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 0 },
      stream: [usageChunk({ inputTokens: 100, outputTokens: 50 }), finishChunk()] as never,
    }),
  )
  const record = usageRecord(records)
  assert.equal((record.normalized as Record<string, number>).reasoningTokens, 0)
  assert.ok(!(record.checks as string[]).includes('USAGE_SCOPE_CONFLICT'))
  assert.equal(samples[0]?.measurement?.source, 'usage')
  assert.equal(samples[0]?.measurement?.value, 0)
})

/* ------------------------------------------------------------------ *
 * 2. 同 attempt 补齐
 * ------------------------------------------------------------------ */

test('2. 顶层缺 reasoning、流内同口径有 reasoning → 补足且不标冲突', () => {
  const { observer, records, samples } = rig()
  observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      stream: [usageChunk({ inputTokens: 100, outputTokens: 50, totalTokens: 150, reasoningTokens: 42 }), finishChunk()] as never,
    }),
  )
  const record = usageRecord(records)
  assert.equal((record.normalized as Record<string, number>).reasoningTokens, 42, '同一 attempt 同口径必须补足')
  assert.ok(!(record.checks as string[]).includes('USAGE_SCOPE_CONFLICT'))
  assert.equal(record.countsAsCapabilitySample, true)
  assert.equal(samples[0]?.measurement?.source, 'usage')
  assert.equal(samples[0]?.measurement?.value, 42)
})

/* ------------------------------------------------------------------ *
 * 3. 口径冲突
 * ------------------------------------------------------------------ */

test('3. 顶层与流内账面字段冲突 → 保留顶层账面字段 + 诊断，且不作有效 Reasoning 样本', () => {
  const { observer, records, samples } = rig()
  observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      // 流内是另一次累计状态的快照：input 不同 → 口径冲突。
      stream: [usageChunk({ inputTokens: 200, outputTokens: 50, totalTokens: 250, reasoningTokens: 99 }), finishChunk()] as never,
    }),
  )
  const record = usageRecord(records)
  const normalized = record.normalized as Record<string, number>
  assert.equal(normalized.inputTokens, 100, '账面字段保留顶层可确认值')
  assert.equal(normalized.reasoningTokens, undefined, '冲突时绝不采用流内 reasoning')
  assert.equal(record.usageConflict, 'inputTokens,totalTokens')
  assert.ok((record.checks as string[]).includes('USAGE_SCOPE_CONFLICT'))
  assert.equal(record.countsAsCapabilitySample, false)
  assert.equal(samples[0]?.measurement, undefined, '冲突数据不能当有效 Reasoning 样本')
  assert.equal(observer.routes()[0]?.reasoning.lastUnavailableReason, 'USAGE_SCOPE_CONFLICT')
})

/* ------------------------------------------------------------------ *
 * 4. 快照 last-wins（禁止求和）
 * ------------------------------------------------------------------ */

test('4. 流内累计快照沿用末条有效值，绝不求和', () => {
  const { observer, records, samples } = rig()
  observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      // 顶层没有 usage：完全依赖流内快照。
      stream: [
        usageChunk({ inputTokens: 10, outputTokens: 5, reasoningTokens: 3 }, 1),
        usageChunk({ inputTokens: 20, outputTokens: 8, reasoningTokens: 7 }, 2),
        finishChunk(),
      ] as never,
    }),
  )
  const record = usageRecord(records)
  const normalized = record.normalized as Record<string, number>
  assert.equal(record.usageSource, 'stream')
  assert.equal(normalized.inputTokens, 20, '末条有效值（不是 10 或 30）')
  assert.equal(normalized.reasoningTokens, 7, '末条有效值（不是 3+7）')
  assert.equal(samples[0]?.measurement?.value, 7)
})

/* ------------------------------------------------------------------ *
 * 5. Proxy 不进入 Token 审计
 * ------------------------------------------------------------------ */

test('5. Proxy 测量不写进 normalized、不参与一致性核对，只影响能力状态', () => {
  const { observer, records, samples } = rig({ reasoningProxyEnabled: true })
  observer.handle(
    's1',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 100, outputTokens: 50 },
      stream: [
        { type: 'chunk', time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
        { type: 'reasoning-chunks', time0: 2, index: 0, dt: [1], texts: ['思考正文'] },
        { type: 'chunk', time: 3, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '思考正文' } } },
        finishChunk(),
      ] as never,
    }),
  )
  const record = usageRecord(records)
  const normalized = record.normalized as Record<string, number>
  assert.equal(normalized.reasoningTokens, undefined, 'Proxy 绝不进入 Token 审计')
  assert.ok((record.checks as string[]).includes('REASONING_ABSENT'))
  assert.equal(samples[0]?.measurement?.source, 'proxy')

  const rows = capabilityRowsOf(observer.routes(), true)
  assert.equal(rows[0]?.usage, 'missing', '没有 reasoning 字段 → 当前缺失')
  assert.equal(rows[0]?.proxy, 'available', 'Proxy 已确认可用')
})

/* ------------------------------------------------------------------ *
 * 6. 两个状态入口的按路由输出
 * ------------------------------------------------------------------ */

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

test('6. `/mqg status` 与 `mqg_status` 都按路由报告能力状态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-capability-'))
  const { ctx, listeners } = fakeCtx()
  const guard = new QualityGuard(resolveConfig({ enabled: true, storeDir: dir }))
  guard.attach(ctx as never)
  await settle(guard)

  const emit = (sessionId: string, event: unknown): void => {
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
  }

  // 路由 A：显式 reasoningTokens=0 → usage=available。
  emit('sess-a', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
  emit(
    'sess-a',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_200,
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 0 },
      stream: [finishChunk()] as never,
    }),
  )
  // 路由 B：没有 reasoning 字段、Proxy 关闭 → usage=missing / proxy=disabled。
  emit('sess-b', headerEvent(1, 1_000, 'deepseek-official', 'deepseek-flash', { reasoningEffort: 'high' }))
  emit(
    'sess-b',
    messageEvent(1, 1, {
      seq: 2,
      time: 1_300,
      usage: { inputTokens: 100, outputTokens: 50 },
      stream: [finishChunk()] as never,
    }),
  )
  await settle(guard)

  const value = guard.statusValue() as {
    capabilities?: {
      rawUsage?: string
      reasoningField?: string
      proxyField?: string
      providerRequestId?: string
      perRoute?: { provider: string; usage: string; proxy: string; providerRequestId: string }[]
    }
  }
  assert.equal(value.capabilities?.rawUsage, 'not-observed')
  assert.equal(value.capabilities?.reasoningField, 'available', '至少一条路由确认为可用')
  assert.equal(value.capabilities?.proxyField, 'disabled')
  assert.equal(value.capabilities?.providerRequestId, 'not-observed')
  const perRoute = value.capabilities?.perRoute ?? []
  assert.equal(perRoute.length, 2)
  const byProvider = new Map(perRoute.map((row) => [row.provider, row]))
  assert.equal(byProvider.get('opencode-go')?.usage, 'available')
  assert.equal(byProvider.get('deepseek-official')?.usage, 'missing')
  assert.equal(byProvider.get('deepseek-official')?.proxy, 'disabled')

  const text = guard.statusText()
  assert.match(text, /rawUsage: not-observed/)
  assert.match(text, /perRoute:/)
  assert.match(text, /usage=available/)
  assert.match(text, /usage=missing/)
  assert.match(text, /proxy=disabled/)

  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})
