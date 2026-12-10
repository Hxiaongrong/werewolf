/**
 * 游戏规则块：把 RULES.md 里「模型发言时真正用得上」的部分压缩成一段。
 *
 * 为什么不直接塞整份 RULES.md：模型每次发言都要重读一遍，越长越容易
 * 忽略前面的禁令。这里只留会影响发言判断的硬规则。
 *
 * 角色清单按本局预设生成——9 人局里不许出现守卫和白狼王，
 * 否则模型会凭空跳一个场上不存在的身份。
 */

/** 角色 id → 一句能力说明（只写会影响白天发言/投票的部分）。 */
const ROLE_RULES = {
    wolf: '狼人：夜里全队共同刀一人（可以自刀，不能空刀），白天伪装好人，可以自爆。',
    whiteWolfKing: '白狼王：白天自爆必须带走一人，无视守卫和解药，不能带走队友。',
    seer: '预言家：每晚验一人，只知道「狼人 / 好人」，不知道具体身份。',
    witch: '女巫：解药只能救当晚被刀的人，毒药不能毒自己，同一夜只能用一瓶。',
    hunter: '猎人：被狼刀或被投票放逐时可以开枪带走一人；被女巫毒死不能开枪。',
    guard: '守卫：每晚最先盲守一人（可以守自己），不能连续两晚守同一人；能挡狼刀，挡不住毒药。',
    villager: '村民：没有技能，只能靠发言和投票。'
};

/** 阵营胜负：屠城（杀光好人）与屠边（神职或平民任一边被屠光）。 */
const WIN_RULES = {
    city: '屠城：狼人杀光所有好人，好人把狼全部投出局或毒死。',
    edge: '屠边：狼人把神职或平民任意一边杀光；好人把狼全部投出局或毒死。'
};

/** 角色数量写成「狼人×3、预言家×1」。 */
function roleLine(roles) {
    return (roles || [])
        .map(r => `${r.name || r.id}×${r.n}`)
        .join('、');
}

export class GameRules {
    /**
     * @param {object} preset view.preset（公开信息：本局板子）
     * @returns {string} 一段可以直接放进 system prompt 的规则
     */
    build(preset) {
        const lines = ['【游戏规则】'];

        if (preset && preset.roles) {
            const ids = new Set(preset.roles.map(r => r.id));
            lines.push(`本局板子：${preset.name || preset.id}（${preset.seats} 人）`);
            lines.push(`角色：${roleLine(preset.roles)}`);
            lines.push('');
            lines.push('各角色能力：');
            preset.roles.forEach(r => {
                const rule = ROLE_RULES[r.id];
                if (rule) {
                    lines.push(`- ${rule}`);
                }
            });
            lines.push('');
            // 只有 12 人局才有守卫/白狼王，别让模型在 9 人局里提他们
            if (!ids.has('guard')) {
                lines.push('（本局没有守卫，别把票型或刀口往守卫身上推。）');
            }
        }

        lines.push('');
        lines.push('流程：');
        lines.push('- 夜晚固定顺序：守卫（盲守）→ 狼人共同刀人 → 女巫用药 → 预言家查验。');
        lines.push('- 白天：公布死讯 → 上警竞选、上警发言、警下选警长 → 依次发言 → 投票放逐 → 遗言 → 天黑。');
        lines.push('- 警长投票算 1.5 票；参选的人和退警（放手）的人都不投警长。');
        lines.push('- 警长死亡时先公开他的验人链，再由他选择传警徽或撕警徽。');
        lines.push('- 出局者的身份不公开；只有警徽流里的验人链是公开的。');
        lines.push(`- 胜负：${WIN_RULES[preset && preset.drawRule] || WIN_RULES.city}`);

        return lines.join('\n');
    }
}