/**
 * Step 1 验收测试（node:test + node:assert/strict）。
 *
 * 原则：
 * - 全部离线：不联网、不依赖 DSH 运行时；
 * - 全部写 `os.tmpdir()` 下的临时目录，测试后清理；
 * - 只喂合成事件（见 fixtures.ts），不含任何真实 Prompt 或用户数据。
 *
 * 运行：`pnpm run test`（Node 24 原生类型剥离直接跑 `.ts`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BoundedRecordQueue,
  MAX_QUEUE_RECORDS,
  MAX_ROUTES,
  MAX_SESSIONS,
  Observer,
} from '../src/observe.ts'
import { Pseudonymizer } from '../src/redact.ts'
import { JsonlFile } from '../src/state.ts'
import { apply } from '../src/index.ts'
import type { AssistantStreamRecord, ErrorAttribution, UsageRecord } from '../src/types.ts'
import {
  attemptEvent,
  headerEvent,
  messageEvent,
  retryEvent,
  stepStartEvent,
  turnEndEvent,
  usageStream,
} from './fixtures.ts'

/** 合成会话 id（不是真实会话）。 */
const SESSION = 'synthetic-session'

type AnyRecord = UsageRecord | ErrorAttribution

/** 一套隔离的观察器 + 它发出的记录。 */
function rig(): { observer: Observer; records: AnyRecord[] } {
  const records: AnyRecord[] = []
  const pseudonymizer = new Pseudonymizer(Buffer.alloc(32, 7))
  const observer = new Observer({ pseudonymizer, emit: (record) => records.push(record) })
  return { observer, records }
}

/** 只取 usage 记录。 */
function usageRecords(records: readonly AnyRecord[]): UsageRecord[] {
  return records.filter((record): record is UsageRecord => record.kind === 'usage')
}

/** 只取 audit 归属记录。 */
function auditRecords(records: readonly AnyRecord[]): ErrorAttribution[] {
  return records.filter((record): record is ErrorAttribution => record.kind !== 'usage')
}

/** 断言恰好一条并返回它。 */
function single<T>(items: readonly T[]): T {
  assert.equal(items.length, 1)
  return items[0] as T
}

/** 建一个临时目录（调用方负责清理）。 */
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'mqg-test-'))
}

test('1. 同一 attempt 的重复 usage 快照只取最后一个，不求和', () => {
  const { observer, records } = rig()
  const stream = usageStream(
    { inputTokens: 10, outputTokens: 100 },
    { inputTokens: 10, outputTokens: 150 },
    { inputTokens: 10, outputTokens: 180 },
  )
  observer.handle(SESSION, messageEvent(1, 1, { stream }))
  const record = single(usageRecords(records))
  assert.equal(record.usageSource, 'stream')
  assert.equal(record.normalized?.outputTokens, 180)
  assert.equal(record.normalized?.inputTokens, 10)
  // 求和会得到 430，必须是 180。
  assert.notEqual(record.normalized?.outputTokens, 430)
})

test('2. assistant/message.usage 优先于 stream 里的 usage', () => {
  const { observer, records } = rig()
  const stream = usageStream({ inputTokens: 1, outputTokens: 5 })
  observer.handle(SESSION, messageEvent(1, 1, { stream, usage: { inputTokens: 2, outputTokens: 9 } }))
  const record = single(usageRecords(records))
  assert.equal(record.usageSource, 'message')
  assert.equal(record.normalized?.outputTokens, 9)
  assert.equal(record.normalized?.inputTokens, 2)
})

test('3. 同一 seq 的重复投递幂等：只产生 1 条记录', () => {
  const { observer, records } = rig()
  const event = messageEvent(1, 1, { stream: usageStream({ inputTokens: 1, outputTokens: 2 }) })
  observer.handle(SESSION, event)
  observer.handle(SESSION, event)
  observer.handle(SESSION, event)
  assert.equal(usageRecords(records).length, 1)
  assert.equal(records.length, 1)
})

test('4. 不同 attempt 分别结算：attempt 递增，重试标记落在后一条', () => {
  const { observer, records } = rig()
  observer.handle(SESSION, stepStartEvent(1, 900, 1, 1))
  observer.handle(
    SESSION,
    attemptEvent(1, 1, { seq: 2, time: 1_000, stream: usageStream({ inputTokens: 10, outputTokens: 1 }) }),
  )
  observer.handle(SESSION, retryEvent(3, 1_100, 1, 1, 1, { code: 'SERVER', status: 500 }))
  observer.handle(
    SESSION,
    messageEvent(1, 1, { seq: 4, time: 2_000, stream: usageStream({ inputTokens: 10, outputTokens: 7 }) }),
  )
  const all = usageRecords(records)
  assert.equal(all.length, 2)
  assert.equal(all[0]?.attempt, 1)
  assert.equal(all[0]?.retryIndex, 0)
  assert.equal(all[0]?.afterFailureCode, undefined)
  assert.equal(all[1]?.attempt, 2)
  assert.equal(all[1]?.retryIndex, 1)
  assert.equal(all[1]?.afterFailureCode, 'SERVER')
  // 延迟 = attempt 事件 time - step/start time（§2.2-10），与 Date.now() 无关。
  assert.equal(all[0]?.latencyMs, 100)
})

test('5. 缓存桶：input+output+cacheRead+cacheWrite 与 total 一致 → consistent', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, {
      usage: { inputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 50, outputTokens: 20, totalTokens: 1080 },
    }),
  )
  const record = single(usageRecords(records))
  assert.equal(record.verdict, 'consistent')
  assert.ok(!record.checks.includes('TOTAL_DISAGREES'))
  assert.ok(!record.checks.includes('TOTAL_UNVERIFIED'))
  assert.ok(record.checks.includes('RAW_USAGE_UNAVAILABLE'))
  assert.equal(record.normalized?.cacheReadTokens, 1000)
})

test('6. total 不一致 → TOTAL_DISAGREES 且 verdict=disagrees', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, {
      usage: { inputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 50, outputTokens: 20, totalTokens: 999 },
    }),
  )
  const record = single(usageRecords(records))
  assert.ok(record.checks.includes('TOTAL_DISAGREES'))
  assert.equal(record.verdict, 'disagrees')
})

test('7. 缺 totalTokens → TOTAL_UNVERIFIED，且记录里不存在该键', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, {
      usage: { inputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 50, outputTokens: 20 },
    }),
  )
  const record = single(usageRecords(records))
  assert.ok(record.checks.includes('TOTAL_UNVERIFIED'))
  assert.equal(record.verdict, 'unverifiable')
  assert.ok(record.normalized !== undefined)
  assert.equal('totalTokens' in (record.normalized ?? {}), false)
})

test('8. reasoning 缺失 ≠ reasoning 为 0', () => {
  const { observer, records } = rig()
  observer.handle(SESSION, messageEvent(1, 1, { seq: 1, usage: { inputTokens: 1, outputTokens: 2 } }))
  observer.handle(
    SESSION,
    messageEvent(1, 2, { seq: 2, usage: { inputTokens: 1, outputTokens: 2, reasoningTokens: 0 } }),
  )
  const all = usageRecords(records)
  assert.equal(all.length, 2)
  assert.ok(all[0]?.checks.includes('REASONING_ABSENT'))
  assert.ok(!all[1]?.checks.includes('REASONING_ABSENT'))
  assert.equal(all[1]?.normalized?.reasoningTokens, 0)
})

test('9. reasoningTokens > outputTokens → REASONING_GT_OUTPUT 且 verdict=disagrees', () => {
  const { observer, records } = rig()
  observer.handle(SESSION, messageEvent(1, 1, { usage: { inputTokens: 1, outputTokens: 5, reasoningTokens: 9 } }))
  const record = single(usageRecords(records))
  assert.ok(record.checks.includes('REASONING_GT_OUTPUT'))
  assert.equal(record.verdict, 'disagrees')
})

test('10. 用户取消但有前缀：记录存在、含 INTERRUPTED、不算能力样本', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, { usage: { inputTokens: 10, outputTokens: 30 }, interrupted: true }),
  )
  const record = single(usageRecords(records))
  assert.equal(record.interrupted, true)
  assert.ok(record.checks.includes('INTERRUPTED'))
  assert.equal(record.countsAsCapabilitySample, false)
})

test('11. 失败 attempt：FAILED_ATTEMPT 且不算能力样本', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, {
      usage: { inputTokens: 10, outputTokens: 30 },
      failure: { code: 'RATE_LIMIT', status: 429 },
    }),
  )
  const record = single(usageRecords(records))
  assert.equal(record.errorClass, 'RATE_LIMIT')
  assert.equal(record.errorStatus, 429)
  assert.ok(record.checks.includes('FAILED_ATTEMPT'))
  assert.equal(record.countsAsCapabilitySample, false)
})

test('12. 完全没有 usage → usageSource=none、verdict=no-usage、无 normalized 键', () => {
  const { observer, records } = rig()
  observer.handle(SESSION, attemptEvent(1, 1, { stream: [] }))
  const record = single(usageRecords(records))
  assert.equal(record.usageSource, 'none')
  assert.equal(record.verdict, 'no-usage')
  assert.equal('normalized' in record, false)
  assert.equal(record.countsAsCapabilitySample, false)
})

test('13. turn/end 的 error 归因写入 audit（不改写 telemetry）', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    attemptEvent(1, 1, { seq: 2, time: 1_000, stream: usageStream({ inputTokens: 1, outputTokens: 2 }) }),
  )
  observer.handle(
    SESSION,
    turnEndEvent(3, 1_500, 1, { kind: 'error', error: { message: 'SYNTHETIC', code: 'SERVER', status: 500 } }),
  )
  const usage = single(usageRecords(records))
  const audit = single(auditRecords(records))
  assert.equal(audit.kind, 'error-attribution')
  assert.equal(audit.errorClass, 'SERVER')
  assert.equal(audit.errorStatus, 500)
  assert.equal(audit.turn, 1)
  assert.equal(audit.step, 1)
  assert.equal(audit.seq, 2)
  // telemetry 行 append-only：归因不改它。
  assert.equal(usage.errorClass, undefined)
})

test('14. routeKey 稳定与隔离：同 provider/model 相同，reasoningEffort 变化则不同', () => {
  const { observer, records } = rig()
  observer.handle(SESSION, headerEvent(1, 1_000, 'deepseek-official', 'deepseek-v4', { reasoningEffort: 'high' }))
  observer.handle(SESSION, messageEvent(1, 1, { seq: 2, stream: usageStream({ inputTokens: 1, outputTokens: 2 }) }))
  observer.handle(SESSION, headerEvent(3, 2_000, 'deepseek-official', 'deepseek-v4', { reasoningEffort: 'high' }))
  observer.handle(SESSION, messageEvent(1, 2, { seq: 4, stream: usageStream({ inputTokens: 1, outputTokens: 2 }) }))
  observer.handle(SESSION, headerEvent(5, 3_000, 'deepseek-official', 'deepseek-v4', { reasoningEffort: 'low' }))
  observer.handle(SESSION, messageEvent(1, 3, { seq: 6, stream: usageStream({ inputTokens: 1, outputTokens: 2 }) }))
  observer.handle(SESSION, headerEvent(7, 4_000, 'deepseek-official', undefined))
  observer.handle(SESSION, messageEvent(1, 4, { seq: 8, stream: usageStream({ inputTokens: 1, outputTokens: 2 }) }))

  const all = usageRecords(records)
  assert.equal(all.length, 4)
  assert.equal(all[0]?.routeKey, all[1]?.routeKey)
  assert.notEqual(all[0]?.routeKey, all[2]?.routeKey)
  assert.equal(all[0]?.protocol, 'anthropic-messages')
  assert.equal(all[0]?.modelVersionKnown, true)
  assert.equal(all[3]?.modelVersionKnown, false)
  assert.equal('model' in (all[3] ?? {}), false)
  // 同一次观测里 route 统计按 routeKey 归并。
  assert.equal(observer.routes().length, 3)
})

test('15. JSONL 末尾半行修复：报告 repair，残片成损坏行，后续追加正常', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'telemetry.jsonl')
    await writeFile(file, '{"a":1}\n{"b":2', 'utf8')
    const jsonl = new JsonlFile(file)
    const opened = await jsonl.open()
    assert.equal(opened.repairs.length, 1)
    const repair = opened.repairs[0]
    assert.ok(repair !== undefined)
    assert.equal(repair.kind, 'tail-repair')
    assert.equal(repair.bytes, Buffer.byteLength('{"b":2', 'utf8'))
    assert.equal(repair.previewLength, '{"b":2'.length)
    assert.match(repair.sha256, /^[0-9a-f]{64}$/u)
    // 残片与紧随其后的 tail-repair（sha256 匹配）是已修复证据，不是中间损坏。
    assert.equal(opened.corruptAt, undefined)

    await jsonl.append({ kind: 'new', n: 3 })
    const all = await jsonl.readAll()
    assert.equal(all.corruptAt, undefined)
    const parsed = all.records as Array<Record<string, unknown>>
    assert.equal(parsed.length, 3)
    assert.equal(parsed[0]?.a, 1)
    assert.equal(parsed[1]?.kind, 'tail-repair')
    assert.equal(parsed[2]?.n, 3)
    // 文件权限 0o600（POSIX）；Windows 上 chmod 语义不同，只验证文件可读且以换行结尾。
    const info = await stat(file)
    if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600)
    assert.equal((await readFile(file, 'utf8')).endsWith('\n'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('16. 并发追加 50 条不丢行；单条超过 8 KiB 直接拒绝', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'concurrent.jsonl')
    const jsonl = new JsonlFile(file)
    await jsonl.open()
    await Promise.all(Array.from({ length: 50 }, (_unused, index) => jsonl.append({ index })))
    const all = await jsonl.readAll()
    assert.equal(all.corruptAt, undefined)
    assert.equal(all.records.length, 50)
    for (const record of all.records as Array<Record<string, number>>) {
      assert.equal(typeof record.index, 'number')
    }
    // 单条记录上限 8 KiB（§3.6）：拒绝且不污染文件。
    await assert.rejects(() => jsonl.append({ padding: 'x'.repeat(9 * 1024) }), /MQG_RECORD_TOO_LARGE/u)
    assert.equal((await jsonl.readAll()).records.length, 50)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('17. 白名单：正文/推理/工具参数原文绝不落盘', () => {
  const { observer, records } = rig()
  const stream: AssistantStreamRecord[] = [
    { type: 'text-chunks', time: 1, text: 'SECRET_PROMPT' },
    { type: 'reasoning-chunks', time: 2, text: 'SECRET_PROMPT' },
    { type: 'tool-call-chunks', time: 3, id: 'tool-1', name: 'SECRET_PROMPT', argumentsChunks: ['SECRET_PROMPT'] },
    { type: 'chunk', time: 4, chunk: { type: 'text-delta', index: 0, text: 'SECRET_PROMPT' } },
    { type: 'chunk', time: 5, chunk: { type: 'reasoning-delta', index: 0, text: 'SECRET_PROMPT' } },
    { type: 'chunk', time: 6, chunk: { type: 'tool-call-delta', index: 0, id: 'tool-1', argumentsDelta: 'SECRET_PROMPT' } },
    { type: 'chunk', time: 7, chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } } },
  ]
  observer.handle(SESSION, messageEvent(1, 1, { stream }))
  assert.equal(usageRecords(records).length, 1)
  assert.equal(JSON.stringify(records).includes('SECRET_PROMPT'), false)
})

test('18. 有界：记录队列与采集状态都不无界增长，并报告丢弃/淘汰计数', () => {
  const queue = new BoundedRecordQueue<UsageRecord>(MAX_QUEUE_RECORDS)
  const pseudonymizer = new Pseudonymizer(Buffer.alloc(32, 7))
  const observer = new Observer({
    pseudonymizer,
    emit: (record) => {
      if (record.kind === 'usage') queue.push(record)
    },
  })
  const total = 600
  for (let index = 0; index < total; index += 1) {
    observer.handle(
      `synthetic-session-${String(index)}`,
      messageEvent(1, 1, {
        seq: index + 1,
        time: 1_000 + index,
        stream: usageStream({ inputTokens: 1, outputTokens: 1 }),
      }),
    )
  }
  // 队列有界：只留最新 256 条，其余计入 dropped。
  assert.equal(queue.size, MAX_QUEUE_RECORDS)
  assert.equal(queue.limit, MAX_QUEUE_RECORDS)
  assert.equal(queue.dropped, total - MAX_QUEUE_RECORDS)
  // 会话状态有界：512 个上限 + 淘汰计数。
  assert.equal(observer.stats.sessions, MAX_SESSIONS)
  assert.equal(observer.stats.sessionEvictions, total - MAX_SESSIONS)
  // route 统计同样有界。
  assert.ok(observer.stats.routes <= MAX_ROUTES)
  // 落盘的记录数不可能超过上限（emit 时已被队列截断）。
  assert.equal(queue.pushed, total)
})
test('19. 真机契约形状：命令用 handler、工具用 output+execute（handler 形状的工具真机不可调用）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-reg-'))
  let command: Record<string, any> | undefined
  let tool: Record<string, any> | undefined
  const noop = (): void => {}
  const ctx = {
    on: (_event: string, _listener: (...args: any[]) => void) => () => {},
    effect: (fn: () => (() => void) | void) => {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    get: () => undefined,
    commands: { register: (definition: Record<string, any>) => { command = definition; return noop } },
    tools: { register: (definition: Record<string, any>) => { tool = definition; return noop } },
  }
  apply(ctx, { enabled: true, storeDir: dir })
  try {
    assert.ok(command !== undefined, '命令必须注册')
    assert.equal(command.name, 'mqg')
    assert.equal(typeof command.handler, 'function')
    assert.equal(typeof command.input?.hint, 'string')

    assert.ok(tool !== undefined, '工具必须注册')
    assert.equal(tool.name, 'mqg_status')
    // 真实契约（dsh-tools/src/contracts.ts:26-40）：execute + output 必填，没有 handler。
    assert.equal(typeof tool.execute, 'function', '工具必须有 execute')
    assert.equal(typeof tool.output?.schema, 'object', '工具必须有 output.schema')
    assert.equal(typeof tool.output?.render, 'function', '工具必须有 output.render')
    assert.equal('handler' in tool, false, '工具不得携带不存在于真实契约的 handler 字段')

    const value = await tool.execute({}, {})
    assert.equal(value.operator, 'unverified')
    assert.equal(value.authorization, 'none')
    assert.equal(value.capabilities?.rawUsage, 'not-observed')
    assert.deepEqual(tool.output.render({}, value), [{ type: 'text', text: JSON.stringify(value, null, 2) }])
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
})

test('20. 真实形态：total 能反推缺失桶为 0 时判 consistent，而不是一律 unverifiable', () => {
  // 本机 opencode-go（pi-ai 适配器）真实返回：有 cacheRead、没有 cacheWrite。
  // total 恰好等于 input+output+cacheRead 时，"cacheWrite=0" 是 total 给出的证据，
  // 不是我们的假设，因此应当判 consistent（否则本机每条记录都是 unverifiable）。
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, {
      seq: 1,
      usage: {
        inputTokens: 1334,
        outputTokens: 452,
        cacheReadTokens: 483456,
        totalTokens: 485242,
      },
    }),
  )
  const record = single(usageRecords(records))
  assert.ok(record.checks.includes('TOTAL_CONSISTENT_IMPLIED_ZERO'))
  assert.ok(!record.checks.includes('TOTAL_UNVERIFIED'))
  assert.ok(!record.checks.includes('TOTAL_DISAGREES'))
  assert.equal(record.verdict, 'consistent')
  // cacheWrite 仍然不落盘（缺失就是缺失，不补 0）。
  assert.equal('cacheWriteTokens' in (record.normalized ?? {}), false)
})

test('21. 反推也对不上时仍判 unverifiable（不把不确定性洗成通过）', () => {
  const { observer, records } = rig()
  observer.handle(
    SESSION,
    messageEvent(1, 1, {
      seq: 1,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 500,
        // 真实和应为 620，这里给一个对不上的 total
        totalTokens: 999,
      },
    }),
  )
  const record = single(usageRecords(records))
  assert.ok(record.checks.includes('TOTAL_UNVERIFIED'))
  assert.ok(!record.checks.includes('TOTAL_CONSISTENT_IMPLIED_ZERO'))
  assert.equal(record.verdict, 'unverifiable')
})
