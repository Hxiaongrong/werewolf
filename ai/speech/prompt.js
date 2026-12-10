/**
 * Prompt 拼装：顺序即引导，见 SPEECH.md 第 6 节。
 *
 * 这里只负责「拼」，不负责「调」——调用在 provider，兜底在 template。
 *
 * 拼进去的东西分两块：
 *   - 游戏规则（rules.js）：本局板子、每个角色的能力、流程、胜负；
 *   - 这个座位此刻能知道的一切：私有信息 + 全部公开事件。
 * 不能知道的（别人的身份、别人的验人链）根本不在 view 里，所以拼不出来。
 */
import {GameRules} from './rules.js';

/** 死亡原因 → 中文（公开信息：怎么死的大家都知道）。 */
const CAUSE_NAMES = {
    kill: '被狼人击杀',
    poison: '被女巫毒杀',
    exile: '被放逐',
    selfDestruct: '自爆',
    whiteWolfKill: '被白狼王带走',
    shoot: '被猎人枪杀'
};

/** 角色 id → 中文，时间线里要用。 */
const ROLE_NAMES = {
    seer: '预言家', witch: '女巫', hunter: '猎人', guard: '守卫',
    villager: '村民', wolf: '狼人', whiteWolfKing: '白狼王'
};

/** 发言阶段 → 一句话的开头，让模型分清这是上警发言还是遗言。 */
const SPEECH_LABELS = {
    campaignSpeech: '上警发言：',
    lastWords: '遗言：',
    speech: '说：'
};

/** 一张票：1→3 表示 1 号投 3 号，null 是弃票。 */
function ballotLine(b) {
    return b.target == null ? `${b.voter} 弃票` : `${b.voter}→${b.target}`;
}

/** SPEECH.md 第 4 节的禁令，原样附上，不压缩。 */
const RULES_BLOCK = `硬性禁令（违反任何一条，本次发言作废）：
1. 不许开天眼。引用任何非公开信息 = 直接判负。
2. 不许无理由踩人、无理由站边。每个 suspects 条目都必须带 reason。
3. 被查杀不许站边查杀你的人。你是好人 → 打他；你是狼人 → 穿神衣或反跳。
4. 不许前后矛盾。这一轮的判断与上一轮冲突时，必须明确解释「我为什么改主意」。
5. 不许自爆式发言。除非你真是狼人且打算自爆，否则不要说「我其实是狼」。
6. 不许复读。不要连续两轮说同样的话，每轮必须有新信息或新判断。
7. 不许编造。查验结果、死亡、自爆、警徽流只能引用公开信息里出现过的；
   信息不足就直说「我手上没有能验证的东西」，然后点出你观察到的具体行为。
8. 不许无视上警名单。谁上警、谁在警下、警徽在谁手里，都是公开事实，
   你的发言必须建立在这份名单上。
9. 不许超时。发言不超过 200 字，写完数一遍再输出。`;

/**
 * 发言要求：只保留「像真人、别作弊、别超字数」这三条硬约束。
 * 不规定结构、不要求交代上一轮投票——那是套话的来源。
 */
const FRAMEWORK_BLOCK = `发言要求：
1. 用你自己的话说，像真人聊天，别念套话、别复述别人、别交代流水账。
2. 只基于公开信息推理，不许编造查验结果、死亡、自爆、警徽流。
3. 不超过 200 字。`;

/** 输出格式，带一个最小示例。 */
const FORMAT_BLOCK = `只输出 JSON，不要任何额外文字：
{
  "speech": "你自己的话，想说什么说什么，不超过 200 字",
  "stance": {
    "self": "seer | witch | hunter | guard | villager | none",
    "suspects": [{"seat": 5, "reason": "必须指向公开事实或你自己的信息"}],
    "trusts": [7],
    "steps_on": [5],
    "vote": 5
  }
}
约束：suspects 至少 1 个、最多 2 个，每个都必须带 reason；vote 必须是存活座位号或 null；
vote 必须与 suspects[0].seat 一致。
上警发言阶段额外允许 "withdraw": true（退警，把警徽让出去），此时 suspects 可以为空。`;

export class PromptBuilder {
    constructor({gameRules = new GameRules()} = {}) {
        this.gameRules = gameRules;
    }

    /** 角色卡：只给这个座位自己的私有信息。 */
    _roleCard(ctx) {
        const info = ctx.privateInfo;
        const lines = [`你是 ${ctx.seat} 号，第 ${ctx.round} 轮。`];

        const roleId = info.roleId || ctx.view.roleId;
        const roleName = info.roleName || ctx.view.roleName;
        if (roleId) {
            lines.push(`你的身份：${roleName || roleId}（${roleId}）`);
        }
        if (ctx.teammates.length) {
            const mates = ctx.teammates
                .map(m => `${m.seat} 号${m.roleName}${m.alive ? '' : '（已死）'}`)
                .join('、');
            lines.push(`你的队友：${mates}。队友之间共享视野，白狼王白天自爆可以带走一人——`
                + '别把票投给队友，也别在发言里把队友卖了。');
        }
        if (Array.isArray(info.checks) && info.checks.length) {
            const chain = info.checks.map(c => `${c.seat} 号是${c.result}`).join('、');
            lines.push(`你的验人链：${chain}`);
        }
        if (info.tonightVictim != null) {
            lines.push(`今晚被刀的是 ${info.tonightVictim} 号（只有你知道）`);
        }
        if (!ctx.hasSpoken) {
            lines.push('这是你这一局第一次发言。');
        }
        return lines.join('\n');
    }

    /** 公开时间线：从事件流里渲染成人话，一条公开事件都不许漏。 */
    _timeline(ctx) {
        const lines = [];
        ctx.timeline.forEach(e => {
            switch (e.type) {
                case 'nightStart':
                    lines.push(`第 ${e.round} 夜`);
                    break;
                case 'deaths': {
                    const who = (e.causes || []).length
                        ? (e.causes || []).map(c => `${c.seat} 号（${CAUSE_NAMES[c.cause] || '死亡'}）`).join('、')
                        : (e.seats || []).map(s => `${s} 号`).join('、');
                    lines.push(`第 ${e.round} 轮天亮，死亡：${who || '平安夜'}`);
                    break;
                }
                case 'claim':
                    if (e.roleId === 'seer' && e.target != null) {
                        lines.push(`第 ${e.round} 轮，${e.seat} 号起跳预言家，验 ${e.target} 号是${e.result}`);
                    } else if (e.roleId) {
                        lines.push(`第 ${e.round} 轮，${e.seat} 号起跳 ${ROLE_NAMES[e.roleId] || e.roleId}`);
                    }
                    break;
                case 'votes':
                    lines.push(`第 ${e.round} 轮放逐投票，出局：${e.exiled == null ? '无人' : e.exiled + ' 号'}`
                        + `（票型：${(e.ballots || []).map(ballotLine).join('、')}）`);
                    break;
                case 'sheriffVotes':
                    lines.push(`第 ${e.round} 轮警长投票（票型：${(e.ballots || []).map(ballotLine).join('、')}）`);
                    break;
                case 'campaign':
                    lines.push(`第 ${e.round} 轮，${e.seat} 号${e.run ? '参选警长' : '放弃参选'}`);
                    break;
                case 'campaignList': {
                    const parts = [e.seats.length
                        ? `第 ${e.round} 轮上警名单：${e.seats.join('、')} 号`
                        : `第 ${e.round} 轮无人上警`];
                    if (e.voters && e.voters.length) {
                        parts.push(`警下：${e.voters.join('、')} 号`);
                    }
                    if (e.withdrawn && e.withdrawn.length) {
                        parts.push(`退警：${e.withdrawn.join('、')} 号（已放弃，不能投警长）`);
                    }
                    lines.push(parts.join('；'));
                    break;
                }
                case 'selfDestruct':
                    lines.push(`第 ${e.round} 轮，${e.seat} 号自爆`
                        + (e.target == null ? '' : `，带走 ${e.target} 号`));
                    break;
                case 'hunterShoot':
                    lines.push(`第 ${e.round} 轮，${e.seat} 号开枪带走 ${e.target} 号`);
                    break;
                case 'badge':
                    if (e.seat == null) {
                        lines.push(`第 ${e.round} 轮，${e.from == null ? '警长竞选无人当选' : `${e.from} 号撕警徽`}`);
                    } else if (e.from == null) {
                        lines.push(`第 ${e.round} 轮，${e.seat} 号当选警长`);
                    } else {
                        lines.push(`第 ${e.round} 轮，${e.seat} 号接任警长（${e.from} 号传徽）`);
                    }
                    break;
                case 'badgeFlow':
                    lines.push(`第 ${e.round} 轮，${e.seat} 号警徽流：${(e.checks || []).map(c => `${c.seat} 号${c.result}`).join('、')}`);
                    break;
                case 'speech':
                    lines.push(`第 ${e.round} 轮，${e.seat} 号${SPEECH_LABELS[e.stage] || '说'}${e.text}`);
                    break;
                case 'withdraw':
                    lines.push(`第 ${e.round} 轮，${e.seat} 号退警`
                        + (e.text ? `：${e.text}` : ''));
                    break;
                default:
                    break;
            }
        });
        return lines.length ? lines.join('\n') : '（还没有任何公开信息）';
    }

    /**
     * 局面：一眼能看清的硬事实。
     * 模型最容易犯的错是「不看名单自说自话」，所以把名单单独拎出来放在最前面。
     */
    _situation(ctx) {
        const view = ctx.view;
        const lines = [`存活：${ctx.alive.join('、')} 号`];

        const list = (ctx.timeline || []).filter(e => e.type === 'campaignList').pop();
        if (list) {
            const parts = [list.seats.length
                ? `上警：${list.seats.join('、')} 号`
                : '上警：无人参选'];
            if (list.voters && list.voters.length) {
                parts.push(`警下：${list.voters.join('、')} 号`);
            }
            if (list.withdrawn && list.withdrawn.length) {
                parts.push(`退警：${list.withdrawn.join('、')} 号（不投警长）`);
            }
            lines.push(parts.join('；'));
        }
        lines.push(view.sheriff != null
            ? `警长：${view.sheriff} 号（他的票算 1.5 票）`
            : '警长：暂无');

        // 每个人现在是什么状态、怎么死的——公开信息，必须给全
        const dead = (view.players || []).filter(p => !p.alive);
        if (dead.length) {
            lines.push(`已出局：${dead.map(p => p.seat).join('、')} 号`);
        }

        const last = ctx.lastVote;
        if (last) {
            lines.push(`上一轮投票：出局 ${last.exiled == null ? '无人' : last.exiled + ' 号'}；`
                + `我上一轮投了 ${last.target == null ? '弃票' : last.target + ' 号'}`);
        }
        lines.push(`这轮我可以投：${ctx.alive.filter(s => s !== ctx.seat).join('、')} 号（也可以弃票）`);
        return lines.join('\n');
    }

    /** 组装完整 prompt。 */
    build(ctx) {
        const user = [
            this._roleCard(ctx),
            '',
            '【局面】',
            this._situation(ctx),
            '',
            '【公开信息】',
            this._timeline(ctx),
            '',
            `【本轮待决策】kind=speech，可投票目标：${ctx.alive.join('、')} 号`
        ].join('\n');

        const system = [
            '你在玩狼人杀，现在轮到你发言。',
            '',
            this.gameRules.build(ctx.view.preset),
            '',
            FRAMEWORK_BLOCK,
            '',
            RULES_BLOCK,
            '',
            FORMAT_BLOCK
        ].join('\n');

        return {system, user};
    }
}