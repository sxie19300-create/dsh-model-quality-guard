/**
 * 插件级集成测试（Step 1–4 接线）。
 *
 * 不依赖 DSH 运行时：用一个**假 ctx** 记录注册项，然后像宿主那样依次派发
 * `session/event`、`tools/pre-execute`，并直接调用 guard。
 *
 * 这里验证的是"接线是否正确"，不是"DSH 是否真的会拦"——
 * 后者由 Step 4 的真机验收（独立脚本）负责。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, QualityGuard, resolveConfig } from '../src/index.ts'
import { messageEvent, headerEvent, usageStream } from './fixtures.ts'

/** 一个能记录注册项的假 ctx。 */
interface FakeCtx {
  ctx: Record<string, unknown>
  listeners: Map<string, ((...args: any[]) => unknown)[]>
  guards: ((execution: any) => unknown)[]
  commands: Record<string, any>[]
  tools: Record<string, any>[]
}

function fakeCtx(): FakeCtx {
  const listeners = new Map<string, ((...args: any[]) => unknown)[]>()
  const guards: ((execution: any) => unknown)[] = []
  const commands: Record<string, any>[] = []
  const tools: Record<string, any>[] = []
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
    commands: {
      register(definition: Record<string, any>) {
        commands.push(definition)
        return noop
      },
    },
    tools: {
      register(definition: Record<string, any>) {
        tools.push(definition)
        return noop
      },
      guard(guard: (execution: any) => unknown) {
        guards.push(guard)
        return noop
      },
    },
  }
  return { ctx, listeners, guards, commands, tools }
}

/**
 * 等 store 打开、状态机/账本重放完成，并让 drain 跑完。
 *
 * 必须同时等 `quality.available`：`storeReady` 在 `store.open()` 之后就为真，但
 * 状态机与预算的重放是之后才完成的（`open` 里的 await）。只等 storeReady 会在
 * 启动竞态里读到 `qualityReady: false`。
 */
async function settle(guard: { statusValue(): Record<string, unknown> }): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = guard.statusValue() as QueryableStatus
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

/** statusValue 的可查询子集（只声明测试要读的字段）。 */
interface QueryableStatus {
  storeReady?: boolean
  authorization?: string
  queue?: { pending?: number; inFlight?: number }
  quality?: { available?: boolean }
}

/** 建一个带临时 store 的插件实例。 */
async function boot(config: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-int-'))
  const fake = fakeCtx()
  let guard: any
  // apply() 不返回实例，这里通过 statusValue 观察；为了拿到实例，直接构造。
  const mod = await import('../src/index.ts')
  const resolved = mod.resolveConfig({ enabled: true, storeDir: dir, ...config })
  const instance = new (mod.QualityGuard as any)(resolved)
  instance.attach(fake.ctx)
  guard = instance
  await settle(guard)
  return { dir, fake, guard, cleanup: async () => rm(dir, { recursive: true, force: true, maxRetries: 5 }) }
}

/** 派发一条 session 事件给所有监听器。 */
function emitSession(fake: FakeCtx, sessionId: string, event: unknown): void {
  for (const listener of fake.listeners.get('session/event') ?? []) {
    listener({ id: sessionId }, event)
  }
}

/** 走一遍 `tools/pre-execute` 瀑布（模拟宿主：我们的监听器 + 一个终态 allow）。 */
async function preExecute(fake: FakeCtx, exec: Record<string, unknown>): Promise<unknown> {
  const listeners = fake.listeners.get('tools/pre-execute') ?? []
  const run = async (index: number): Promise<unknown> => {
    const listener = listeners[index]
    if (listener === undefined) return { kind: 'allow' }
    return await listener(exec, () => run(index + 1))
  }
  return await run(0)
}

test('集成：attach 注册了命令、只读工具、pre-execute 监听器与同步 guard', async () => {
  const booted = await boot()
  try {
    assert.equal(booted.fake.commands.length, 1)
    assert.equal(booted.fake.commands[0]?.name, 'mqg')
    assert.equal(booted.fake.tools.length, 1)
    assert.equal(booted.fake.tools[0]?.name, 'mqg_status')
    assert.equal((booted.fake.listeners.get('tools/pre-execute') ?? []).length, 1)
    assert.equal(booted.fake.guards.length, 1, '必须注册同步最终否决 guard')
  } finally {
    await booted.cleanup()
  }
})

test('集成：未降级时高危调用被放行（门禁 inactive，交 DSH 原策略）', async () => {
  const booted = await boot()
  try {
    const decision = await preExecute(booted.fake, { name: 'pwsh', arguments: { command: 'git push origin main' } })
    assert.deepEqual(decision, { kind: 'allow' })
    // guard 也必须弃权。
    assert.equal(booted.fake.guards[0]?.({ name: 'pwsh', arguments: { command: 'git push origin main' } }), undefined)
  } finally {
    await booted.cleanup()
  }
})

test('集成：debugForceDegradedProviders 让门禁激活，高危调用被 pre-execute 拒绝', async () => {
  const booted = await boot({ debugForceDegradedProviders: ['opencode-go'] })
  try {
    // 先让观察器观测到该 provider 的一条路由（真机里第一次模型请求就会产生）。
    emitSession(booted.fake, 'session-a', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
    emitSession(
      booted.fake,
      'session-a',
      messageEvent(1, 1, { seq: 2, time: 1_200, stream: usageStream({ inputTokens: 100, outputTokens: 20 }) }),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 50))

    const exec = {
      name: 'pwsh',
      arguments: { command: 'git push origin main' },
      agent: { session: { id: 'session-a', requestHeader: () => ({ config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } }) } },
    }
    const decision = (await preExecute(booted.fake, exec)) as { kind: string; reason?: string; info?: { code?: string } }
    assert.equal(decision.kind, 'deny', '降级路由上的高危外传必须被拒绝')
    assert.match(String(decision.reason), /MQG/)
    assert.equal(decision.info?.code, 'MQG_DEGRADED_HIGH_RISK')

    // 同一路由上的低危调用必须放行。
    const safe = await preExecute(booted.fake, { ...exec, name: 'read', arguments: { file_path: '/tmp/x' } })
    assert.deepEqual(safe, { kind: 'allow' })

    // guard 在同样条件下也要拒绝（不可被其他监听器撤销）。
    const guardDenial = booted.fake.guards[0]?.(exec) as { reason?: string } | undefined
    assert.ok(guardDenial !== undefined, 'guard 必须独立给出拒绝')
  } finally {
    await booted.cleanup()
  }
})

test('集成：拒绝后 status 里能看到待授权项与拒绝 ID', async () => {
  const booted = await boot({ debugForceDegradedProviders: ['opencode-go'] })
  try {
    emitSession(booted.fake, 'session-b', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
    emitSession(
      booted.fake,
      'session-b',
      messageEvent(1, 1, { seq: 2, time: 1_200, stream: usageStream({ inputTokens: 100, outputTokens: 20 }) }),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    const exec = {
      name: 'pwsh',
      arguments: { command: 'npm publish' },
      agent: { session: { id: 'session-b', requestHeader: () => ({ config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } }) } },
    }
    await preExecute(booted.fake, exec)
    const status = booted.guard.statusText() as string
    assert.match(status, /gate:/)
    assert.match(status, /MQG-[A-Z0-9]{4}/, 'status 必须显示用户可读的拒绝 ID')
    assert.match(status, /operator: unverified/)
  } finally {
    await booted.cleanup()
  }
})

test('集成：默认配置下 /mqg unlock 被 OPERATOR_UNVERIFIED 拒绝（本机身份不可验证）', async () => {
  const booted = await boot()
  try {
    const result = booted.guard.handleCommand({ rawInput: 'unlock MQG-ABCD' })
    assert.equal(result.kind, 'error')
    assert.match(String(result.text), /无法证明|unverifiable|operator/i)
    // 没有待授权项时，不带参数的 unlock 应给出用法。
    const usage = booted.guard.handleCommand({ rawInput: 'unlock' })
    assert.equal(usage.kind, 'error')
    assert.match(String(usage.text), /没有待授权项|用法/)
  } finally {
    await booted.cleanup()
  }
})

test('集成：显式开启 unlockOperatorVerified 后，unlock 对不存在的 ID 报 UNKNOWN_ID 而非身份拒绝', async () => {
  const booted = await boot({ unlockOperatorVerified: true })
  try {
    const result = booted.guard.handleCommand({ rawInput: 'unlock MQG-ZZZZ' })
    assert.equal(result.kind, 'error')
    assert.match(String(result.text), /没有这个拒绝 ID|过期/)
  } finally {
    await booted.cleanup()
  }
})

test('集成：status 暴露模型信号可用性，本机 reasoning 规则必须报 unavailable', async () => {
  const booted = await boot()
  try {
    // 还没有任何样本时，只能报 awaiting-samples，不能声称可用或不可用。
    const fresh = booted.guard.statusText() as string
    assert.match(fresh, /usage: awaiting-samples/)

    // 喂一条真实形态的 attempt（无 reasoningTokens —— 本机适配器就是从不给）。
    emitSession(booted.fake, 'session-c', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
    emitSession(
      booted.fake,
      'session-c',
      messageEvent(1, 1, { seq: 2, time: 1_200, stream: usageStream({ inputTokens: 100, outputTokens: 40 }) }),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 50))

    const value = booted.guard.statusValue() as { modelSignal?: Record<string, unknown> }
    assert.equal(value.modelSignal?.reasoningSignalAvailable, false)
    assert.equal(value.modelSignal?.reasoningSignalReason, 'NO_REASONING_FIELD')
    assert.equal(value.modelSignal?.truncationSignalAvailable, true)
    const status = booted.guard.statusText() as string
    // V0.3：Usage 轨道单列；本机没有 reasoning 字段 → 明确报 NO_MEASUREMENT。
    assert.match(status, /usage: unavailable（NO_MEASUREMENT）/)
    assert.match(status, /proxy: unavailable（NO_MEASUREMENT）/)
  } finally {
    await booted.cleanup()
  }
})

test('集成：status 头部与队列字段反映真实状态（不再写死 Step 3 / 缺 inFlight）', async () => {
  const booted = await boot()
  try {
    const text = booted.guard.statusText() as string
    // 头部必须反映当前实现进度，而不是某个中间步骤。
    assert.match(text, /Step 1–7/)
    assert.match(text, /qualityReady: true/)
    assert.match(text, /inFlight=0/)
    // 授权行必须随配置变化，不能写死。
    assert.match(text, /authorization: none/)
    assert.match(text, /unlock: 默认停用/)
    const value = booted.guard.statusValue() as QueryableStatus
    assert.equal(value.queue?.inFlight, 0)
    assert.equal(value.quality?.available, true)
  } finally {
    await booted.cleanup()
  }
})

test('集成：开启 unlockOperatorVerified 后 status 的授权行随之改变', async () => {
  const booted = await boot({ unlockOperatorVerified: true })
  try {
    const text = booted.guard.statusText() as string
    assert.match(text, /authorization: command-asserted/)
    assert.match(text, /unlock: 已开启命令式授权/)
    const value = booted.guard.statusValue() as QueryableStatus
    assert.equal(value.authorization, 'command-asserted')
  } finally {
    await booted.cleanup()
  }
})

test('集成：apply() 在没有任何配置时也能安全装载', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-int-bare-'))
  const fake = fakeCtx()
  try {
    apply(fake.ctx as never)
    assert.equal(fake.commands.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('集成：enabled:false 不注册采集/门禁监听，但 status 命令仍可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-int-disabled-'))
  const fake = fakeCtx()
  const guard = new QualityGuard(resolveConfig({ enabled: false, storeDir: dir }))
  try {
    guard.attach(fake.ctx as never)
    assert.equal((fake.listeners.get('session/event') ?? []).length, 0)
    assert.equal((fake.listeners.get('tools/pre-execute') ?? []).length, 0)
    assert.equal(fake.guards.length, 0)
    assert.equal(fake.commands.length, 1)
  } finally {
    guard.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('集成：门禁内部异常 fail-closed 且下游 next() 的异常不会被重试', async () => {
  const booted = await boot({ debugForceDegradedProviders: ['opencode-go'] })
  try {
    emitSession(booted.fake, 'session-gate-errors', headerEvent(1, 1_000, 'opencode-go', 'deepseek-v4.1-flash', { reasoningEffort: 'high' }))
    emitSession(
      booted.fake,
      'session-gate-errors',
      messageEvent(1, 1, { seq: 2, time: 1_200, stream: usageStream({ inputTokens: 100, outputTokens: 20 }) }),
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    const listener = (booted.fake.listeners.get('tools/pre-execute') ?? [])[0] as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>
    assert.ok(listener !== undefined)

    // 1) MQG 自身分类抛错：必须抛给宿主（fail-closed），不能调用 next 放行。
    const exploding = { get name(): string { throw new Error('MQG_INTERNAL_BOOM') }, arguments: {}, agent: {} }
    let nextAfterError = 0
    await assert.rejects(
      () => listener(exploding, async () => { nextAfterError += 1; return { kind: 'allow' } }),
      /MQG_INTERNAL_BOOM/u,
    )
    assert.equal(nextAfterError, 0)

    // 2) 下游 next() 抛错：原样传播，且只能被调用一次。
    let nextCalls = 0
    const safeExec = { name: 'read', arguments: { file_path: '/tmp/x' }, agent: { session: { id: 'session-gate-errors' } } }
    await assert.rejects(
      () => listener(safeExec, async () => { nextCalls += 1; throw new Error('DOWNSTREAM_BOOM') }),
      /DOWNSTREAM_BOOM/u,
    )
    assert.equal(nextCalls, 1)
  } finally {
    await booted.cleanup()
  }
})

test('集成：attach 后立即 emit 再 dispose 仍落盘；dispose 后事件不再入队', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-int-dispose-'))
  const fake = fakeCtx()
  const guard = new QualityGuard(resolveConfig({ enabled: true, storeDir: dir }))
  try {
    guard.attach(fake.ctx as never)
    emitSession(fake, 'session-race', headerEvent(1, 1_000, 'synthetic', 'model', { reasoningEffort: 'high' }))
    emitSession(fake, 'session-race', messageEvent(1, 1, { seq: 2, time: 1_200, usage: { inputTokens: 10, outputTokens: 2 } }))
    guard.dispose()
    const telemetryPath = join(dir, 'telemetry.jsonl')
    let lines = 0
    for (let attempt = 0; attempt < 300; attempt += 1) {
      try {
        const text = await readFile(telemetryPath, 'utf8')
        lines = text.split('\n').filter((line) => line.trim().length > 0).length
        if (lines > 0) break
      } catch { /* store 可能尚未创建 */ }
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(lines >= 1, 'dispose 与 open 竞争时启动缓冲仍应落盘')
    const pushedBefore = (guard.statusValue() as { queue?: { pushed?: number } }).queue?.pushed ?? 0
    emitSession(fake, 'session-race', messageEvent(2, 1, { seq: 99, time: 2_000, usage: { inputTokens: 1, outputTokens: 1 } }))
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const pushedAfter = (guard.statusValue() as { queue?: { pushed?: number } }).queue?.pushed ?? 0
    assert.equal(pushedAfter, pushedBefore, 'dispose 后事件不得继续入队')
  } finally {
    guard.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})
