/**
 * Phase 6A 回归：探针审计必须在**没有后续 session 事件**时也立即落盘。
 *
 * 背景：`/mqg check` 的 `probe-round` / `probe-outcome` 经有界队列异步落盘。修复前
 * `#runCheck` 只 push、不唤醒 drain，因此只有等到下一个 `session/event`（例如下一条
 * 对话消息或 `/mqg status` 命令）或插件 dispose 时才会写盘；若进程在这之前崩溃，
 * 两条探针审计会丢失。
 *
 * 本测试用一个假的 `llm.stream()`（模拟 transport）完成一轮 L1 探针，然后在断言前
 * **不派发任何 session/event、不调用 `/mqg status`、不 dispose**，直接轮询临时
 * `audit.jsonl`，断言同一轮的 `probe-round` 与 `probe-outcome` 都已落盘。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { QualityGuard, resolveConfig } from '../src/index.ts'

/** 一个只提供 llm 服务的假 ctx（其余注册项照 integration.test.ts 的最小形状）。 */
function fakeCtx(llm: unknown): {
  ctx: Record<string, any>
  listeners: Map<string, ((...args: any[]) => unknown)[]>
  commands: Record<string, any>[]
} {
  const listeners = new Map<string, ((...args: any[]) => unknown)[]>()
  const commands: Record<string, any>[] = []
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
    get(name: string) {
      return name === 'llm' ? llm : undefined
    },
    commands: {
      register(definition: Record<string, any>) {
        commands.push(definition)
        return noop
      },
    },
    tools: {
      register() {
        return noop
      },
      guard() {
        return noop
      },
    },
  }
  return { ctx, listeners, commands }
}

async function readOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

function parseRecords(text: string): Record<string, any>[] {
  const records: Record<string, any>[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // 尾部半行（正在写）不算记录；下一轮轮询再读。
    }
  }
  return records
}

/** 等 store 打开、状态机/账本重放完成且队列空闲（只在派发探针**之前**使用）。 */
async function ready(guard: QualityGuard): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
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
  throw new Error('store/scheduler 未在预期时间内就绪')
}

test('探针结束且无后续 session 事件时，probe-round 与 probe-outcome 立即落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-probe-drain-'))
  let instance: QualityGuard | undefined
  try {
    // 模拟 transport：一次 stream 调用只产出答案文本与正常结束，不发任何网络请求。
    let streamCalls = 0
    const llm = {
      stream(): AsyncIterable<unknown> {
        streamCalls += 1
        return (async function* stream(): AsyncIterable<unknown> {
          yield { type: 'text-delta', text: 'A' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    const fake = fakeCtx(llm)
    const config = resolveConfig({
      enabled: true,
      storeDir: dir,
      activeAuditEnabled: true,
      goProvider: 'synthetic-go',
      goModel: 'synthetic-model',
      goReasoningEffort: 'high',
      officialProvider: 'synthetic-official',
      officialModel: 'synthetic-model',
      officialReasoningEffort: 'high',
      goRoundAllowancePercent: 0.5,
    })
    instance = new QualityGuard(config)
    instance.attach(fake.ctx as never)
    await ready(instance)

    const command = fake.commands.find((definition) => definition.name === 'mqg')
    assert.ok(command, 'mqg 命令必须在 fake ctx 中注册')
    const auditPath = join(dir, 'audit.jsonl')
    const auditBefore = parseRecords(await readOrEmpty(auditPath)).length

    const result = command!.handler({ rawInput: 'check 1' })
    assert.equal(result.kind, 'error', '既有映射：/mqg check 用 error kind 承接“已开始”文本')

    // 关键约束：从这里到断言之前，不派发 session/event、不调用 /mqg status、
    // 不 dispose；只读取临时 audit.jsonl。
    let round: Record<string, any> | undefined
    let outcome: Record<string, any> | undefined
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const records = parseRecords(await readOrEmpty(auditPath)).slice(auditBefore)
      round = records.find((record) => record.kind === 'probe-round')
      outcome = records.find((record) => record.kind === 'probe-outcome')
      if (round !== undefined && outcome !== undefined && round.roundId === outcome.roundId) break
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }

    assert.ok(round !== undefined, 'probe-round 必须在无后续事件的情况下已落盘')
    assert.ok(outcome !== undefined, 'probe-outcome 必须在无后续事件的情况下已落盘')
    assert.equal(round!.roundId, outcome!.roundId, '两条记录必须属于同一轮')
    assert.equal(round!.requestsSent.go + round!.requestsSent.official, 2, 'L1 计划为 2 次请求')
    assert.ok(streamCalls >= 2, '模拟 transport 应被调用（L1 两题）')

    // 自此之前没有派发任何会话事件：监听器只在 attach 时注册，没有调用。
    assert.equal((fake.listeners.get('session/event') ?? []).length, 1)
  } finally {
    instance?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
})
test('未配置路由的 probe-skipped 不会滞留在内存：无后续事件也立即落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-probe-skip-'))
  let instance: QualityGuard | undefined
  try {
    const llm = { stream() { throw new Error('must not be called') } }
    const fake = fakeCtx(llm)
    const config = resolveConfig({ enabled: true, storeDir: dir, activeAuditEnabled: true })
    instance = new QualityGuard(config)
    instance.attach(fake.ctx as never)
    await ready(instance)
    const command = fake.commands.find((definition) => definition.name === 'mqg')
    assert.ok(command)
    const auditPath = join(dir, 'audit.jsonl')
    const auditBefore = parseRecords(await readOrEmpty(auditPath)).length
    const result = command!.handler({ rawInput: 'check 1' })
    assert.equal(result.kind, 'error')
    let skipped: Record<string, any> | undefined
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const records = parseRecords(await readOrEmpty(auditPath)).slice(auditBefore)
      skipped = records.find((record) => record.kind === 'probe-skipped' && record.reason === 'ROUTE_NOT_CONFIGURED')
      if (skipped !== undefined) break
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(skipped !== undefined, 'probe-skipped 必须主动唤醒 drain 并落盘')
    assert.match(String(skipped!.detail), /goProvider/u)
  } finally {
    instance?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
})
