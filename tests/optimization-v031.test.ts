/**
 * V0.3.1 回归：批量尾写、增量账本、O(1) 有界集合与门禁快速退出。
 * 全部离线；只使用 os.tmpdir() 下的临时文件并在测试后清理。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { JsonlFile, parseJsonlText, tailAnchorOf } from '../src/state.ts'
import { StateMachine } from '../src/statemachine.ts'
import { BudgetLedger, type ReserveInput } from '../src/ledger.ts'
import { BoundedSet, Observer } from '../src/observe.ts'
import { Pseudonymizer } from '../src/redact.ts'
import { headerEvent, messageEvent, turnEndEvent } from './fixtures.ts'
import {
  GateLedger,
  createGateActivation,
  createGateGuard,
  createGatePreExecuteHandler,
  type GateDecisionDeps,
} from '../src/gate.ts'

async function withTempDir(t: { after(fn: () => Promise<void>): void }, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-opt-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) })
  await fn(dir)
}

test('JsonlFile.appendMany 一次写入全部记录；含超限记录时整批拒绝且不污染文件', async (t) => {
  await withTempDir(t, async (dir) => {
    const path = join(dir, 'many.jsonl')
    const file = new JsonlFile(path)
    await file.open()
    const records = Array.from({ length: 200 }, (_, index) => ({ kind: 'bulk', index }))
    await file.appendMany(records)
    const all = await file.readAll()
    assert.equal(all.records.length, 200)
    assert.deepEqual(all.records[0], records[0])
    assert.deepEqual(all.records[199], records[199])
    const text = await readFile(path, 'utf8')
    assert.equal(text.trimEnd().split('\n').length, 200)
    await assert.rejects(
      () => file.appendMany([{ kind: 'ok' }, { kind: 'too-big', padding: 'x'.repeat(9 * 1024) }]),
      /MQG_RECORD_TOO_LARGE/u,
    )
    assert.equal((await file.readAll()).records.length, 200, '整批拒绝时不能写入前一条')
  })
})

test('JsonlFile 尾读：只读完整新增行；截断/替换由锚点检测并要求全文重读', async (t) => {
  await withTempDir(t, async (dir) => {
    const path = join(dir, 'tail.jsonl')
    await writeFile(path, '{"a":1}\n{"b":2}\n', 'utf8')
    const file = new JsonlFile(path)
    await file.open()
    const before = await file.runExclusive(async (access) => {
      const full = await access.read()
      const bytes = Buffer.from(full, 'utf8')
      const anchor = tailAnchorOf(bytes)
      const empty = await access.readFrom(bytes.length, anchor)
      assert.equal(empty.text, '')
      assert.equal(empty.reset, false)
      const appended = await access.append({ c: 3 })
      assert.ok(Buffer.isBuffer(appended))
      const tail = await access.readFrom(bytes.length, anchor)
      assert.equal(tail.reset, false)
      assert.equal(tail.text, '{"c":3}\n')
      assert.equal(tail.nextOffset, bytes.length + appended.length)
      return { offset: tail.nextOffset, anchor: tail.anchor }
    })
    await writeFile(path, `{"replaced":1}\n{"padding":"${'z'.repeat(300)}"}\n`, 'utf8')
    const replaced = await file.runExclusive((access) => access.readFrom(before.offset, before.anchor))
    assert.equal(replaced.reset, true, '前缀被替换后必须退回全文重放')
    await writeFile(path, '{"short":1}\n', 'utf8')
    const truncated = await file.runExclusive((access) => access.readFrom(before.offset, before.anchor))
    assert.equal(truncated.reset, true, '文件短于已消费偏移时必须退回全文重放')

    const partialPath = join(dir, 'partial.jsonl')
    await writeFile(partialPath, '{"a":1}\n{"partial"', 'utf8')
    const partialFile = new JsonlFile(partialPath)
    const partial = await partialFile.runExclusive((access) => access.readFrom(0, Buffer.alloc(0)))
    assert.equal(partial.text, '{"a":1}\n')
    assert.equal(partial.nextOffset, Buffer.byteLength('{"a":1}\n'))
    assert.equal(partial.reset, false)
  })
})

test('BoundedSet 仍按插入顺序淘汰最旧（Set 迭代序实现 O(1)）', () => {
  const set = new BoundedSet<number>(3)
  set.add(1)
  set.add(2)
  set.add(3)
  set.add(2)
  assert.equal(set.size, 3)
  set.add(4)
  assert.equal(set.has(1), false)
  assert.equal(set.has(2), true)
  assert.equal(set.has(3), true)
  assert.equal(set.has(4), true)
  assert.equal(set.evicted, 1)
})

const T0 = Date.parse('2026-03-10T08:00:00.000Z')

function reserveInput(roundId: string, now: number): ReserveInput {
  return {
    roundId,
    level: 1,
    now,
    timeZoneOffsetMinutes: 0,
    worstCase: { networkAttempts: 2, officialRequests: 0, goRequests: 2, officialCostUSD: 0, goAllowancePercent: 0.1 },
  }
}

test('BudgetLedger 增量尾读能看到另一实例追加；文件被替换会全文重放', async (t) => {
  await withTempDir(t, async (dir) => {
    const path = join(dir, 'audit.jsonl')
    const a = new BudgetLedger(new JsonlFile(path))
    const b = new BudgetLedger(new JsonlFile(path))
    await a.load()
    await b.load()
    assert.equal((await a.reserve(reserveInput('round-a', T0))).ok, true)
    assert.equal((await b.reserve(reserveInput('round-b', T0))).ok, true)
    assert.equal((await a.reserve(reserveInput('round-c', T0))).ok, true)
    assert.equal(a.dayUsage(T0, 0).routineRequests, 6, '每轮 2 槽、三轮共 6 次已占')

    const replacePath = join(dir, 'replace.jsonl')
    const rightPath = join(dir, 'right.jsonl')
    const left = new BudgetLedger(new JsonlFile(replacePath))
    const right = new BudgetLedger(new JsonlFile(rightPath))
    await left.load()
    await right.load()
    assert.equal((await left.reserve(reserveInput('left-0', T0))).ok, true)
    assert.equal((await right.reserve(reserveInput('right-0', T0))).ok, true)
    await writeFile(replacePath, await readFile(rightPath, 'utf8'), 'utf8')
    const after = await left.reserve(reserveInput('left-1', T0))
    assert.equal(after.ok, true, '替换后的旧前缀不能污染下一个判定')
    assert.equal(left.dayUsage(T0, 0).routineRequests, 4, '只剩替换后的 right-0 与 left-1')
  })
})

test('门禁无降级路由时快速退出：不分类、不做参数/目标/路由摘要', async () => {
  let digestCalls = 0
  let routeCalls = 0
  const deps: GateDecisionDeps = {
    ledger: new GateLedger({ operatorVerified: false }),
    activation: () => createGateActivation([]),
    digest: () => { digestCalls += 1; return 'unexpected' },
    workspaceRoot: () => '/ws',
    cwd: () => '/ws',
    routeKeyOf: () => { routeCalls += 1; return 'unexpected-route' },
    now: () => T0,
  }
  const preExecute = createGatePreExecuteHandler(deps)
  const guard = createGateGuard(deps)
  const exec = { name: 'pwsh', arguments: { command: 'rm -rf /' }, agent: { session: { id: 's' } } }
  assert.deepEqual(await preExecute(exec as never), { kind: 'allow' })
  assert.equal(guard(exec as never), undefined)
  assert.equal(digestCalls, 0)
  assert.equal(routeCalls, 0)
})
test('隐私：失败尝试/turn-end 的 requestId 只以 HMAC 伪名进入记录', () => {
  const pseudonymizer = new Pseudonymizer(Buffer.alloc(32, 7))
  const records: Array<Record<string, any>> = []
  const observer = new Observer({ pseudonymizer, emit: (record) => records.push(record as Record<string, any>) })
  const rawAttempt = 'RAW-REQUEST-ATTEMPT-0001'
  const rawTurn = 'RAW-REQUEST-TURN-0002'
  observer.handle('session-privacy', headerEvent(1, 1_000, 'synthetic-provider', 'synthetic-model', { reasoningEffort: 'high' }))
  observer.handle('session-privacy', messageEvent(1, 1, {
    seq: 2,
    time: 1_200,
    usage: { inputTokens: 10, outputTokens: 2 },
    failure: { code: 'SERVER', status: 500, requestId: rawAttempt },
  }))
  observer.handle('session-privacy', turnEndEvent(3, 1_300, 1, { kind: 'error', error: { code: 'SERVER', requestId: rawTurn } }))
  const serialized = JSON.stringify(records)
  assert.equal(serialized.includes(rawAttempt), false)
  assert.equal(serialized.includes(rawTurn), false)
  const usage = records.find((record) => record.kind === 'usage')
  const attribution = records.find((record) => record.kind === 'error-attribution')
  assert.equal(usage?.requestId, pseudonymizer.requestId(rawAttempt))
  assert.equal(attribution?.requestId, pseudonymizer.requestId(rawTurn))
})
test('parseJsonlText：换行结尾的坏末行报损坏；未换行最后残片才忽略', () => {
  const corrupt = parseJsonlText('{"a":1}\nNOT-JSON\n')
  assert.equal(corrupt.corruptAt, 2)
  const inProgress = parseJsonlText('{"a":1}\nNOT-JSON')
  assert.equal(inProgress.corruptAt, undefined)
  assert.equal(inProgress.records.length, 1)
})

test('tail-repair 后 StateMachine/BudgetLedger 不再被永久判损坏', async (t) => {
  await withTempDir(t, async (dir) => {
    const statePath = join(dir, 'state.jsonl')
    await writeFile(statePath, '{"half":', 'utf8')
    const machine = new StateMachine(new JsonlFile(statePath))
    const loaded = await machine.load()
    assert.equal(loaded.repairs, 1)
    assert.equal(loaded.corruptAt, undefined)
    assert.equal(machine.corrupt, false)
    machine.recordModelSignal({
      routeKey: 'route-tail', provider: 'p', model: 'm', reasoningEffort: 'high',
      now: T0, trigger: 'MODEL_SIGNAL', groupKey: 'g',
    })
    await machine.flush()

    const auditPath = join(dir, 'audit.jsonl')
    await writeFile(auditPath, '{"half":', 'utf8')
    const ledger = new BudgetLedger(new JsonlFile(auditPath))
    const ledgerLoaded = await ledger.load()
    assert.equal(ledgerLoaded.repairs, 1)
    assert.equal(ledgerLoaded.corruptAt, undefined)
    assert.equal(ledger.corrupt, false)
    const reserved = await ledger.reserve(reserveInput('round-tail', T0))
    assert.equal(reserved.ok, true)
  })
})
