/**
 * AI 决策基类与注册表。
 *
 * 约定（与 stock 的 Strategy 注册表同构）：
 *   - 一个角色一个 Brain 子类，用 static roleId 声明对应的角色 id；
 *   - Brain 只做「读视图 → 返回一个意图」，不碰引擎状态；
 *   - 意图必须是 pending.options 中的一项，Driver 会做兜底校验；
 *   - 新增角色 AI = 新增 Brain 子类 + BrainRegistry.register，引擎无需改动。
 */
import {Belief} from './belief.js';
import {TUNING} from './tuning.js';

export class Brain {
    static roleId = '';

    constructor(player, persona, rng) {
        this.player = player;
        this.persona = persona;
        this.rng = rng;
        this.belief = new Belief();
    }

    get seat() {
        return this.player.seat;
    }

    /**
     * 我的队友座位（不含自己）。狼队共享视野，白狼王也在其中——
     * 需要区分身份时用 teammateInfo(ctx)。
     */
    teammates(ctx) {
        const team = ctx.view.wolfTeam
            ? ctx.view.wolfTeam.map(m => m.seat)
            : (ctx.view.wolves || []);
        return team.filter(s => s !== this.seat);
    }

    /** 队友的详细身份（含 roleId），只有狼阵营拿得到。 */
    teammateInfo(ctx) {
        return (ctx.view.wolfTeam || []).filter(m => m.seat !== this.seat);
    }

    /**
     * @param {object} pending 引擎给的待决策 {seat, kind, roleId, options}
     * @param {object} view    该座位的私有视图（game.viewFor(seat)）
     * @returns {object} 一个 pending.options 中的意图
     */
    decide(pending, view) {
        this.belief.update(view);

        const ctx = {
            pending,
            view,
            options: pending.options,
            belief: this.belief,
            persona: this.persona,
            rng: this.rng,
            alive: view.aliveSeats,
            influence: seat => this.influenceOf(seat, view)
        };

        switch (pending.kind) {
            case 'night':
                return this.actNight(ctx);
            case 'dayAbility':
                return this.actDay(ctx);
            case 'vote':
                return this.actVote(ctx);
            case 'claim':
                return this.actClaim(ctx);
            case 'campaign':
                return this.actCampaign(ctx);
            case 'sheriffVote':
                return this.actSheriffVote(ctx);
            case 'badgeFlow':
                return this.actBadgeFlow(ctx);
            case 'deathAbility':
                return this.onDeath(ctx);
            default:
                return ctx.options[0];
        }
    }

    /** 某座位累计被投次数，作为「场上威胁度」的代理指标。 */
    influenceOf(seat, view) {
        let count = 0;
        (view.events || []).forEach(event => {
            if (event.type !== 'votes') {
                return;
            }
            event.ballots.forEach(ballot => {
                if (ballot.target === seat) {
                    count += 1;
                }
            });
        });
        return count;
    }

    /** 从已排序的候选里按人设挑一个。 */
    pick(ctx, bestFirst) {
        return this.persona.choose(ctx.rng, bestFirst.length ? bestFirst : ctx.options);
    }

    /**
     * 投给狼面最高的存活玩家。
     *
     * 关键：排序在「全部存活座位」上做，而不是各自排除自己——否则每个人
     * 的「最小号」都不同，好人票一分散，狼队三票同投就必然带走一个好人。
     * 只有狼面最高者恰好是自己时才顺延到下一个。
     */
    voteForSuspect(ctx) {
        // 被公开查杀时：我自己就是好人，那「验我是狼人」的人必是悍跳的狼。
        // 这条不能省——不写死的话，被查杀的好人会把票投给场上狼面最高的
        // 那个人（往往就是真预言家指出的另一匹狼），等于站边到查杀他的人那边。
        if (ctx.view.camp === 'good') {
            const accuser = this.accuserOf(ctx);
            if (accuser != null && accuser !== this.seat && ctx.alive.includes(accuser)) {
                return {target: accuser};
            }
        }

        const candidates = ctx.alive.slice();
        if (!candidates.length) {
            return {target: null};
        }
        // 每个人按自己的偏好挑（多数跟第一名，少数人退一位）——全场才不会复读
        const ranked = ctx.belief.rank(candidates);
        let best = ctx.belief.pickTarget(candidates);
        if (best == null || best === this.seat) {
            best = ranked.find(s => s !== this.seat) != null
                ? ranked.find(s => s !== this.seat)
                : ranked[0];
        }
        if (ctx.belief.scoreOf(best) <= 0 && ctx.rng.next() < ctx.persona.noise) {
            return {target: null};
        }
        return {target: best};
    }

    /** 按场上威胁度（被投次数）从高到低排序。 */
    byInfluence(ctx, options) {
        return options
            .slice()
            .sort((a, b) => ctx.influence(b.target) - ctx.influence(a.target));
    }

    /* ---------------- 起跳 / 诈身份 ---------------- */

    /** 自己是否已经起跳过某个身份。 */
    hasClaimed(ctx, roleId) {
        return (ctx.view.events || []).some(
            e => e.type === 'claim' && e.seat === this.seat && (!roleId || e.roleId === roleId)
        );
    }

    /** 最早一条「狼面不高」的预言家声明，作为可信声明；已有多个声明时不跟。 */
    trustedSeerClaim(ctx) {
        const claims = (ctx.view.events || []).filter(
            e => e.type === 'claim' && e.roleId === 'seer' && e.target != null
        );
        if (claims.length > 1) {
            return null;
        }
        const first = claims[0];
        return first && ctx.belief.scoreOf(first.seat) <= 2 ? first : null;
    }

    /**
     * 最像真预言家的声明者座位：在所有起跳预言家里取狼面最低的那个。
     *
     * 不能取「第一个起跳的」——狼人悍跳往往座位号更小，那样守卫/女巫
     * 会去保护狼。共识声明里支持真预言家的是 -8，唱反调的悍跳狼是 +2，
     * 按狼面排序正好能把真预言家挑出来。
     */
    seerClaimant(ctx) {
        const seats = [...new Set(
            (ctx.view.events || [])
                .filter(e => e.type === 'claim' && e.roleId === 'seer')
                .map(e => e.seat)
        )].filter(seat => ctx.alive.includes(seat));
        if (!seats.length) {
            return null;
        }
        seats.sort((a, b) => ctx.belief.scoreOf(a) - ctx.belief.scoreOf(b));
        return seats[0];
    }

    /**
     * 场上「无争议」的预言家声明：只有一种声明内容（没人对跳）时返回它。
     * 有对跳就返回 null——此时分不清真假，不能拿它当依据。
     */
    unopposedSeerClaim(ctx) {
        const groups = new Map();
        (ctx.view.events || [])
            .filter(e => e.type === 'claim' && e.roleId === 'seer' && e.target != null)
            .forEach(c => {
                const key = `${c.target}:${c.result}`;
                if (!groups.has(key)) {
                    groups.set(key, []);
                }
                groups.get(key).push(c);
            });
        if (groups.size !== 1) {
            return null;
        }
        const only = [...groups.values()][0];
        return {target: only[0].target, result: only[0].result, size: only.length};
    }

    /** 自己是否被公开「查杀」——有预言家声明验我是狼人。 */
    isAccused(ctx) {
        return (ctx.view.events || []).some(
            e => e.type === 'claim' && e.roleId === 'seer'
                && e.target === this.seat && e.result === '狼人'
        );
    }

    /** 某个座位是否起跳过预言家。 */
    isSeerClaimant(ctx, seat) {
        return (ctx.view.events || []).some(
            e => e.type === 'claim' && e.roleId === 'seer' && e.seat === seat
        );
    }

    /** 公开查杀我的人（声明我是狼人的那个起跳者）。 */
    accuserOf(ctx) {
        const claim = (ctx.view.events || []).find(
            e => e.type === 'claim' && e.roleId === 'seer'
                && e.target === this.seat && e.result === '狼人'
        );
        return claim ? claim.seat : null;
    }

    /** 诈一个神职身份（不是预言家）。 */
    bluffOther(ctx) {
        const gods = ['witch', 'hunter', 'guard'].filter(roleId =>
            ctx.options.some(o => o.type === 'claim' && o.roleId === roleId)
        );
        if (!gods.length) {
            return ctx.options.find(o => o.type === 'none') || {type: 'none'};
        }
        // 优先挑还没人报过的神职，避免撞身份反而更可疑
        const taken = new Set(
            (ctx.view.events || [])
                .filter(e => e.type === 'claim')
                .map(e => e.roleId)
        );
        const fresh = gods.filter(roleId => !taken.has(roleId));
        const roleId = ctx.rng.pick(fresh.length ? fresh : gods);
        return ctx.options.find(o => o.type === 'claim' && o.roleId === roleId);
    }

    /**
     * 默认起跳：不划水——要么代跳可信的预言家，要么诈一个神职身份。
     *
     * 诈身份是「偶尔」的战术，不是每人每天的固定动作：全场都报神职的话
     * 好人根本无从分辨，信息通道等于没有。所以默认不声明，只在小概率下诈一下。
     */
    actClaim(ctx) {
        const none = ctx.options.find(o => o.type === 'none') || {type: 'none'};

        // 被查杀 → 穿神衣自保：好人被预言家验成狼人时，报个神职身份
        // 把水搅浑，是标准打法（也是好人唯一像样的反击）。
        if (this.isAccused(ctx) && ctx.rng.next() < TUNING.accusedBluff) {
            const opt = this.bluffOther(ctx);
            const isRealClaim = opt && opt.type === 'claim';
            if (isRealClaim) {
                return opt;
            }
        }

        // 第一天不代跳：此时还分不清先开口的是真预言家还是悍跳的狼，
        // 帮错了就是把好人票集中到狼那边，反而投掉自己的预言家。
        if (ctx.view.round >= TUNING.supportSeerFromRound && !this.hasClaimed(ctx, 'seer')) {
            const trusted = this.trustedSeerClaim(ctx);
            if (trusted) {
                const opt = ctx.options.find(
                    o => o.type === 'claim' && o.roleId === 'seer'
                        && o.target === trusted.target && o.result === trusted.result
                );
                // 代跳：好人帮真预言家垫一脚，让场上形成多数
                if (opt && ctx.rng.next() < TUNING.supportSeer) {
                    return opt;
                }
            }
        }

        if (ctx.rng.next() < TUNING.goodBluffOther) {
            return this.bluffOther(ctx);
        }

        return none;
    }

    /* ---------------- 警长 / 警徽 ---------------- */

    /** 上警竞选：不是人人都想当警长，够 confident 才上。 */
    actCampaign(ctx) {
        return ctx.rng.next() < TUNING.runForSheriff ? {type: 'run'} : {type: 'none'};
    }

    /** 警长投票：投给狼面最低的参选人。 */
    actSheriffVote(ctx) {
        const options = ctx.options.filter(o => o.target != null);
        if (!options.length) {
            return {target: null};
        }
        options.sort((a, b) => ctx.belief.scoreOf(a.target) - ctx.belief.scoreOf(b.target));
        return options[0];
    }

    /** 传警徽：传给狼面最低的人；偶尔撕徽。 */
    actBadgeFlow(ctx) {
        const pass = ctx.options.filter(o => o.type === 'pass');
        if (!pass.length || ctx.rng.next() < TUNING.destroyBadge) {
            return {type: 'destroy'};
        }
        pass.sort((a, b) => ctx.belief.scoreOf(a.target) - ctx.belief.scoreOf(b.target));
        return pass[0];
    }

    /* 默认行为：夜晚用第一个选项，白天不自爆，投票弃票，死亡不用技能。 */

    actNight(ctx) {
        return ctx.options[0];
    }

    actDay(ctx) {
        return ctx.options.find(o => o.type === 'none') || ctx.options[0];
    }

    actVote() {
        return {target: null};
    }

    onDeath(ctx) {
        return ctx.options.find(o => o.type === 'none') || ctx.options[0];
    }
}

export const BrainRegistry = {
    _reg: new Map(),

    register(roleId, Cls) {
        this._reg.set(roleId, Cls);
        return Cls;
    },

    get(roleId) {
        return this._reg.get(roleId) || null;
    },

    create(roleId, player, persona, rng) {
        const Cls = this._reg.get(roleId);
        if (!Cls) {
            throw new Error(`[BrainRegistry] 未注册的角色 AI: ${roleId}`);
        }
        return new Cls(player, persona, rng);
    },

    types() {
        return [...this._reg.keys()];
    }
};