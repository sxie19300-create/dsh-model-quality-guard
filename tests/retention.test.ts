/**
 * V0.3.2 retention 回归：三份 JSONL 的年龄/容量上限、预算安全、state 最新快照、
 * 循环不增长、损坏文件保护、账本内存释放与启动定时器。全部离线、临时目录。
 */

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runRetention, DAY_MS, type RetentionPolicy } from '../src/retention.ts'
import { JsonlFile, parseJsonlText } from '../src/state.ts'
import { BudgetLedger } from '../src/ledger.ts'
import { StateMachine } from '../src/statemachine.ts'
import { DEFAULT_CONFIG, QualityGuard, resolveConfig } from '../src/index.ts'

const NOW = Date.parse('2026-12-15T12:00:00.000Z')

function policy(patch: Partial<RetentionPolicy> = {}): RetentionPolicy {
  return { retentionDays: 30, telemetryMaxBytes: 64 * 1024, auditMaxBytes: 64 * 1024, ...patch }
}

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-retention-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return dir
}

async function writeJsonl(path: string, records: readonly unknown[]): Promise<void> {
  await writeFile(path, records.length === 0 ? '' : records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8')
}

async function readJsonl(path: string): Promise<Array<Record<string, any>>> {
  const parsed = parseJsonlText(await readFile(path, 'utf8'))
  assert.equal(parsed.corruptAt, undefined)
  return parsed.records as Array<Record<string, any>>
}

test('retention 默认配置有界且配置解析会钳制非法值', () => {
  assert.ok(DEFAULT_CONFIG.retentionDays >= 1)
  assert.ok(DEFAULT_CONFIG.retentionIntervalMinutes >= 1)
  assert.ok(DEFAULT_CONFIG.telemetryMaxBytes >= 64 * 1024)
  assert.ok(DEFAULT_CONFIG.auditMaxBytes >= 64 * 1024)
  assert.equal(resolveConfig({}).retentionDays, 30)
  assert.equal(resolveConfig({ retentionDays: 0 }).retentionDays, 1)
  assert.equal(resolveConfig({ retentionDays: 99999 }).retentionDays, 3650)
  assert.equal(resolveConfig({ retentionIntervalMinutes: 0 }).retentionIntervalMinutes, 1)
  assert.equal(resolveConfig({ telemetryMaxBytes: 1024 }).telemetryMaxBytes, 64 * 1024)
  assert.equal(resolveConfig({ auditMaxBytes: 1_000_000 }).auditMaxBytes, 1_000_000)
})

test('telemetry 按年龄裁剪：超过 retentionDays 的记录被删，最新记录保留', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'telemetry.jsonl')
  await writeJsonl(path, [
    { kind: 'usage', t: NOW - 31 * DAY_MS, n: 'old' },
    { kind: 'usage', t: NOW - 29 * DAY_MS, n: 'keep' },
  ])
  const report = await runRetention(dir, policy(), NOW)
  assert.equal(report.files.telemetry.before, 2)
  assert.equal(report.files.telemetry.after, 1)
  assert.equal(report.files.telemetry.removed, 1)
  assert.equal(report.files.telemetry.changed, true)
  const records = await readJsonl(path)
  assert.deepEqual(records.map((record) => record.n), ['keep'])
})

test('telemetry 容量上限：只保留最新后缀，重跑不再改写', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'telemetry.jsonl')
  const records = Array.from({ length: 30 }, (_, index) => ({ kind: 'tool', t: NOW - (29 - index) * 1000, i: index, pad: 'x'.repeat(120) }))
  await writeJsonl(path, records)
  const limit = 1200
  const report = await runRetention(dir, policy({ telemetryMaxBytes: limit }), NOW)
  assert.equal(report.files.telemetry.before, 30)
  assert.ok(report.files.telemetry.after > 0 && report.files.telemetry.after < 30)
  assert.ok(report.files.telemetry.bytesAfter <= limit)
  assert.equal(report.files.telemetry.bytesAfter, (await stat(path)).size)
  const after = await readJsonl(path)
  assert.equal(after[after.length - 1]?.i, 29, '最新记录必须保留')
  assert.equal(after.some((record) => record.i === 0), false, '最旧记录必须被容量裁掉')
  const again = await runRetention(dir, policy({ telemetryMaxBytes: limit }), NOW)
  assert.equal(again.files.telemetry.changed, false)
  assert.equal(again.files.telemetry.bytesAfter, report.files.telemetry.bytesAfter)
})

test('audit 年龄：非预算按 retentionDays，预算记录至少保留 40 天', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'audit.jsonl')
  await writeJsonl(path, [
    { kind: 'probe-round', t: NOW - 31 * DAY_MS, n: 'old-probe' },
    { kind: 'probe-round', t: NOW - 29 * DAY_MS, n: 'recent-probe' },
    { kind: 'budget-reserve', t: NOW - 31 * DAY_MS, roundId: 'r31' },
    { kind: 'budget-settle', t: NOW - 31 * DAY_MS, roundId: 'r31', attemptId: 'r31#1', status: 'sent', actual: {} },
    { kind: 'budget-reserve', t: NOW - 41 * DAY_MS, roundId: 'r41' },
  ])
  const report = await runRetention(dir, policy({ auditMaxBytes: 1024 * 1024 }), NOW)
  assert.equal(report.files.audit.before, 5)
  assert.equal(report.files.audit.after, 3)
  const records = await readJsonl(path)
  assert.ok(records.some((record) => record.n === 'recent-probe'))
  assert.equal(records.some((record) => record.n === 'old-probe'), false)
  assert.ok(records.some((record) => record.roundId === 'r31' && record.kind === 'budget-reserve'))
  assert.ok(records.some((record) => record.roundId === 'r31' && record.kind === 'budget-settle'))
  assert.equal(records.some((record) => record.roundId === 'r41'), false)
})

test('audit 容量：预算记录优先，非预算只保留能装下的最新记录', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'audit.jsonl')
  const nonBudget = Array.from({ length: 20 }, (_, index) => ({ kind: 'probe-round', t: NOW - (19 - index) * 1000, n: index, pad: 'y'.repeat(120) }))
  const budget = { kind: 'budget-reserve', t: NOW, roundId: 'must-keep', pad: 'b'.repeat(80) }
  await writeJsonl(path, [...nonBudget, budget])
  const limit = 1200
  const report = await runRetention(dir, policy({ auditMaxBytes: limit }), NOW)
  assert.equal(report.files.audit.overCap, undefined)
  assert.ok(report.files.audit.bytesAfter <= limit)
  const records = await readJsonl(path)
  assert.ok(records.some((record) => record.roundId === 'must-keep'), '预算记录优先保留')
  assert.equal(records.some((record) => record.n === 0), false, '最旧非预算记录被容量裁掉')
  assert.ok(records.some((record) => record.n === 19), '最新非预算记录优先保留')
})

test('audit 预算记录本身超过上限：报告 overCap 但仍保留预算安全记录', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'audit.jsonl')
  await writeJsonl(path, [
    { kind: 'budget-reserve', t: NOW, roundId: 'budget-big', pad: 'z'.repeat(500) },
    { kind: 'probe-round', t: NOW, n: 'optional', pad: 'z'.repeat(300) },
  ])
  const report = await runRetention(dir, policy({ auditMaxBytes: 100 }), NOW)
  assert.equal(report.files.audit.overCap, true)
  assert.equal(report.files.audit.after, 1)
  assert.ok(report.files.audit.bytesAfter > 100)
  const records = await readJsonl(path)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.roundId, 'budget-big')
})

test('state 只保留每路由最新快照、必要兜底转移与 meta/store', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'state.jsonl')
  const hashKey = Buffer.alloc(32, 7).toString('base64')
  const snapshot = (routeKey: string, state: string, t: number, marker: string): Record<string, unknown> => ({
    kind: 'route-snapshot', v: 1, t, routeKey, provider: 'p', model: 'm', reasoningEffort: 'high',
    state, passStreak: 0, failStreak: 1, modelSignalActive: false, rounds: [], marker,
  })
  await writeJsonl(path, [
    { kind: 'meta', v: 1, hashKey },
    { kind: 'store', v: 1, t: NOW - 100 * DAY_MS, store: 'model-quality-guard' },
    snapshot('route-a', 'UNKNOWN', NOW - 90 * DAY_MS, 'old-a'),
    snapshot('route-a', 'DEGRADED', NOW - DAY_MS, 'latest-a'),
    snapshot('route-b', 'HEALTHY', NOW - DAY_MS, 'latest-b'),
    { kind: 'transition', v: 1, t: NOW - 80 * DAY_MS, routeKey: 'route-a', from: 'UNKNOWN', to: 'HEALTHY', reason: 'x' },
    { kind: 'transition', v: 1, t: NOW - 80 * DAY_MS, routeKey: 'route-b', from: 'UNKNOWN', to: 'HEALTHY', reason: 'x' },
    { kind: 'transition', v: 1, t: NOW - 80 * DAY_MS, routeKey: 'route-c', from: 'UNKNOWN', to: 'SUSPECT', reason: 'L1_FAIL' },
    { kind: 'tail-repair', t: NOW - 90 * DAY_MS, bytes: 1, sha256: '0'.repeat(64), previewLength: 1 },
  ])
  const report = await runRetention(dir, policy(), NOW)
  assert.equal(report.files.state.changed, true)
  const records = await readJsonl(path)
  assert.deepEqual(records.map((record) => record.kind), ['meta', 'store', 'route-snapshot', 'route-snapshot', 'transition'])
  const latestA = records.find((record) => record.kind === 'route-snapshot' && record.routeKey === 'route-a')
  assert.equal(latestA?.marker, 'latest-a')
  assert.equal(latestA?.state, 'DEGRADED')
  assert.equal(records.find((record) => record.routeKey === 'route-c')?.to, 'SUSPECT')
  assert.equal(records.find((record) => record.kind === 'meta')?.hashKey, hashKey)
  const machine = new StateMachine(new JsonlFile(path))
  const loaded = await machine.load()
  assert.equal(loaded.corruptAt, undefined)
  assert.equal(machine.route('route-a')?.state, 'DEGRADED')
  assert.equal(machine.route('route-b')?.state, 'HEALTHY')
  assert.equal(machine.route('route-c')?.state, 'SUSPECT')
})

test('反复写入 + 定时裁剪：telemetry/audit 不超过硬上限，state 不随历史增长', async (t) => {
  const dir = await tempDir(t)
  const telemetryPath = join(dir, 'telemetry.jsonl')
  const auditPath = join(dir, 'audit.jsonl')
  const statePath = join(dir, 'state.jsonl')
  await writeFile(telemetryPath, '', 'utf8')
  await writeFile(auditPath, '', 'utf8')
  await writeFile(statePath, '', 'utf8')
  const telemetryLimit = 2048
  const auditLimit = 2048
  for (let cycle = 0; cycle < 30; cycle += 1) {
    const t = NOW + cycle * 60_000
    let telemetryBatch = ''
    for (let i = 0; i < 12; i += 1) telemetryBatch += JSON.stringify({ kind: 'usage', t, cycle, i, pad: 'x'.repeat(100) }) + '\n'
    await appendFile(telemetryPath, telemetryBatch, 'utf8')
    let auditBatch = ''
    for (let i = 0; i < 12; i += 1) auditBatch += JSON.stringify({ kind: 'probe-round', t, cycle, i, pad: 'y'.repeat(100) }) + '\n'
    await appendFile(auditPath, auditBatch, 'utf8')
    let stateBatch = ''
    for (let i = 0; i < 12; i += 1) {
      stateBatch += JSON.stringify({
        kind: 'route-snapshot', v: 1, t, routeKey: 'route-loop', provider: 'p', model: 'm',
        reasoningEffort: 'high', state: 'HEALTHY', passStreak: i, failStreak: 0, modelSignalActive: false, rounds: [],
      }) + '\n'
    }
    await appendFile(statePath, stateBatch, 'utf8')
    const report = await runRetention(dir, policy({ retentionDays: 3650, telemetryMaxBytes: telemetryLimit, auditMaxBytes: auditLimit }), t)
    assert.ok(report.files.telemetry.bytesAfter <= telemetryLimit)
    assert.ok(report.files.audit.bytesAfter <= auditLimit)
    const stateRecords = await readJsonl(statePath)
    assert.equal(stateRecords.length, 1, '同一路由只应保留一个最新快照')
    assert.equal(stateRecords[0]?.passStreak, 11)
  }
  assert.ok((await stat(telemetryPath)).size <= telemetryLimit)
  assert.ok((await stat(auditPath)).size <= auditLimit)
  assert.ok((await stat(statePath)).size < 2048)
})

test('损坏文件与未换行残片会被跳过且保持原样', async (t) => {
  const dir = await tempDir(t)
  const telemetryPath = join(dir, 'telemetry.jsonl')
  const auditPath = join(dir, 'audit.jsonl')
  const corruptText = `${JSON.stringify({ kind: 'usage', t: NOW })}\nNOT-JSON\n${JSON.stringify({ kind: 'usage', t: NOW })}\n`
  const incompleteText = JSON.stringify({ kind: 'probe-round', t: NOW })
  await writeFile(telemetryPath, corruptText, 'utf8')
  await writeFile(auditPath, incompleteText, 'utf8')
  const report = await runRetention(dir, policy(), NOW)
  assert.equal(report.files.telemetry.skipped, 'CORRUPT')
  assert.equal(report.files.audit.skipped, 'INCOMPLETE_TAIL')
  assert.equal(report.files.telemetry.changed, false)
  assert.equal(report.files.audit.changed, false)
  assert.equal(await readFile(telemetryPath, 'utf8'), corruptText)
  assert.equal(await readFile(auditPath, 'utf8'), incompleteText)
})

test('BudgetLedger.reload 在 audit 裁剪后释放旧预留快照内存', async (t) => {
  const dir = await tempDir(t)
  const auditPath = join(dir, 'audit.jsonl')
  const oldNow = NOW - 50 * DAY_MS
  const ledger = new BudgetLedger(new JsonlFile(auditPath))
  await ledger.load()
  const reserved = await ledger.reserve({
    roundId: 'old-round', level: 1, now: oldNow, timeZoneOffsetMinutes: 0,
    worstCase: { networkAttempts: 2, officialRequests: 0, goRequests: 2, officialCostUSD: 0, goAllowancePercent: 0.1 },
  })
  assert.equal(reserved.ok, true)
  assert.equal(ledger.unsettledReservations(oldNow).length, 1)
  assert.equal(ledger.dayUsage(oldNow, 0).routineRequests, 2)
  const report = await runRetention(dir, policy({ auditMaxBytes: 1024 * 1024 }), NOW)
  assert.equal(report.files.audit.changed, true)
  assert.equal(report.files.audit.after, 0, '超过 40 天的预算预留也应裁剪')
  await ledger.reload()
  assert.equal(ledger.unsettledReservations(NOW).length, 0, '旧快照不能继续占用内存')
  assert.equal(ledger.dayUsage(NOW, 0).routineRequests, 0)
})

function fakeCtx(): Record<string, any> {
  const listeners = new Map<string, ((...args: any[]) => unknown)[]>()
  const noop = (): void => {}
  return {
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
    get() { return undefined },
    commands: { register() { return noop } },
    tools: { register() { return noop }, guard() { return noop } },
  }
}

test('QualityGuard 启动即裁剪历史并启动周期定时器；dispose 清除定时器', async (t) => {
  const dir = await tempDir(t)
  const telemetryPath = join(dir, 'telemetry.jsonl')
  await writeJsonl(telemetryPath, [
    { kind: 'usage', t: NOW - 90 * DAY_MS, marker: 'old' },
    { kind: 'usage', t: NOW - DAY_MS, marker: 'recent' },
  ])
  const guard = new QualityGuard(resolveConfig({
    enabled: true, storeDir: dir, retentionDays: 30, retentionIntervalMinutes: 60,
    telemetryMaxBytes: 64 * 1024, auditMaxBytes: 64 * 1024,
  }))
  try {
    guard.attach(fakeCtx() as never)
    let status: Record<string, any> = {}
    for (let i = 0; i < 300; i += 1) {
      status = guard.statusValue()
      if (status.storeReady === true && status.quality?.available === true) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(status.storeReady, true)
    assert.equal(status.retention?.timerActive, true)
    assert.equal(status.retention?.policy?.retentionDays, 30)
    assert.equal(status.retention?.last?.files?.telemetry?.removed, 1)
    const records = await readJsonl(telemetryPath)
    assert.deepEqual(records.map((record) => record.marker), ['recent'])
    assert.equal((guard.statusValue().files as Array<{ name: string; records: number }>).find((item) => item.name === 'telemetry.jsonl')?.records, 1)
    const second = await guard.runRetention(NOW)
    assert.equal(second?.files.telemetry.removed, 0)
  } finally {
    guard.dispose()
  }
  await new Promise((resolve) => setTimeout(resolve, 10))
  const afterDispose = guard.statusValue() as { retention?: { timerActive?: boolean } }
  assert.equal(afterDispose.retention?.timerActive, false)
})
