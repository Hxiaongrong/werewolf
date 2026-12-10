/**
 * 测试共用的小工具。
 */

/** 发言的兜底意图：不关心发言内容的测试给一句合法的就行。 */
export function fallbackIntent(p) {
    if (p.kind === 'speech') {
        return {
            speech: `${p.seat} 号：我过，先听大家的。`,
            stance: {self: 'none', suspects: [], trusts: [], steps_on: [], vote: null}
        };
    }
    return p.options[0];
}