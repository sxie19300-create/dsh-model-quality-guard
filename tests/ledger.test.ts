/**
 * Step 3 验收测试 · 联合预算账本（`src/ledger.ts`）。
 *
 * 原则：全部离线、全部写 `os.tmpdir()` 临时目录、测后清理；只记账，不发任何请求。
 * 时区一律显式传 `timeZoneOffsetMinutes: 0`（UTC），避免依赖本机时区。
 *
 * 运行：`node --test tests/ledger.test.ts`。
 */

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { JsonlFile } from '../src/state.ts'
import {
  BudgetLedger,
  DEFAULT_BUDGET_LIMITS,
  type BudgetDenyReason,
  type BudgetLimits,
  type Reservation,
  type ReserveInput,
  type ReserveResult,
  type WorstCase,
} from '../src/ledger.ts'
import type { ProbeRoundLevel } from '../src/statemachine.ts'

/** 基准时刻：2026-03-10T08:00:00Z（UTC+0 时区的日键是 2026-03-10）。 */
const T0 = Date.parse('2026-03-10T08:00:00.000Z')
/** 一天。 */
const DAY = 24 * 60 * 60 * 1000
/** 显式时区偏移：UTC。 */
const TZ = 0

/** 测试装置：账本 + 它落的那个文件。 */
interface Rig {
  ledger: BudgetLedger
  dir: string
  file: string
}

/**
 * 删除临时目录（Windows 上 `rm -r` 可能与仍在收尾的追加/锁文件删除竞争，
 * 报 `ENOTEMPTY`，因此带短暂重试；最终仍失败就让测试失败，不掩盖真问题）。
 */
async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
    }
  }
  await rm(dir, { recursive: true, force: true })
}

/** 建测试装置：临时目录 + 已 `load()` 的账本。 */
async function rig(t: TestContext, limits: Partial<BudgetLimits> = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-ledger-'))
  t.after(async () => {
    await removeDir(dir)
  })
  const file = join(dir, 'audit.jsonl')
  const ledger = new BudgetLedger(new JsonlFile(file), limits)
  await ledger.load()
  return { ledger, dir, file }
}

/** 构造一轮最坏情况（默认 1 次 Go 尝试、0 成本、0.01% Go 额度）。 */
function worst(patch: Partial<WorstCase> = {}): WorstCase {
  return {
    networkAttempts: 1,
    officialRequests: 0,
    goRequests: 1,
    officialCostUSD: 0,
    goAllowancePercent: 0.01,
    ...patch,
  }
}

/** 构造 reserve 输入（显式 UTC 偏移）。 */
function input(
  roundId: string,
  now: number,
  worstCase: WorstCase,
  level: ProbeRoundLevel = 1,
): ReserveInput {
  return { roundId, level, now, timeZoneOffsetMinutes: TZ, worstCase }
}

/** 断言预留成功并取出预留。 */
function unwrap(result: ReserveResult): Reservation {
  if (!result.ok) assert.fail(`预期预留成功，实际被拒绝：${result.reason}（${result.detail}）`)
  return result.reservation
}

/** 断言预留被拒绝并取出原因。 */
function denyReason(result: ReserveResult): BudgetDenyReason {
  if (result.ok) assert.fail('预期预留被拒绝，实际预留成功')
  return result.reason
}

/** 取第 index 个 attempt（越界直接失败）。 */
function attemptAt(reservation: Reservation, index: number): Reservation['attempts'][number] {
  const attempt = reservation.attempts[index]
  if (attempt === undefined) assert.fail(`预留里没有第 ${index} 个 attempt`)
  return attempt
}

test('1. 正常预留 + 逐 attempt 结算（4 次 L1 尝试）', async (t) => {
  const { ledger } = await rig(t)
  assert.equal(ledger.limits.maxRoutineRequestsPerDay, DEFAULT_BUDGET_LIMITS.maxRoutineRequestsPerDay)
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 0)
  const reservation = unwrap(
    await ledger.reserve(input('r1', T0, worst({ networkAttempts: 4, goRequests: 4 }))),
  )
  assert.equal(reservation.attempts.length, 4)
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 4, '整轮最坏情况在请求前一次性预留')
  for (const attempt of reservation.attempts) {
    const settled = await ledger.settle({
      roundId: 'r1',
      attemptId: attempt.attemptId,
      now: T0 + 1000,
      timeZoneOffsetMinutes: TZ,
      actual: { officialCostUSD: 0, status: 'sent' },
    })
    assert.equal(settled.ok, true)
    assert.equal(settled.ok === true && settled.duplicate, false)
  }
  const day = ledger.dayUsage(T0, TZ)
  assert.equal(day.routineRequests, 4)
  assert.equal(day.officialCostUSD, 0)
  assert.equal(ledger.unsettledReservations(T0 + 2000).length, 0)
  assert.equal(ledger.monthUsage(T0, TZ).monthKey, '2026-03')
  await ledger.flush()
})

test('2. 日上限 12：用完后第 13 次拒绝 ROUTINE_DAILY_CAP', async (t) => {
  const { ledger } = await rig(t)
  for (let index = 0; index < 12; index += 1) {
    const result = await ledger.reserve(input(`day-${index}`, T0, worst()))
    assert.equal(result.ok, true, `第 ${index + 1} 次预留应当成功`)
  }
  const denied = await ledger.reserve(input('day-12', T0, worst()))
  assert.equal(denyReason(denied), 'ROUTINE_DAILY_CAP')
  // 拒绝不能留下占用。
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 12)
})

test('3. 同 roundId 重复预留 → ALREADY_RESERVED', async (t) => {
  const { ledger } = await rig(t)
  unwrap(await ledger.reserve(input('dup', T0, worst())))
  const denied = await ledger.reserve(input('dup', T0, worst()))
  assert.equal(denyReason(denied), 'ALREADY_RESERVED')
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 1)
})

test('4. officialCostUSD 非有限数（Infinity / NaN）→ COST_UNCOMPUTABLE，不当 0 放行', async (t) => {
  const { ledger } = await rig(t)
  const infinite = await ledger.reserve(
    input('cost-inf', T0, worst({ officialCostUSD: Number.POSITIVE_INFINITY })),
  )
  assert.equal(denyReason(infinite), 'COST_UNCOMPUTABLE')
  const nan = await ledger.reserve(input('cost-nan', T0, worst({ officialCostUSD: Number.NaN })))
  assert.equal(denyReason(nan), 'COST_UNCOMPUTABLE')
  // 也不允许"计划了官方请求却声称 0 成本"。
  const unproven = await ledger.reserve(
    input('cost-zero-official', T0, worst({ officialRequests: 1, officialCostUSD: 0 })),
  )
  assert.equal(denyReason(unproven), 'COST_UNCOMPUTABLE')
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 0, '拒绝不产生占用')
})

test('5. L3 单轮尝试超过 24 次 → L3_ATTEMPTS_CAP；24 次放行', async (t) => {
  const { ledger } = await rig(t)
  const denied = await ledger.reserve(
    input(
      'l3-too-many',
      T0,
      worst({ networkAttempts: 25, officialRequests: 12, goRequests: 12, officialCostUSD: 0.001 }),
      3,
    ),
  )
  assert.equal(denyReason(denied), 'L3_ATTEMPTS_CAP')
  const allowed = await ledger.reserve(
    input(
      'l3-ok',
      T0,
      worst({ networkAttempts: 24, officialRequests: 12, goRequests: 12, officialCostUSD: 0.001 }),
      3,
    ),
  )
  assert.equal(allowed.ok, true)
})

test('6. 官方日费用超限 → OFFICIAL_DAILY_COST', async (t) => {
  const { ledger } = await rig(t, { maxOfficialCostPerDayUSD: 0.01 })
  const denied = await ledger.reserve(
    input('cost-day', T0, worst({ networkAttempts: 1, officialRequests: 1, officialCostUSD: 0.02 }), 2),
  )
  assert.equal(denyReason(denied), 'OFFICIAL_DAILY_COST')
})

test('7. 官方月费用超限 → OFFICIAL_MONTHLY_COST', async (t) => {
  const { ledger } = await rig(t, { maxOfficialCostPerDayUSD: 10, maxOfficialCostPerMonthUSD: 0.01 })
  const denied = await ledger.reserve(
    input('cost-month', T0, worst({ networkAttempts: 1, officialRequests: 1, officialCostUSD: 0.02 }), 2),
  )
  assert.equal(denyReason(denied), 'OFFICIAL_MONTHLY_COST')
})

test('8. Go 审计额度 1% 上限 → GO_ALLOWANCE_CAP', async (t) => {
  const { ledger } = await rig(t)
  const first = await ledger.reserve(input('go-1', T0, worst({ goAllowancePercent: 0.6 })))
  assert.equal(first.ok, true)
  const denied = await ledger.reserve(input('go-2', T0, worst({ goAllowancePercent: 0.6 })))
  assert.equal(denyReason(denied), 'GO_ALLOWANCE_CAP')
  assert.equal(ledger.dayUsage(T0, TZ).goAllowancePercent, 0.6)
})

test('9. 预留后 Go 剩余额度 <20% → GO_MIN_REMAINING', async (t) => {
  const { ledger } = await rig(t, { maxGoAuditAllowancePercent: 100, minRemainingGoAllowancePercent: 20 })
  const first = await ledger.reserve(input('remain-1', T0, worst({ goAllowancePercent: 75 })))
  assert.equal(first.ok, true)
  const denied = await ledger.reserve(input('remain-2', T0, worst({ goAllowancePercent: 10 })))
  assert.equal(denyReason(denied), 'GO_MIN_REMAINING')
})

test('10. goAllowancePercent 缺失/NaN → GO_ALLOWANCE_CAP（不假装能查 Go 额度）', async (t) => {
  const { ledger } = await rig(t)
  const nan = await ledger.reserve(input('go-nan', T0, worst({ goAllowancePercent: Number.NaN })))
  assert.equal(denyReason(nan), 'GO_ALLOWANCE_CAP')
  const missing = await ledger.reserve(
    input('go-missing', T0, { networkAttempts: 1, officialRequests: 0, goRequests: 1, officialCostUSD: 0 } as WorstCase),
  )
  assert.equal(denyReason(missing), 'GO_ALLOWANCE_CAP')
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 0)
})

test('11. settle 幂等：同 (roundId, attemptId) 两次 → 第二次 duplicate:true', async (t) => {
  const { ledger } = await rig(t)
  const reservation = unwrap(await ledger.reserve(input('idem', T0, worst({ networkAttempts: 1 }))))
  const attempt = attemptAt(reservation, 0)
  const first = await ledger.settle({
    roundId: 'idem',
    attemptId: attempt.attemptId,
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'sent', officialCostUSD: 0 },
  })
  assert.equal(first.ok, true)
  assert.equal(first.ok === true && first.duplicate, false)
  const second = await ledger.settle({
    roundId: 'idem',
    attemptId: attempt.attemptId,
    now: T0 + 2000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'sent', officialCostUSD: 0 },
  })
  assert.equal(second.ok, true)
  assert.equal(second.ok === true && second.duplicate, true)
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 1, '重复结算不得重复计数')
})

test("12. status:'not-sent' 释放该 attempt 的占用", async (t) => {
  const { ledger } = await rig(t)
  const reservation = unwrap(await ledger.reserve(input('unsent', T0, worst({ networkAttempts: 2 }))))
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 2)
  const released = await ledger.settle({
    roundId: 'unsent',
    attemptId: attemptAt(reservation, 0).attemptId,
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'not-sent' },
  })
  assert.equal(released.ok, true)
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 1, '未发送的那次不该继续占用')
  await ledger.settle({
    roundId: 'unsent',
    attemptId: attemptAt(reservation, 1).attemptId,
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'sent', officialCostUSD: 0 },
  })
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 1)
  assert.equal(ledger.unsettledReservations(T0 + 2000).length, 0)
})

test("13. status:'unknown' 保留保守占用，unsettledReservations 仍报告它", async (t) => {
  const { ledger } = await rig(t, { maxOfficialCostPerDayUSD: 1 })
  const reservation = unwrap(
    await ledger.reserve(
      input('unknown', T0, worst({ networkAttempts: 1, officialRequests: 1, officialCostUSD: 0.01 })),
    ),
  )
  await ledger.settle({
    roundId: 'unknown',
    attemptId: attemptAt(reservation, 0).attemptId,
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'unknown' },
  })
  const unsettled = ledger.unsettledReservations(T0 + 2000)
  assert.equal(unsettled.length, 1)
  assert.equal(unsettled[0]?.roundId, 'unknown')
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 1, 'unknown 仍占用网络尝试')
  assert.equal(ledger.dayUsage(T0, TZ).officialCostUSD, 0.01, 'unknown 仍占用保守成本')
})

test('14. 跨日结算 → windowShifted:true，且按预留时的窗口归属', async (t) => {
  const { ledger } = await rig(t)
  const reservation = unwrap(await ledger.reserve(input('shift', T0, worst({ networkAttempts: 1 }))))
  const settled = await ledger.settle({
    roundId: 'shift',
    attemptId: attemptAt(reservation, 0).attemptId,
    now: T0 + DAY + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'sent', officialCostUSD: 0 },
  })
  assert.equal(settled.ok, true)
  assert.equal(settled.ok === true && settled.windowShifted, true)
  assert.equal(ledger.dayUsage(T0, TZ).routineRequests, 1, '保守地留在预留日')
  assert.equal(ledger.dayUsage(T0 + DAY, TZ).routineRequests, 0)
})

test('15. 崩溃重放：只有 reserve 没有 settle → 新实例 unsettledReservations 报告', async (t) => {
  const { ledger, file } = await rig(t)
  unwrap(await ledger.reserve(input('crash', T0, worst({ networkAttempts: 2 }))))
  await ledger.flush()
  const reloaded = new BudgetLedger(new JsonlFile(file))
  const loaded = await reloaded.load()
  assert.equal(loaded.corruptAt, undefined)
  assert.equal(loaded.reservations, 1)
  const unsettled = reloaded.unsettledReservations(T0 + 60 * 60 * 1000)
  assert.equal(unsettled.length, 1)
  assert.equal(unsettled[0]?.roundId, 'crash')
  assert.equal(unsettled[0]?.attempts.length, 2)
  assert.equal(reloaded.dayUsage(T0, TZ).routineRequests, 2, '重放后保守占用不丢')
})

test('16. releaseRound 只释放未发送的 attempt，已 sent 的不释放', async (t) => {
  const { ledger } = await rig(t, { maxOfficialCostPerDayUSD: 1 })
  const reservation = unwrap(
    await ledger.reserve(
      input(
        'release',
        T0,
        worst({ networkAttempts: 3, officialRequests: 1, goRequests: 3, officialCostUSD: 0.01 }),
      ),
    ),
  )
  // attempt#1：已发出且计费；attempt#2：发出但结果未知；attempt#3：没发出。
  await ledger.settle({
    roundId: 'release',
    attemptId: attemptAt(reservation, 0).attemptId,
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'sent', officialCostUSD: 0.004 },
  })
  await ledger.settle({
    roundId: 'release',
    attemptId: attemptAt(reservation, 1).attemptId,
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'unknown' },
  })
  const release = await ledger.releaseRound({ roundId: 'release', now: T0 + 2000, reason: 'test-release' })
  assert.equal(release.released, true)
  assert.equal(release.heldAttempts, 1, '只留下 unknown 的保守占用')
  const day = ledger.dayUsage(T0, TZ)
  assert.equal(day.routineRequests, 2, '已 sent + unknown 仍然占用，被释放的那次不占')
  assert.ok(day.officialCostUSD > 0.004, '已 sent 的计费不能被 releaseRound 抹掉')
  assert.ok(day.officialCostUSD < 0.01, '被释放的分摊金额必须让出来')
  // 已 sent 的 attempt 再结算仍然是幂等，不会被 release 改回未发送。
  const again = await ledger.settle({
    roundId: 'release',
    attemptId: attemptAt(reservation, 0).attemptId,
    now: T0 + 3000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'not-sent' },
  })
  assert.equal(again.ok === true && again.duplicate, true)
  assert.equal(again.ok === true && again.attemptStatus, 'sent', '已发送的 attempt 不能被改成 not-sent')
  assert.ok(ledger.dayUsage(T0, TZ).officialCostUSD > 0.004, '幂等重放也不得抹掉已发送的计费')
})

test('17. 中间损坏 → load() 报 corruptAt，reserve 返回 LEDGER_CORRUPT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-ledger-'))
  t.after(async () => {
    await removeDir(dir)
  })
  const file = join(dir, 'audit.jsonl')
  const record = {
    kind: 'budget-reserve',
    v: 1,
    t: T0,
    roundId: 'ok',
    level: 1,
    dayKey: '2026-03-10',
    monthKey: '2026-03',
    worstCase: worst(),
    attempts: [],
  }
  await writeFile(file, `${JSON.stringify(record)}\nBROKEN-LINE\n${JSON.stringify(record)}\n`, 'utf8')
  const ledger = new BudgetLedger(new JsonlFile(file))
  const loaded = await ledger.load()
  assert.equal(loaded.corruptAt, 2)
  assert.equal(ledger.corrupt, true)
  const denied = await ledger.reserve(input('after-corrupt', T0, worst()))
  assert.equal(denyReason(denied), 'LEDGER_CORRUPT')
  const settled = await ledger.settle({
    roundId: 'ok',
    attemptId: 'ok#1',
    now: T0 + 1000,
    timeZoneOffsetMinutes: TZ,
    actual: { status: 'sent' },
  })
  assert.equal(settled.ok, false)
  assert.equal(settled.ok === false && settled.reason, 'LEDGER_CORRUPT')
})

test('18. 并发：20 个 reserve 同时抢 12 次日额度 → 恰好 12 个成功、8 个拒绝（不超支）', async (t) => {
  const { ledger } = await rig(t)
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      ledger.reserve(input(`concurrent-${index}`, T0, worst({ goAllowancePercent: 0.01 }))),
    ),
  )
  const accepted = results.filter((result) => result.ok).length
  const rejected = results.filter((result) => !result.ok)
  assert.equal(accepted, 12, '并发下也绝不能超过日上限')
  assert.equal(rejected.length, 8)
  for (const result of rejected) {
    assert.equal(result.ok, false)
    if (result.ok) assert.fail('不可能到达')
    assert.equal(result.reason, 'ROUTINE_DAILY_CAP')
  }
  const day = ledger.dayUsage(T0, TZ)
  assert.equal(day.routineRequests, 12)
  // 落盘记录数也要对：12 条预留，没有多余。
  const raw = await ledger.file.readAll()
  const reserveRecords = raw.records.filter(
    (record) => typeof record === 'object' && record !== null && (record as { kind?: string }).kind === 'budget-reserve',
  )
  assert.equal(reserveRecords.length, 12)
})

test('19. 多实例（各自独立内存快照）：判定必须基于锁内重读的文件，不信任自己的缓存', async (t) => {
  const { ledger: primary, file } = await rig(t)
  // 第二个实例用**另一个** JsonlFile（独立同进程串行链，等价于另一个进程的写入路径）。
  const secondary = new BudgetLedger(new JsonlFile(file))
  await secondary.load()
  for (let index = 0; index < 11; index += 1) {
    const result = await primary.reserve(input(`p-${index}`, T0, worst()))
    assert.equal(result.ok, true)
  }
  // secondary 的内存里一条预留都没有；它必须靠锁内重读看到 11 条。
  const allowed = await secondary.reserve(input('s-1', T0, worst()))
  assert.equal(allowed.ok, true, '第 12 次应当放行（读的是文件而不是过期缓存）')
  const denied = await secondary.reserve(input('s-2', T0, worst()))
  assert.equal(denyReason(denied), 'ROUTINE_DAILY_CAP')
  // primary 的缓存此时也过期了，但同样不该因此多放行一次。
  const deniedByPrimary = await primary.reserve(input('p-stale', T0, worst()))
  assert.equal(denyReason(deniedByPrimary), 'ROUTINE_DAILY_CAP')
  assert.equal(primary.dayUsage(T0, TZ).routineRequests, 12)
})

test('20. 两个实例并发抢额度（跨实例/跨进程路径）→ 总计仍然恰好 12 次，不超支', async (t) => {
  const { ledger: left, file } = await rig(t)
  const right = new BudgetLedger(new JsonlFile(file))
  await right.load()
  const tasks: Promise<ReserveResult>[] = []
  for (let index = 0; index < 10; index += 1) {
    tasks.push(left.reserve(input(`left-${index}`, T0, worst())))
    tasks.push(right.reserve(input(`right-${index}`, T0, worst())))
  }
  const results = await Promise.all(tasks)
  const accepted = results.filter((result) => result.ok)
  assert.equal(accepted.length, 12, '两个实例合计也绝不能超过日上限')
  const roundIds = accepted.map((result) => (result.ok ? result.reservation.roundId : ''))
  assert.equal(new Set(roundIds).size, 12, '不能把同一次预留重复计入')
  // dayUsage() 反映的是"本实例最后一次观察到的快照"，多写者场景下要重新 load() 才是权威值。
  const observer = new BudgetLedger(new JsonlFile(file))
  await observer.load()
  assert.equal(observer.dayUsage(T0, TZ).routineRequests, 12)
})
