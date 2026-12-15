/**
 * Step 2 验收测试（node:test + node:assert/strict）。
 *
 * 原则：
 * - 全部离线：不联网、不依赖 DSH 运行时、不写盘（除测试 22 的临时 store 目录）；
 * - 只喂合成事件（`SYNTHETIC` / `SECRET` 均为合成占位），不含任何真实 Prompt 或用户数据；
 * - 断言的是**记录形状与判定结果**，不是内部实现细节。
 *
 * 运行：`node --test tests/trajectory.test.ts`（Node 24 原生类型剥离直接跑 `.ts`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_SESSIONS } from '../src/observe.ts'
import { Pseudonymizer } from '../src/redact.ts'
import {
  MAX_ABANDONED_PER_TURN,
  MAX_TRAJECTORY_WINDOW,
  TRAJECTORY_RULES,
  Trajectory,
  emptyTrajectorySummary,
} from '../src/trajectory.ts'
import { apply } from '../src/index.ts'
import type { SessionEvent, ToolRecord, ToolRuleStatus, ToolSignal } from '../src/types.ts'

/** 合成会话 id（不是真实会话）。 */
const SESSION = 'synthetic-session'

/** 轨迹发出的全部记录（telemetry + audit）。 */
type Emitted = ToolRecord | ToolSignal | ToolRuleStatus

/* ------------------------------------------------------------------ *
 * 事件构造器（合成，全部字符串都是占位）
 * ------------------------------------------------------------------ */

/** 构造一条 `session/event` 信封。 */
function ev(seq: number, time: number, type: string, data: unknown): SessionEvent {
  return { type, seq, time, data: data as Record<string, unknown> }
}

/** `tool/call` 事件：`arguments` 是模型产出的**原始未解析 JSON 字符串**。 */
function callEv(
  seq: number,
  time: number,
  turn: number,
  step: number,
  callId: string,
  name: string,
  args: unknown,
): SessionEvent {
  return ev(seq, time, 'tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
}

/** `tool/result` 的选项。 */
interface ResultOptions {
  time?: number
  /** 失败：只带结构化的 `code`（`INVALID_ARGS` 等），message 恒为合成文本。 */
  errorClass?: string
  /** 仅 `isError:true` 但无 `code`（非 defineTool 工具）。 */
  isError?: boolean
}

/** `tool/result` 事件（成功 / 失败两种形状都覆盖）。 */
function resultEv(
  seq: number,
  time: number,
  turn: number,
  step: number,
  callId: string,
  opts: ResultOptions = {},
): SessionEvent {
  const failed = opts.errorClass !== undefined || opts.isError === true
  const message: Record<string, unknown> = {
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [],
  }
  if (failed) message.isError = true
  const data: Record<string, unknown> = { turn, step, message }
  if (opts.errorClass !== undefined) data.error = { name: 'ToolArgsError', code: opts.errorClass, reason: 'SYNTHETIC' }
  return ev(seq, time, 'tool/result', data)
}

/** 一套隔离的 Trajectory + 它发出的记录，带自动 seq / time。 */
class Rig {
  readonly records: Emitted[] = []
  readonly trajectory: Trajectory
  #seq = 0
  #time = 900

  constructor(session: string = SESSION) {
    this.session = session
    this.trajectory = new Trajectory({
      pseudonymizer: new Pseudonymizer(Buffer.alloc(32, 7)),
      emit: (record) => {
        this.records.push(record)
      },
    })
  }

  readonly session: string

  /** 自动时间递增 10ms（需要精确时间时显式传 `time`）。 */
  #tick(): number {
    this.#time += 10
    return this.#time
  }

  /** 登记一次 tool/call（不产记录）。 */
  call(turn: number, step: number, callId: string, name: string, args: unknown, time?: number): number {
    const at = time ?? this.#tick()
    this.#seq += 1
    this.trajectory.handle(this.session, callEv(this.#seq, at, turn, step, callId, name, args))
    return at
  }

  /** 投递一次 tool/result（产记录）。 */
  result(turn: number, step: number, callId: string, opts: ResultOptions = {}): number {
    const at = opts.time ?? this.#tick()
    this.#seq += 1
    this.trajectory.handle(this.session, resultEv(this.#seq, at, turn, step, callId, opts))
    return at
  }

  /** 投递 `turn/end`。 */
  turnEnd(turn: number, time?: number): void {
    const at = time ?? this.#tick()
    this.#seq += 1
    this.trajectory.handle(this.session, ev(this.#seq, at, 'turn/end', { turn, reason: { kind: 'stop' } }))
  }

  /** 一次完整的成功调用（call + result）。 */
  ok(turn: number, step: number, callId: string, name: string, args: unknown): void {
    const at = this.call(turn, step, callId, name, args)
    this.result(turn, step, callId, { time: at + 20 })
  }

  /** 一次完整的失败调用（call + result）。 */
  fail(turn: number, step: number, callId: string, name: string, args: unknown, errorClass = 'ENOENT'): void {
    const at = this.call(turn, step, callId, name, args)
    this.result(turn, step, callId, { time: at + 20, errorClass })
  }

  /** 轨迹记录（telemetry）。 */
  toolRecords(): ToolRecord[] {
    return this.records.filter((record): record is ToolRecord => record.kind === 'tool')
  }

  /** 循环信号（audit）。 */
  signals(rule?: string): ToolSignal[] {
    const all = this.records.filter((record): record is ToolSignal => record.kind === 'tool-signal')
    return rule === undefined ? all : all.filter((record) => record.rule === rule)
  }

  /** 规则可用性记录（audit）。 */
  ruleStatuses(rule?: string): ToolRuleStatus[] {
    const all = this.records.filter((record): record is ToolRuleStatus => record.kind === 'tool-rule-status')
    return rule === undefined ? all : all.filter((record) => record.rule === rule)
  }
}

/** 断言恰好一条并返回它。 */
function single<T>(items: readonly T[]): T {
  assert.equal(items.length, 1)
  return items[0] as T
}

/** 让事件循环跑几圈，等待 drain / store open。 */
async function settle(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

/* ------------------------------------------------------------------ *
 * 1-4：配对、失败、幂等、未配对
 * ------------------------------------------------------------------ */

test('1. 配对与耗时：call(t=1000) + result(t=1250) → ok / durationMs=250 / family+mutating 正确', () => {
  const rig = new Rig()
  rig.call(1, 1, 'call-1', 'read', { file_path: 'C:/synthetic/a.ts' }, 1000)
  rig.result(1, 1, 'call-1', { time: 1250 })
  const record = single(rig.toolRecords())
  assert.equal(record.kind, 'tool')
  assert.equal(record.v, 1)
  assert.equal(record.t, 1250)
  assert.equal(record.status, 'ok')
  assert.equal(record.durationMs, 250)
  assert.equal(record.family, 'read')
  assert.equal(record.mutating, false)
  assert.equal(record.tool, 'read')
  assert.equal(record.turn, 1)
  assert.equal(record.step, 1)
  assert.equal(record.targetKind, 'path')
  // args / target 都是 HMAC digest（12 hex），不是原文。
  assert.match(record.args, /^[0-9a-f]{12}$/u)
  assert.match(record.target ?? '', /^[0-9a-f]{12}$/u)
})

test('2. 失败记录：error.code=INVALID_ARGS → status=error + errorClass=INVALID_ARGS', () => {
  const rig = new Rig()
  rig.call(1, 2, 'call-2', 'write', { file_path: 'C:/synthetic/b.ts', content: 'SYNTHETIC' })
  rig.result(1, 2, 'call-2', { errorClass: 'INVALID_ARGS' })
  const record = single(rig.toolRecords())
  assert.equal(record.status, 'error')
  assert.equal(record.errorClass, 'INVALID_ARGS')
  assert.equal(record.family, 'write')
  assert.equal(record.mutating, true)
})

test('3. 重复 result 幂等：同 callId 投两次 → 只 1 条轨迹', () => {
  const rig = new Rig()
  rig.call(1, 1, 'call-3', 'glob', { pattern: '**/*.ts' })
  rig.result(1, 1, 'call-3')
  rig.result(1, 1, 'call-3')
  rig.result(1, 1, 'call-3', { errorClass: 'ENOENT' })
  assert.equal(rig.toolRecords().length, 1)
  assert.equal(rig.toolRecords()[0]?.status, 'ok')
})

test('4. 未配对调用：只有 tool/call，turn/end → 产出 CALL_ABANDONED（每次最多 32 条）', () => {
  const rig = new Rig()
  rig.call(1, 1, 'call-4', 'edit', { file_path: 'C:/synthetic/c.ts' })
  rig.turnEnd(1)
  const record = single(rig.toolRecords())
  assert.equal(record.status, 'error')
  assert.equal(record.errorClass, 'CALL_ABANDONED')
  assert.equal(record.family, 'write')
  assert.equal(record.mutating, true)
  assert.equal('durationMs' in record, false)
  assert.equal(rig.trajectory.stats.abandoned, 1)
  assert.equal(rig.trajectory.stats.toolCalls, 1)

  // 有界：一次 turn/end 最多补 32 条，其余只从 pending 移除、不产记录。
  const capped = new Rig()
  for (let index = 0; index < 40; index += 1) {
    capped.call(1, index + 1, `call-cap-${String(index)}`, 'read', {
      file_path: `C:/synthetic/cap${String(index)}.ts`,
    })
  }
  capped.turnEnd(1, 99_999)
  const abandoned = capped.toolRecords().filter((item) => item.errorClass === 'CALL_ABANDONED')
  assert.equal(abandoned.length, MAX_ABANDONED_PER_TURN)
  assert.equal(capped.trajectory.stats.abandoned, MAX_ABANDONED_PER_TURN)
  assert.equal(capped.trajectory.stats.toolCalls, MAX_ABANDONED_PER_TURN)
})

/* ------------------------------------------------------------------ *
 * 5-13：四条循环规则 + 可用性
 * ------------------------------------------------------------------ */

test('5. 规则 1：同 tool+args+errorClass 连续 3 次失败 → 一条 LOOP_REPEAT_FAILURE', () => {
  const rig = new Rig()
  for (let index = 0; index < 3; index += 1) {
    rig.fail(1, index + 1, `call-r1-${String(index)}`, 'read', { file_path: 'C:/synthetic/missing.ts' }, 'ENOENT')
  }
  const signal = single(rig.signals(TRAJECTORY_RULES.repeatFailure))
  assert.equal(signal.kind, 'tool-signal')
  assert.equal(signal.evidence.window, 3)
  assert.equal(signal.evidence.count, 3)
  assert.deepEqual(signal.evidence.tools, ['read'])
  assert.equal(signal.evidence.targets.length, 1)
  assert.deepEqual(signal.evidence.errorClasses, ['ENOENT'])
  assert.equal(signal.severity, 'signal')
  // 同一 turn 内去重：第 4 次相同失败不再重复发同一信号。
  rig.fail(1, 4, 'call-r1-3', 'read', { file_path: 'C:/synthetic/missing.ts' }, 'ENOENT')
  assert.equal(rig.signals(TRAJECTORY_RULES.repeatFailure).length, 1)
})

test('6. 规则 1 不误报：3 次失败中间夹一次 progress（成功 write）→ 不发信号', () => {
  const rig = new Rig()
  rig.fail(1, 1, 'call-r1a', 'read', { file_path: 'C:/synthetic/missing.ts' }, 'ENOENT')
  rig.fail(1, 2, 'call-r1b', 'read', { file_path: 'C:/synthetic/missing.ts' }, 'ENOENT')
  rig.ok(1, 3, 'call-progress', 'write', { file_path: 'C:/synthetic/other.ts', content: 'SYNTHETIC' })
  rig.fail(1, 4, 'call-r1c', 'read', { file_path: 'C:/synthetic/missing.ts' }, 'ENOENT')
  assert.equal(rig.signals(TRAJECTORY_RULES.repeatFailure).length, 0)
})

test('7. 规则 2 AB：A B A B A B（无进展）→ LOOP_PATTERN_AB', () => {
  const rig = new Rig()
  for (let round = 0; round < 3; round += 1) {
    rig.fail(1, round * 2 + 1, `call-abb-${String(round)}`, 'read', { file_path: 'C:/synthetic/x.ts' }, 'ENOENT')
    rig.fail(1, round * 2 + 2, `call-abb-${String(round)}-b`, 'edit', { file_path: 'C:/synthetic/y.ts' }, 'EACCES')
  }
  const signal = single(rig.signals(TRAJECTORY_RULES.patternAB))
  assert.equal(signal.evidence.window, 6)
  assert.equal(signal.evidence.count, 3)
  assert.deepEqual(signal.evidence.tools, ['read', 'edit'])
  assert.equal(rig.signals(TRAJECTORY_RULES.patternABC).length, 0)
})

test('8. 规则 2 ABC：A B C A B C A B C → LOOP_PATTERN_ABC', () => {
  const rig = new Rig()
  for (let round = 0; round < 3; round += 1) {
    rig.fail(1, round * 3 + 1, `call-abc-${String(round)}-a`, 'read', { file_path: 'C:/synthetic/a.ts' }, 'ENOENT')
    rig.fail(1, round * 3 + 2, `call-abc-${String(round)}-b`, 'edit', { file_path: 'C:/synthetic/b.ts' }, 'EACCES')
    rig.fail(1, round * 3 + 3, `call-abc-${String(round)}-c`, 'write', { file_path: 'C:/synthetic/c.ts' }, 'EPERM')
  }
  const signal = single(rig.signals(TRAJECTORY_RULES.patternABC))
  assert.equal(signal.evidence.window, 9)
  assert.equal(signal.evidence.count, 3)
  assert.deepEqual(signal.evidence.tools, ['read', 'edit', 'write'])
  assert.equal(rig.signals(TRAJECTORY_RULES.patternAB).length, 0)
})

test('9. 规则 3：最近 10 次尝试中 3 条 INVALID_ARGS → SCHEMA_FAILURE_STREAK', () => {
  const rig = new Rig()
  // 7 条成功只读（不是 progress，不截断窗口）→ 窗口满 10 条时含 3 条 INVALID_ARGS。
  for (let index = 0; index < 7; index += 1) {
    rig.ok(1, index + 1, `call-ok-${String(index)}`, 'read', { file_path: `C:/synthetic/f${String(index)}.ts` })
  }
  rig.fail(1, 8, 'call-bad-1', 'read', { file_path: 'C:/synthetic/bad1.ts' }, 'INVALID_ARGS')
  rig.fail(1, 9, 'call-bad-2', 'glob', { pattern: 'SYNTHETIC' }, 'INVALID_ARGS')
  rig.fail(1, 10, 'call-bad-3', 'grep', { pattern: 'SYNTHETIC' }, 'INVALID_ARGS')
  const signal = single(rig.signals(TRAJECTORY_RULES.schemaStreak))
  assert.equal(signal.evidence.window, 10)
  assert.equal(signal.evidence.count, 3)
  assert.deepEqual(signal.evidence.errorClasses, ['INVALID_ARGS'])
  assert.ok(signal.evidence.tools.length >= 1)
})

test('10. 规则 3 不可用：从未观测到 INVALID_ARGS → tool-rule-status 报 NO_VALIDATION_EVENT_SOURCE', () => {
  const rig = new Rig()
  rig.ok(1, 1, 'call-avail', 'read', { file_path: 'C:/synthetic/a.ts' })
  rig.turnEnd(1)
  const status = single(rig.ruleStatuses(TRAJECTORY_RULES.schemaStreak))
  assert.equal(status.available, false)
  assert.equal(status.reason, 'NO_VALIDATION_EVENT_SOURCE')
  assert.equal(status.session.length > 0, true)
})

test('11. 规则 4a：同一 path 连续 3 次 write 失败 → REPEAT_EDIT_FAILURE', () => {
  const rig = new Rig()
  for (let index = 0; index < 3; index += 1) {
    rig.fail(
      1,
      index + 1,
      `call-edit-${String(index)}`,
      'edit',
      { file_path: 'C:/synthetic/target.ts', old_string: `SYNTHETIC_${String(index)}` },
      'ENOENT',
    )
  }
  const signal = single(rig.signals(TRAJECTORY_RULES.repeatEditFailure))
  assert.equal(signal.evidence.window, 3)
  assert.equal(signal.evidence.count, 3)
  assert.equal(signal.evidence.targets.length, 1)
})

test('12. 规则 4a 不误报：3 次失败中间夹一次该 path 的成功 read → 不发信号', () => {
  const rig = new Rig()
  rig.fail(1, 1, 'call-r4a-1', 'edit', { file_path: 'C:/synthetic/target.ts', old_string: 'SYNTHETIC' }, 'ENOENT')
  rig.ok(1, 2, 'call-r4a-read', 'read', { file_path: 'C:/synthetic/target.ts' })
  rig.fail(1, 3, 'call-r4a-2', 'edit', { file_path: 'C:/synthetic/target.ts', old_string: 'SYNTHETIC' }, 'ENOENT')
  rig.fail(1, 4, 'call-r4a-3', 'edit', { file_path: 'C:/synthetic/target.ts', old_string: 'SYNTHETIC' }, 'ENOENT')
  assert.equal(rig.signals(TRAJECTORY_RULES.repeatEditFailure).length, 0)
  assert.equal(rig.signals().length, 0)
})

test('13. 规则 4b：同一 errorClass 连续 3 次（不同工具）→ SAME_ERROR_NO_ADJUST', () => {
  const rig = new Rig()
  rig.fail(1, 1, 'call-4b-1', 'read', { file_path: 'C:/synthetic/a.ts' }, 'ENOENT')
  rig.fail(1, 2, 'call-4b-2', 'glob', { pattern: 'a' }, 'ENOENT')
  rig.fail(1, 3, 'call-4b-3', 'grep', { pattern: 'a' }, 'ENOENT')
  const signal = single(rig.signals(TRAJECTORY_RULES.sameErrorNoAdjust))
  assert.deepEqual(signal.evidence.errorClasses, ['ENOENT'])
  assert.equal(signal.evidence.tools.length, 3)
  assert.equal(rig.signals(TRAJECTORY_RULES.repeatFailure).length, 0)
})

/* ------------------------------------------------------------------ *
 * 14-17：排除项与能力缺口
 * ------------------------------------------------------------------ */

test('14. 排除 READ_AFTER_WRITE：write 成功 → 同 path read 成功 → 记为排除，不进循环窗口', () => {
  const rig = new Rig()
  rig.ok(1, 1, 'call-w', 'write', { file_path: 'C:/synthetic/target.ts', content: 'SYNTHETIC' })
  rig.ok(1, 2, 'call-r', 'read', { file_path: 'C:/synthetic/target.ts' })
  const summary = rig.trajectory.summary()
  assert.equal(summary.excluded.readAfterWrite, 1)
  // 两条记录都照常产（排除只影响循环窗口与计数，不影响轨迹事实）。
  assert.equal(rig.toolRecords().length, 2)
})

test('15. 排除 POLLING：同 target 连续 3 次成功 read → EXCLUDED_POLLING ≥1', () => {
  const rig = new Rig()
  for (let index = 0; index < 3; index += 1) {
    rig.ok(1, index + 1, `call-poll-${String(index)}`, 'read', { file_path: 'C:/synthetic/poll.ts' })
  }
  const summary = rig.trajectory.summary()
  assert.ok(summary.excluded.polling >= 1)
  assert.equal(rig.toolRecords().length, 3)
  assert.equal(rig.signals().length, 0)
})

test('16. 排除 TEST_ITERATION：连续 5 次 pwsh 跑 pnpm test 不触发任何循环信号（最多豁免 5 条）', () => {
  const rig = new Rig()
  for (let index = 0; index < 5; index += 1) {
    rig.ok(1, index + 1, `call-test-${String(index)}`, 'pwsh', { command: 'pnpm test' })
  }
  assert.equal(rig.signals().length, 0)
  assert.ok(rig.trajectory.summary().excluded.testIteration >= 4)
  assert.equal(rig.toolRecords().length, 5)
  assert.equal(rig.toolRecords()[0]?.family, 'exec')
  // pnpm 能改状态：不在只读白名单里，因此 mutating 必须是 true（fail-closed）。
  assert.equal(rig.toolRecords()[0]?.mutating, true)
})

test('17. 可用性缺口：任何会话都报 NO_USER_INTENT_SIGNAL 与 NO_PARENT_AGENT_SIGNAL 两条 unavailable', () => {
  const rig = new Rig()
  rig.ok(1, 1, 'call-gap', 'read', { file_path: 'C:/synthetic/a.ts' })
  const rules = rig.trajectory.rules()
  const userIntent = rules.find((item) => item.rule === TRAJECTORY_RULES.userIntent)
  const parentAgent = rules.find((item) => item.rule === TRAJECTORY_RULES.parentAgent)
  assert.ok(userIntent !== undefined)
  assert.equal(userIntent.available, false)
  assert.equal(userIntent.reason, 'NO_USER_INTENT_SIGNAL')
  assert.ok(parentAgent !== undefined)
  assert.equal(parentAgent.available, false)
  assert.equal(parentAgent.reason, 'NO_PARENT_AGENT_SIGNAL')
  // summary 里以 'unavailable:<REASON>' 形式存在；空摘要同样保留两条缺口。
  const summary = rig.trajectory.summary()
  assert.equal(summary.rules[TRAJECTORY_RULES.userIntent], 'unavailable:NO_USER_INTENT_SIGNAL')
  assert.equal(summary.rules[TRAJECTORY_RULES.parentAgent], 'unavailable:NO_PARENT_AGENT_SIGNAL')
  const empty = emptyTrajectorySummary()
  assert.equal(empty.rules[TRAJECTORY_RULES.userIntent], 'unavailable:NO_USER_INTENT_SIGNAL')
  assert.equal(empty.rules[TRAJECTORY_RULES.parentAgent], 'unavailable:NO_PARENT_AGENT_SIGNAL')
  assert.equal(empty.toolCalls, 0)
})

/* ------------------------------------------------------------------ *
 * 18-21：隔离、脱敏、有界、target 归一化
 * ------------------------------------------------------------------ */

test('18. 会话隔离：两个 session 各失败 3 次相同组合 → 各自独立计数，不跨会话合并', () => {
  const records: Emitted[] = []
  const trajectory = new Trajectory({
    pseudonymizer: new Pseudonymizer(Buffer.alloc(32, 7)),
    emit: (record) => {
      records.push(record)
    },
  })
  const feed = (session: string, base: number): void => {
    for (let index = 0; index < 3; index += 1) {
      const seq = base + index * 2
      trajectory.handle(
        session,
        callEv(seq, 1000 + seq, 1, index + 1, `call-${session}-${String(index)}`, 'read', {
          file_path: 'C:/synthetic/shared.ts',
        }),
      )
      trajectory.handle(
        session,
        resultEv(seq + 1, 1000 + seq + 5, 1, index + 1, `call-${session}-${String(index)}`, { errorClass: 'ENOENT' }),
      )
    }
  }
  feed('synthetic-session-a', 1)
  feed('synthetic-session-b', 100)
  const signals = records.filter((record): record is ToolSignal => record.kind === 'tool-signal')
  const repeats = signals.filter((record) => record.rule === TRAJECTORY_RULES.repeatFailure)
  assert.equal(repeats.length, 2)
  assert.notEqual(repeats[0]?.session, repeats[1]?.session)
  assert.equal(trajectory.stats.sessions, 2)
})

test('19. 脱敏：write 的 SECRET 路径/内容与 pwsh 的 SECRET_TOKEN 都不出现在任何记录里', () => {
  const rig = new Rig()
  rig.ok(1, 1, 'call-secret-w', 'write', {
    file_path: 'C:\\SECRET\\creds.txt',
    content: 'SECRET_CONTENT',
  })
  rig.ok(1, 2, 'call-secret-x', 'pwsh', { command: 'curl SECRET_TOKEN' })
  const json = JSON.stringify(rig.records)
  assert.equal(json.includes('SECRET'), false)
  assert.equal(json.includes('creds.txt'), false)
  assert.equal(json.includes('C:\\'), false)
  // 记录本身仍然存在（只是全部摘要化）。
  assert.equal(rig.toolRecords().length, 2)
  for (const record of rig.toolRecords()) {
    assert.match(record.args, /^[0-9a-f]{12}$/u)
    if (record.target !== undefined) assert.match(record.target, /^[0-9a-f]{12}$/u)
  }
})

test('20. 有界：600 条不同 session 的调用 → 会话数 ≤ 512、每会话窗口 ≤ 24、有淘汰统计', () => {
  const rig = new Rig()
  // 先让一个会话积累 40 条调用：窗口必须被截断到 24。
  for (let index = 0; index < 40; index += 1) {
    rig.ok(1, index + 1, `call-window-${String(index)}`, 'read', { file_path: `C:/synthetic/w${String(index)}.ts` })
  }
  assert.equal(rig.trajectory.stats.maxWindowSize, MAX_TRAJECTORY_WINDOW)
  // 再喂 600 个不同 session（会话上限 512，最久未活动淘汰）。
  const total = 600
  const records: Emitted[] = []
  const trajectory = new Trajectory({
    pseudonymizer: new Pseudonymizer(Buffer.alloc(32, 7)),
    emit: (record) => {
      records.push(record)
    },
  })
  for (let index = 0; index < total; index += 1) {
    const session = `synthetic-session-${String(index)}`
    const seq = index * 2 + 1
    trajectory.handle(session, callEv(seq, 1000 + seq, 1, 1, `call-${String(index)}`, 'read', { file_path: 'C:/x.ts' }))
    trajectory.handle(session, resultEv(seq + 1, 1000 + seq + 1, 1, 1, `call-${String(index)}`))
  }
  assert.equal(trajectory.stats.sessions, MAX_SESSIONS)
  assert.equal(trajectory.stats.sessionEvictions, total - MAX_SESSIONS)
  assert.ok(trajectory.stats.maxWindowSize <= MAX_TRAJECTORY_WINDOW)
  assert.equal(trajectory.stats.toolCalls, total)
})

test('21. target 归一化：C:\\a\\b\\c.ts / C:/a/b/c.TS / C:\\\\a\\\\b\\\\c.ts\\\\ 得到同一 digest', () => {
  const rig = new Rig()
  rig.ok(1, 1, 'call-path-1', 'write', { file_path: 'C:\\a\\b\\c.ts', content: 'SYNTHETIC' })
  rig.ok(1, 2, 'call-path-2', 'write', { file_path: 'C:/a/b/c.TS', content: 'SYNTHETIC' })
  rig.ok(1, 3, 'call-path-3', 'write', { file_path: 'C:\\\\a\\\\b\\\\c.ts\\\\', content: 'SYNTHETIC' })
  const [first, second, third] = rig.toolRecords()
  assert.ok(first !== undefined && second !== undefined && third !== undefined)
  assert.equal(first.target, second.target)
  assert.equal(second.target, third.target)
  assert.equal(first.targetKind, 'path')
})

/* ------------------------------------------------------------------ *
 * 22：index.ts 接线（假 ctx → apply → 事件 → statusValue().trajectory）
 * ------------------------------------------------------------------ */

test('22. status 集成：假 ctx 跑 apply，喂 2 条工具事件后 statusValue().trajectory 含 toolCalls/byFamily/rules', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-traj-'))
  let listener: ((session: unknown, event: unknown) => void) | undefined
  let tool: Record<string, any> | undefined
  const noop = (): void => {}
  const ctx = {
    on: (event: string, handler: (session: unknown, data: unknown) => void) => {
      if (event === 'session/event') listener = handler
      return noop
    },
    effect: (fn: () => (() => void) | void) => {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : noop
    },
    get: () => undefined,
    commands: { register: () => noop },
    tools: {
      register: (definition: Record<string, any>) => {
        tool = definition
        return noop
      },
    },
  }
  apply(ctx, { enabled: true, storeDir: dir })
  try {
    await settle(2)
    assert.ok(listener !== undefined, '必须监听 session/event')
    const session = { id: SESSION }
    listener(session, callEv(1, 1000, 1, 1, 'call-status-1', 'read', { file_path: 'C:/synthetic/a.ts' }))
    listener(session, resultEv(2, 1010, 1, 1, 'call-status-1'))
    listener(session, callEv(3, 1020, 1, 2, 'call-status-2', 'pwsh', { command: 'ls SYNTHETIC' }))
    listener(session, resultEv(4, 1200, 1, 2, 'call-status-2', { errorClass: 'ENOENT' }))
    assert.ok(tool !== undefined, '必须注册 mqg_status 工具')

    let value: Record<string, any> = {}
    for (let index = 0; index < 100; index += 1) {
      value = (await tool.execute({}, {})) as Record<string, any>
      if (value.trajectory?.toolCalls === 2) break
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    const trajectory = value.trajectory as Record<string, any>
    assert.equal(trajectory.toolCalls, 2)
    assert.equal(trajectory.toolErrors, 1)
    assert.equal(trajectory.byFamily.read.calls, 1)
    assert.equal(trajectory.byFamily.exec.calls, 1)
    assert.equal(trajectory.byFamily.exec.errors, 1)
    assert.equal(trajectory.rules[TRAJECTORY_RULES.repeatFailure], 'available')
    assert.equal(trajectory.rules[TRAJECTORY_RULES.userIntent], 'unavailable:NO_USER_INTENT_SIGNAL')
    assert.equal(trajectory.rules[TRAJECTORY_RULES.parentAgent], 'unavailable:NO_PARENT_AGENT_SIGNAL')
    // capabilities 段必须新增三条本机事实。
    assert.equal(value.capabilities.schemaValidation, 'invalid-args-code-only')
    assert.equal(value.capabilities.parentAgentLink, 'unavailable')
    assert.equal(value.capabilities.userIntentSignal, 'unavailable')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
})
test('23. 同一 seq 重复投递零记录：不会把已完成工具调用伪造成 CALL_ABANDONED', () => {
  const records: Emitted[] = []
  const trajectory = new Trajectory({
    pseudonymizer: new Pseudonymizer(Buffer.alloc(32, 9)),
    emit: (record) => { records.push(record) },
  })
  const session = 'synthetic-seq-replay'
  const call = callEv(10, 1_000, 1, 1, 'call-seq-1', 'read', { file_path: 'C:/x.ts' })
  const result = resultEv(11, 1_010, 1, 1, 'call-seq-1')
  trajectory.handle(session, call)
  trajectory.handle(session, result)
  trajectory.handle(session, call)
  trajectory.handle(session, ev(12, 1_020, 'turn/end', { turn: 1, reason: { kind: 'stop' } }))
  assert.equal(records.filter((record) => record.kind === 'tool').length, 1)
  assert.equal(records.some((record) => record.kind === 'tool' && record.errorClass === 'CALL_ABANDONED'), false)
  assert.equal(trajectory.stats.toolCalls, 1)
  assert.equal(trajectory.stats.abandoned, 0)
})
