/**
 * Step 7：渠道审计建议（纯函数）。
 *
 * 重点验证两件事：
 *   1. 只在 DEGRADED / RECOVERING 时产建议，SUSPECT/HEALTHY/UNKNOWN 不产；
 *   2. 交换内容**严格只有四类字段**，且绝不出现 baseURL / host / 路径 / 密钥形态。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CHANNEL_AUDIT_LINK,
  buildChannelAuditSuggestion,
  renderChannelAuditLines,
  shouldSuggest,
  type SuggestionInput,
} from '../src/channel-audit.ts'

const baseInput: SuggestionInput = {
  routeKey: '0123456789abcdef0123456789abcdef',
  provider: 'opencode-go',
  model: 'deepseek-v4-pro',
  reasoningEffort: 'high',
  state: 'DEGRADED',
  reasons: ['L2_CONFIRMED'],
  roundLabels: ['L2:n=6 b=6 c=0 p=0.0156'],
}

test('1. shouldSuggest：只有 DEGRADED / RECOVERING 为 true', () => {
  assert.equal(shouldSuggest('DEGRADED'), true)
  assert.equal(shouldSuggest('RECOVERING'), true)
  assert.equal(shouldSuggest('SUSPECT'), false)
  assert.equal(shouldSuggest('HEALTHY'), false)
  assert.equal(shouldSuggest('UNKNOWN'), false)
})

test('2. HEALTHY/SUSPECT 不产建议', () => {
  assert.equal(buildChannelAuditSuggestion({ ...baseInput, state: 'HEALTHY' }), undefined)
  assert.equal(buildChannelAuditSuggestion({ ...baseInput, state: 'SUSPECT' }), undefined)
})

test('3. DEGRADED 产建议，routeKey 截断到 12 位', () => {
  const suggestion = buildChannelAuditSuggestion(baseInput)
  assert.ok(suggestion !== undefined)
  assert.equal(suggestion.routeKey.length, 12)
  assert.equal(suggestion.state, 'DEGRADED')
})

test('4. 交换字段严格只有四类', () => {
  const suggestion = buildChannelAuditSuggestion(baseInput)
  assert.ok(suggestion !== undefined)
  assert.deepEqual(Object.keys(suggestion.exchange).sort(), ['anomalyClasses', 'endpoint', 'evidenceIds', 'model'])
})

test('5. endpoint 只给 provider 名，不含 URL/host/路径', () => {
  const suggestion = buildChannelAuditSuggestion({
    ...baseInput,
    provider: 'opencode-go',
  })
  assert.ok(suggestion !== undefined)
  assert.equal(suggestion.exchange.endpoint, 'opencode-go')
  const serialized = JSON.stringify(suggestion.exchange)
  for (const forbidden of ['http://', 'https://', '/v1', 'api.', 'inference', 'sk-', 'Bearer']) {
    assert.equal(serialized.includes(forbidden), false, `交换内容不得包含 ${forbidden}`)
  }
})

test('6. anomalyClasses 去重并排序', () => {
  const suggestion = buildChannelAuditSuggestion({
    ...baseInput,
    reasons: ['L1_FAIL', 'MODEL_SIGNAL', 'L1_FAIL'],
  })
  assert.ok(suggestion !== undefined)
  assert.deepEqual(suggestion.exchange.anomalyClasses, ['L1_FAIL', 'MODEL_SIGNAL'])
})

test('7. evidenceIds 含 route 前缀与轮次编号', () => {
  const suggestion = buildChannelAuditSuggestion({
    ...baseInput,
    roundLabels: ['L2:a', 'L3:b'],
  })
  assert.ok(suggestion !== undefined)
  assert.equal(suggestion.exchange.evidenceIds[0], 'route:0123456789ab')
  assert.deepEqual(suggestion.exchange.evidenceIds.slice(1), ['round:1', 'round:2'])
})

test('8. RECOVERING 的建议措辞不同于 DEGRADED', () => {
  const degraded = buildChannelAuditSuggestion(baseInput)
  const recovering = buildChannelAuditSuggestion({ ...baseInput, state: 'RECOVERING' })
  assert.ok(degraded !== undefined && recovering !== undefined)
  assert.notEqual(degraded.recommendedAction, recovering.recommendedAction)
  assert.match(recovering.recommendedAction, /恢复/)
})

test('9. 空轮次统计时不编造证据', () => {
  const suggestion = buildChannelAuditSuggestion({ ...baseInput, roundLabels: [] })
  assert.ok(suggestion !== undefined)
  assert.deepEqual(suggestion.localEvidence, ['（暂无完整轮次统计）'])
})

test('10. reasoningEffort 为空时按 default 呈现', () => {
  const suggestion = buildChannelAuditSuggestion({ ...baseInput, reasoningEffort: '' })
  assert.ok(suggestion !== undefined)
  assert.match(suggestion.recommendedAction, /default/)
})

test('11. 本机对接状态恒为 absent/PLUGIN_ABSENT', () => {
  assert.equal(CHANNEL_AUDIT_LINK.linked, false)
  assert.equal(CHANNEL_AUDIT_LINK.reason, 'PLUGIN_ABSENT')
})

test('12. 渲染文本明确标注未对接与本机原因', () => {
  const lines = renderChannelAuditLines([])
  const text = lines.join('\n')
  assert.match(text, /linked: false/)
  assert.match(text, /未安装 channel-audit/)
})

test('13. 渲染文本包含不合成可信度分数的约束说明', () => {
  const text = renderChannelAuditLines([]).join('\n')
  assert.match(text, /不合成可信度分数/)
  assert.match(text, /不自动启动渠道审计/)
})

test('14. 无建议时给出明确的 none', () => {
  const text = renderChannelAuditLines([]).join('\n')
  assert.match(text, /suggestions: none/)
})

test('15. 有建议时分成"交换内容 / 本地证据 / 建议动作"三段', () => {
  const suggestion = buildChannelAuditSuggestion(baseInput)
  assert.ok(suggestion !== undefined)
  const text = renderChannelAuditLines([suggestion]).join('\n')
  assert.match(text, /交换给对接方（仅四类字段）/)
  assert.match(text, /本地证据:/)
  assert.match(text, /建议动作:/)
})

test('16. 对接方可用时只报告 linked，不改变建议内容', () => {
  const suggestion = buildChannelAuditSuggestion(baseInput)
  assert.ok(suggestion !== undefined)
  const linked = renderChannelAuditLines([suggestion], {
    linked: true,
    provider: 'channel-audit',
    readonlyNote: '只读证据接口',
  }).join('\n')
  assert.match(linked, /linked: true/)
  assert.match(linked, /model=deepseek-v4-pro/)
})
