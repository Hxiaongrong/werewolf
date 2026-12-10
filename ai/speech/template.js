/**
 * 模板发言：没有可用 LLM 时的兜底。
 *
 * 它必须和 AI 的实际判断一致——同样用 Belief 算狼面，同样遵守
 * 「被查杀不许站边查杀者」。所以模板不是随便凑一句话，而是把
 * 想到什么说什么，别整段复述别人。
 *
 * 两条硬要求（都是踩过坑的）：
 *   1. 不许复读。同一句话全场轮流念一遍，比不说话还糟——所以每个位置
 *      都准备一组说法，按 rng 抽，并且**不引用别人的套话**（见 GENERIC_REASONS）。
 *   2. 不许出现「我是none」这种内部枚举值。stance.self 是程序字段，
 *      说给人听的时候必须翻成中文。
 */
import {Belief} from '../belief.js';

/** 角色 id → 中文，发言里要用。 */
const ROLE_NAMES = {
    seer: '预言家', witch: '女巫', hunter: '猎人', guard: '守卫',
    villager: '村民', wolf: '狼人', whiteWolfKing: '白狼王',
    none: '没报身份'
};

/** 这些理由一出现就说明对方在念套话，别整段复述，直接点破。 */
const GENERIC_REASONS = [
    '第一轮没有公开信息', '我先点你', '错了算我的',
    '划水', '狼面偏高', '行为对不上', '没有可验证的理由'
];

export class TemplateSpeaker {
    constructor(rng = null) {
        this.rng = rng;
    }

    /** 这局发言是谁生成的（会话启动时打给玩家看）。 */
    describe() {
        return '模板兜底（未检测到本地大模型）';
    }

    speak(ctx) {
        const belief = new Belief().update(ctx.view);
        if (ctx.isCampaignSpeech) {
            return this._campaign(ctx, belief);
        }
        return this._accuserIsFresh(ctx, ctx.accuser)
            ? this._accused(ctx, belief, ctx.accuser)
            : this._normal(ctx, belief);
    }

    /**
     * 这次查杀还需不需要回应。
     * 人已经死了 / 我上一轮已经打过他了 → 别再原地复读同一段。
     */
    _accuserIsFresh(ctx, accuser) {
        if (accuser == null || !ctx.alive.includes(accuser)) {
            return false;
        }
        const claim = (ctx.claims || []).find(
            c => c.seat === accuser && c.target === ctx.seat && c.result === '狼人'
        );
        if (!claim) {
            return false;
        }
        const mine = (ctx.view.events || []).filter(
            e => e.type === 'speech' && e.seat === ctx.seat && e.stage !== 'campaignSpeech'
        );
        if (!mine.length) {
            return true;
        }
        const last = mine[mine.length - 1];
        const stepped = (last.stance && last.stance.steps_on) || [];
        return claim.round >= (last.round || 0) && !stepped.includes(accuser);
    }

    /** 一组说法里抽一个——rng 可能没注入（测试里常见），那就取第一个。 */
    _pick(list) {
        if (!this.rng || !list.length) {
            return list[0];
        }
        return list[this.rng.int(list.length)];
    }

    /* ---------------- 上警竞选 ---------------- */

    /**
     * 上警发言必须接住前面的人：
     *   - 前面跳了神职 → 我退警，把警徽让给他；
     *   - 前面连身份都没说清 → 踩他，这不是「有身份没理由」那么轻；
     *   - 前面只报身份不给理由 → 踩他，要个说法；
     *   - 我是第一个 → 村民不抢带队，神职才要警徽。
     */
    _campaign(ctx, belief) {
        const role = this._claimedRole(ctx);
        const self = this._roleId(ctx);
        const previous = (ctx.timeline || []).filter(
            e => e.type === 'speech' && e.stage === 'campaignSpeech' && e.seat !== this.seat
        );
        const last = previous.length ? previous[previous.length - 1] : null;

        if (last) {
            const lastSelf = (last.stance && last.stance.self) || 'none';
            const lastRole = ROLE_NAMES[lastSelf] || '某个身份';
            const lastIsGod = lastSelf !== 'none' && lastSelf !== 'villager';

            // 前面的人跳了神职：放手，警徽让给他（不是每次都退，偶尔也留下来争）
            if (lastIsGod && (lastSelf === 'seer' || this._chance(0.45))) {
                return {
                    type: 'withdraw',
                    speech: this._pick([
                        `${last.seat} 号跳了${lastRole}，警徽给他，我退警。`
                            + `我是${role}，不跟他抢，这轮我听他安排。`,
                        `${last.seat} 号是${lastRole}，那警徽该他拿。我退警——`
                            + `我是${role}，留下来只会把票分掉。`,
                        `我退警。${last.seat} 号跳${lastRole}，警徽给他比我拿着有用。`
                            + `我是${role}，这轮我跟${last.seat} 号走。`
                    ]),
                    stance: {
                        self: 'none',
                        suspects: [],
                        trusts: [last.seat],
                        steps_on: [],
                        vote: null
                    }
                };
            }

            // 前面的人连自己是什么身份都没交代：这个比「没给理由」更严重
            if (lastSelf === 'none') {
                return {
                    speech: this._pick([
                        `我是${role}，我也上警。${last.seat} 号，你上警到现在连自己是什么身份都没说，`
                            + '凭什么警徽给你？我上警就是要把这个问清楚。',
                        `${last.seat} 号，你开口一句「听安排」，可你连自己是村民还是神职都没讲。`
                            + `我是${role}，我不放心把警徽交给一个连身份都不报的人。`,
                        `我是${role}，我也上警。${last.seat} 号，先把身份说清楚——`
                            + '警徽不是靠一句「我听安排」就能拿的。'
                    ]),
                    stance: {
                        self,
                        suspects: [{
                            seat: last.seat,
                            reason: '上警发言里连自己的身份都没有交代'
                        }],
                        trusts: [],
                        steps_on: [last.seat],
                        vote: null
                    }
                };
            }

            // 前面的人只报了身份、没给理由：踩他
            return {
                speech: this._pick([
                    `我是${role}，我也上警。${last.seat} 号，你开口就是「我是${lastRole}」，`
                        + '一个能验证的理由都没有，凭什么警徽给你？',
                    `${last.seat} 号跳${lastRole}，可你连验人链、连昨晚为什么这么选都没说。`
                        + `我是${role}，这警徽我不能让你这么拿走。`,
                    `我是${role}，我也上警。${last.seat} 号，身份谁都会报，`
                        + '你得给出点别人能验证的东西。'
                ]),
                stance: {
                    self,
                    suspects: [{
                        seat: last.seat,
                        reason: '上警发言里只有身份，没有给出任何可验证的理由'
                    }],
                    trusts: [],
                    steps_on: [last.seat],
                    vote: null
                }
            };
        }

        // 第一个上警：好村民不抢带队，狼人（假称村民）才硬要警徽
        if (self === 'villager' && ctx.view.camp !== 'wolf') {
            return {
                speech: this._pick([
                    '我上警，我是村民。我没信息，上警只是不想让警徽落在狼手里——'
                        + '后面有跳神职的，警徽给他，我听安排。',
                    '我是村民，我上警。不是想带队，是怕没人争、警徽最后落到狼手里。'
                        + '后面真有预言家，我让。',
                    '我上警，我是村民。我给不出推理，就是来占个位——'
                        + '有跳神职的，警徽给他。'
                ]),
                stance: {self: 'villager', suspects: [], trusts: [], steps_on: [], vote: null}
            };
        }
        return {
            speech: this._pick([
                `我上警。我是${role}。警徽给我，我带队。`,
                `我是${role}，我上警。这轮我来带，警徽给我。`,
                `我是${role}，我上警。警徽放我这儿，我负责把票理清。`
            ]),
            stance: {self, suspects: [], trusts: [], steps_on: [], vote: null}
        };
    }

    /* ---------------- 被查杀 ---------------- */

    _accused(ctx, belief, accuser) {
        const iAmWolf = ctx.view.camp === 'wolf';
        const role = ROLE_NAMES[this._roleId(ctx)] || '村民';

        const speech = iAmWolf
            ? this._pick([
                `我是预言家，昨晚验的 ${accuser} 号是狼人。${accuser} 号跳预言家查杀我，`
                    + `那是悍跳——他连自己上一轮投了谁都不敢说。这轮我投 ${accuser} 号。`,
                `${accuser} 号查杀我？我才是真预言家，昨晚验的就是他，狼人。`
                    + `他急着把票压到我身上，这不像预言家，像狼。这轮我投 ${accuser} 号。`
            ])
            : this._pick([
                `我是${role}，这轮不起跳。${accuser} 号跳预言家查杀我是狼人——我先说清楚，`
                    + `我是好人，${accuser} 号在撒谎。他上一轮一个具体理由都没有，`
                    + `急着把票压到我身上，这不像真预言家。${accuser} 号，你解释一下。`
                    + `这轮我投 ${accuser} 号。`,
                `${accuser} 号说我是狼人。我自己是什么身份我比谁都清楚——我是${role}，好人。`
                    + `他连验人链都报不利索，就想把我投出去。${accuser} 号，`
                    + `你上一轮为什么那么犹豫？这轮我投 ${accuser} 号。`
            ]);

        return {
            speech,
            stance: {
                self: iAmWolf ? 'seer' : this._roleId(ctx),
                suspects: [{
                    seat: accuser,
                    reason: iAmWolf
                        ? `他查杀我，但我才是真预言家，他在悍跳`
                        : `他跳预言家查杀我，但我自己是好人，他必是悍跳`
                }],
                trusts: [],
                steps_on: [accuser],
                vote: accuser
            }
        };
    }

    /* ---------------- 常规 ---------------- */

    _normal(ctx, belief) {
        const others = ctx.alive.filter(s => s !== ctx.seat);
        if (!others.length) {
            return {
                speech: '场上只剩我自己了，我弃票。',
                stance: {self: 'none', suspects: [], trusts: [], steps_on: [], vote: null}
            };
        }

        // 接住上一位发言者：他要是只给结论不给理由，这轮就先踩他
        const last = this._lastSpeech(ctx);
        // 跟大脑投票用同一套偏好（Belief.pickTarget），说的和投的才对得上
        let target = belief.pickTarget(others) || belief.rank(others)[0];
        let reason = this._reasonOf(ctx, belief, target);

        // 第一轮、没有任何公开信息：别退化成「永远点最小号」，随便挑一个
        if (!last && ctx.round === 1 && !(ctx.claims || []).length) {
            target = this.rng ? others[this.rng.int(others.length)] : others[0];
            reason = this._pick([
                '第一轮没有任何公开信息，我先点你，错了算我的。',
                '第一轮谁都没信息，我不绕弯子，就点你。',
                '没信息的时候只能凭感觉，我选你，看看你怎么接。',
                '第一轮我先开个头，点你——不是认定你有问题，是想听你说。'
            ]);
        }

        if (last && this._isWeak(last)) {
            target = last.seat;
            reason = this._pick([
                '他刚才那一段只有结论，一个能验证的理由都没有',
                '他刚才全是「我过」「你们带」，等于什么都没说',
                '他刚才连自己怀疑谁都没讲清楚'
            ]);
        }

        const parts = [];
        parts.push(this._pick([
            `我是${this._claimedRole(ctx)}，这轮${ctx.hasSpoken ? '继续' : '先'}说我的判断。`,
            `我是${this._claimedRole(ctx)}。${ctx.hasSpoken ? '接着上一轮说。' : '第一轮，我先开口。'}`,
            `${this._claimedRole(ctx)}。${ctx.hasSpoken ? '我再补两句。' : '我先说我的。'}`
        ]));

        if (last) {
            parts.push(this._respondTo(last));
        }
        if (!last) {
            parts.push(this._pick([
                '这是我第一轮发言，我先把话说在前面。',
                '第一轮，我先把立场摆出来。',
                '我还没发过言，先说说我怎么看。'
            ]));
        }

        parts.push(`${target} 号，${this._strip(reason)}。`);
        parts.push(this._pick([
            `${target} 号，你给个说法。`,
            `${target} 号，你回应一下。`,
            `${target} 号，我等你解释。`
        ]));
        parts.push(`这轮我投 ${target} 号。`);

        return {
            speech: parts.join(''),
            stance: {
                self: this._roleId(ctx),
                suspects: [{seat: target, reason}],
                trusts: [],
                steps_on: [target],
                vote: target
            }
        };
    }

    /** 最近一条别人（非自己）的正式发言。 */
    _lastSpeech(ctx) {
        const list = (ctx.timeline || []).filter(
            e => e.type === 'speech' && e.stage === 'speech' && e.seat !== this.seat
        );
        return list.length ? list[list.length - 1] : null;
    }

    /**
     * 复述上一位发言者干了什么——别整段引用，那只会复读。
     * 对方要是说的套话（「我先点你」「划水」这种），直接点破，不要复读。
     */
    _respondTo(event) {
        const stance = event.stance || {};
        const suspect = (stance.suspects || []).find(s => s && s.reason);
        const reason = suspect ? String(suspect.reason) : '';
        const generic = GENERIC_REASONS.some(k => reason.includes(k));

        if (suspect && !generic) {
            return this._pick([
                `${event.seat} 号刚才说 ${suspect.seat} 号有问题，理由是「${this._strip(this._clip(reason, 20))}」。`,
                `${event.seat} 号刚才点了 ${suspect.seat} 号，给的理由是「${this._strip(this._clip(reason, 20))}」。`,
                `${event.seat} 号刚才把矛头指向 ${suspect.seat} 号，理由是「${this._strip(this._clip(reason, 20))}」。`
            ]);
        }
        if (suspect) {
            return this._pick([
                `${event.seat} 号刚才点了 ${suspect.seat} 号，但理由全是套话，等于没说。`,
                `${event.seat} 号刚才要 ${suspect.seat} 号给说法，自己却什么依据都没给。`,
                `${event.seat} 号刚才那一段听着热闹，落到 ${suspect.seat} 号身上全是空话。`,
                `${event.seat} 号刚才把 ${suspect.seat} 号点了，可翻来覆去就那几句。`,
                `${event.seat} 号刚才对 ${suspect.seat} 号只有结论，没有过程。`
            ]);
        }
        if (stance.vote != null) {
            return this._pick([
                `${event.seat} 号刚才投了 ${stance.vote} 号。`,
                `${event.seat} 号刚才把票给了 ${stance.vote} 号。`
            ]);
        }
        return `${event.seat} 号刚才没给出明确目标。`;
    }

    /** 这段发言是不是「只有结论、没有可验证的理由」。 */
    _isWeak(event) {
        const text = (event.text || '').trim();
        if (text.length < 30) {
            return true;
        }
        const suspects = (event.stance && event.stance.suspects) || [];
        return !suspects.length || !suspects.some(s => s && s.reason && s.reason.trim());
    }

    /** 截断长发言，引用时别把整段话灌进去。 */
    _clip(text, max = 42) {
        const flat = String(text || '').replace(/\s+/g, ' ').trim();
        return flat.length > max ? `${flat.slice(0, max)}…` : flat;
    }

    /** 去掉结尾的句号——拼接时统一补，不然会出现「。。」。 */
    _strip(text) {
        return String(text || '').replace(/[。！？；，]+$/, '').trim();
    }

    _chance(p) {
        return this.rng ? this.rng.next() < p : false;
    }

    /** 对外声称的身份：狼人不会自报是狼，一律伪装成村民。 */
    _claimedRole(ctx) {
        if (ctx.view.camp === 'wolf') {
            return '村民';
        }
        return ctx.view.roleName || '村民';
    }

    /** 对外声称的身份 id（给 stance.self 用）。 */
    _roleId(ctx) {
        if (ctx.view.camp === 'wolf') {
            return 'villager';
        }
        return ctx.view.roleId || 'villager';
    }

    /** 给目标编一个「指向公开事实」的理由。 */
    _reasonOf(ctx, belief, target) {
        const claim = ctx.claims.find(c => c.target === target && c.result === '狼人');
        if (claim) {
            return `被 ${claim.seat} 号验成狼人，狼面最高。`;
        }
        if (ctx.round === 1) {
            return this._pick([
                '第一轮没有公开信息，我先点你，错了算我的。',
                '第一轮没信息，我凭感觉点你。',
                '第一轮我先点你，看看你的反应。'
            ]);
        }
        if (belief.scoreOf(target) > 0) {
            return this._pick([
                '前面几轮的行为对不上，狼面偏高。',
                '你前面几轮的投票和发言对不上，我怀疑你。',
                '你的发言一直在绕，狼面压不下来。'
            ]);
        }
        return this._pick([
            '发言里一直没给出可验证的理由，我怀疑你在划水。',
            '你到现在都没给出一个能验证的判断。',
            '你的发言没有信息量，我只能先怀疑你。'
        ]);
    }
}