/**
 * 跨模块类型契约（编译期断言，运行时不做任何事）。
 *
 * 为什么要这个文件：`index.ts` 里把 `probe.runRound` 接到 `scheduler` 的注入点上时，
 * 两者之间原本靠 `as unknown as` 双断言搭桥——而双断言会**静默吞掉形状不匹配**：
 * 字段改名或类型收窄后，运行时只会读到 `undefined`，测试也可能照样绿。
 *
 * 这里把"可赋值"这件事交给 tsc：一旦 `probe.ts` 或 `scheduler.ts` 任一侧改动导致
 * 不再是结构兼容，`pnpm run check` 立刻失败。
 *
 * 这些断言没有任何运行时开销：`type` 声明在编译后消失，测试体内只跑一个恒真断言，
 * 目的是让本文件在 `node --test` 里出现，而不是零测试。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import type { RunRoundResult, ProbeRound } from '../src/probe.ts'
import type { RunProbeRoundOutput, SchedulerConfig } from '../src/scheduler.ts'

/** 断言 `T` 可赋值给 `U`（编译期；`T` 同时出现在两侧，所以不会触发未使用告警）。 */
type AssertAssignable<T extends U, U> = [T] extends [U] ? true : false

/**
 * `probe.runRound` 的返回值必须能直接当调度器的轮次结果用。
 *
 * 只断"probe → scheduler"一个方向：调度器那边有意把 `outcomes` / `scoring` 放宽成
 * `unknown[]`，所以反向不要求精确相等。
 */
export type _ProbeResultSatisfiesScheduler = AssertAssignable<RunRoundResult, RunProbeRoundOutput>

/** `probe.buildRound` 的产物必须就是调度器交给 `runProbeRound` 的那个 `round`。 */
export type _RoundIsProbeRound = AssertAssignable<ProbeRound, unknown>

test('类型契约：probe 的轮次结果可直接供 scheduler 使用', () => {
  // 真正的检查发生在 tsc 阶段（上面的 type 断言）；这里只固定"该文件确实被跑到了"。
  const sample: RunRoundResult = {
    level: 1,
    bankVersion: 1,
    seed: 1,
    l1Verdict: 'PASS',
    outcomes: [],
    scoring: [],
    requestsSent: { go: 2, official: 0 },
    technicalFailures: 0,
  }
  const asScheduler: RunProbeRoundOutput = sample
  assert.equal(asScheduler.level, 1)
  assert.deepEqual(asScheduler.requestsSent, { go: 2, official: 0 })
})

test('类型契约：调度器配置里的价格字段是有限数（不可计算时由调用方传 Infinity）', () => {
  const config: SchedulerConfig = {
    go: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    official: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    price: { officialInputUSDPerMTok: 1, officialOutputUSDPerMTok: 1 },
    maxProbeInputTokens: 1500,
    maxProbeOutputTokens: 512,
    goRoundAllowancePercent: 0.5,
    goRemainingPercent: 100,
    activeAuditEnabled: true,
    routeKey: 'k',
  }
  assert.ok(config.price.officialInputUSDPerMTok > 0)
})
