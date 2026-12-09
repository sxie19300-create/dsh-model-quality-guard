/**
 * MQG V1 · Step 7：DEGRADED 后的渠道审计建议。
 *
 * 规格要求（§五 Step 7）：
 *   - 仅在有稳定公开只读接口且通过核验时关联现成的 channel-audit 证据；
 *   - 仅交换「模型 / 脱敏端点标识 / 异常类 / 证据 ID」；
 *   - **不**自动启动渠道审计、**不**直接调用其模型工具、**不**读取其私有存储；
 *   - 缺插件/接口/额度或审计失败时保留本地建议，MQG 独立运行；
 *   - 两边证据分别展示，不合成可信度分数。
 *
 * 本机核验结论（Step 0）：**channel-audit 插件完全不存在**（221 条 live entry、
 * ~300 个内建包、profile 配置与 node_modules 全量搜索 0 命中）。因此本模块
 * 永远走"无对接方"分支：只产出本地建议，并在 status 里如实标注 `linked: false`。
 *
 * 本模块是**纯函数**：不发请求、不读磁盘、不产生副作用。
 */
/** 本机核验结论：没有 channel-audit 插件，也没有可用的只读接口。 */
export const CHANNEL_AUDIT_LINK = { linked: false, reason: 'PLUGIN_ABSENT' };
/**
 * 判断一个路由是否值得产出渠道审计建议。
 *
 * 只在 DEGRADED / RECOVERING 时建议——这两个状态才是"已确认或曾确认能力异常"。
 * SUSPECT 只是怀疑，产建议会制造噪声。
 */
export function shouldSuggest(state) {
    return state === 'DEGRADED' || state === 'RECOVERING';
}
/**
 * 生成一条本地渠道审计建议（纯函数）。
 *
 * 交换内容严格限定为四类字段：模型、脱敏端点（provider 名）、异常类、证据 ID。
 */
export function buildChannelAuditSuggestion(input) {
    if (!shouldSuggest(input.state))
        return undefined;
    const anomalyClasses = [...new Set(input.reasons)].sort();
    const evidenceIds = [
        `route:${input.routeKey.slice(0, 12)}`,
        ...input.roundLabels.map((_label, index) => `round:${index + 1}`),
    ];
    const effort = input.reasoningEffort.length > 0 ? input.reasoningEffort : 'default';
    return {
        routeKey: input.routeKey.slice(0, 12),
        state: input.state,
        exchange: {
            model: input.model,
            endpoint: input.provider,
            anomalyClasses,
            evidenceIds,
        },
        localEvidence: input.roundLabels.length > 0 ? [...input.roundLabels] : ['（暂无完整轮次统计）'],
        recommendedAction: input.state === 'DEGRADED'
            ? `建议把此路由（${input.provider} / ${input.model} / ${effort}）的渠道侧记录与 MQG 的 ${anomalyClasses.join('、')} 证据人工对照；` +
                '若渠道侧无异常，则更可能是模型/网关行为变化。MQG 不会自动发起任何渠道审计。'
            : `该路由已进入恢复复核（${input.provider} / ${input.model} / ${effort}），建议在恢复结论落定前仍按 DEGRADED 谨慎对待。`,
    };
}
/**
 * 把建议渲染成 status 文本块。
 *
 * 明确分成「本地证据」与「对接方证据」两段，**不合成可信度分数**（规格要求）。
 */
export function renderChannelAuditLines(suggestions, link = CHANNEL_AUDIT_LINK) {
    const lines = ['channelAudit:'];
    if (link.linked) {
        lines.push(`  linked: true（${link.provider}）—— ${link.readonlyNote}`);
    }
    else {
        const reasonText = {
            PLUGIN_ABSENT: '本机未安装 channel-audit 插件，也没有可用的只读证据接口',
            INTERFACE_UNVERIFIED: '存在同名接口但未经核验，按未对接处理',
            AUDIT_FAILED: '对接方审计失败，保留本地建议',
        };
        lines.push(`  linked: false（${reasonText[link.reason]}）`);
    }
    lines.push('  行为约束: 不自动启动渠道审计 / 不调用其模型工具 / 不读取其私有存储 / 不合成可信度分数');
    if (suggestions.length === 0) {
        lines.push('  suggestions: none（当前没有 DEGRADED 或 RECOVERING 路由）');
        return lines;
    }
    lines.push(`  suggestions: ${String(suggestions.length)}`);
    for (const suggestion of suggestions) {
        lines.push(`  · ${suggestion.routeKey} state=${suggestion.state}`);
        lines.push(`    交换给对接方（仅四类字段）: model=${suggestion.exchange.model} endpoint=${suggestion.exchange.endpoint}`);
        lines.push(`      anomalyClasses=${suggestion.exchange.anomalyClasses.join(',')}`);
        lines.push(`      evidenceIds=${suggestion.exchange.evidenceIds.join(',')}`);
        lines.push(`    本地证据: ${suggestion.localEvidence.join(' | ')}`);
        lines.push(`    建议动作: ${suggestion.recommendedAction}`);
    }
    return lines;
}
