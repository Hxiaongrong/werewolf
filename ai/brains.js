/**
 * 各角色的 AI 实现。全部只依赖 public 视图 + 自己的私有信息。
 */
import {Brain, BrainRegistry} from './brain.js';
import {TUNING} from './tuning.js';

/* ------------------------------------------------------------------ */
/* 好人阵营                                                            */
/* ------------------------------------------------------------------ */

/** 村民：跟着狼面投票。 */
class VillagerBrain extends Brain {
    static roleId = 'villager';

    actVote(ctx) {
        return this.voteForSuspect(ctx);
    }
}

/** 猎人：跟狼面投票；死时带走狼面最高的。 */
class HunterBrain extends Brain {
    static roleId = 'hunter';

    actVote(ctx) {
        return this.voteForSuspect(ctx);
    }

    onDeath(ctx) {
        const shots = ctx.options.filter(o => o.type === 'shoot');
        if (!shots.length) {
            return {type: 'none'};
        }
        shots.sort((a, b) => ctx.belief.scoreOf(b.target) - ctx.belief.scoreOf(a.target));
        // 偶尔沉住气不开枪，避免过于机械
        if (ctx.rng.next() < 0.12) {
            return {type: 'none'};
        }
        return shots[0];
    }
}

/** 预言家：优先验狼面最高且没验过的；投票跟狼面。 */
class SeerBrain extends Brain {
    static roleId = 'seer';

    actNight(ctx) {
        const checked = new Set((ctx.view.private.checks || []).map(c => c.seat));
        const options = ctx.options.filter(o => o.type === 'check' && !checked.has(o.target));
        if (!options.length) {
            return ctx.options[0];
        }
        options.sort((a, b) => ctx.belief.scoreOf(b.target) - ctx.belief.scoreOf(a.target));
        return options[0];
    }

    actVote(ctx) {
        return this.voteForSuspect(ctx);
    }

    /** 预言家必须上警：警徽的 1.5 票和警徽流对好人太关键了。 */
    actCampaign() {
        return {type: 'run'};
    }

    /** 真预言家：第一天必跳，之后每次有新验人结果就报。 */
    actClaim(ctx) {
        const none = ctx.options.find(o => o.type === 'none') || {type: 'none'};
        const checks = ctx.view.private.checks || [];
        if (!checks.length) {
            return none;
        }

        const latest = checks[checks.length - 1];
        const opt = ctx.options.find(
            o => o.type === 'claim' && o.roleId === 'seer'
                && o.target === latest.seat && o.result === latest.result
        );
        if (!opt) {
            return none;
        }

        // 同一条验人结果只报一次
        const reported = (ctx.view.events || []).some(
            e => e.type === 'claim' && e.seat === this.seat && e.roleId === 'seer'
                && e.target === latest.seat && e.result === latest.result
        );
        return reported ? none : opt;
    }
}
class WitchBrain extends Brain {
    static roleId = 'witch';

    actNight(ctx) {
        const options = ctx.options;
        const save = options.find(o => o.type === 'save');
        const none = options.find(o => o.type === 'none');
        const poisons = options.filter(o => o.type === 'poison');
        const victim = ctx.view.private.tonightVictim;

        if (save) {
            const isSelf = victim === this.seat;
            // 被刀的是起跳预言家 → 无论如何都救，预言家活着好人才有信息
            const saveSeer = this.isSeerClaimant(ctx, victim);
            let want;
            if (saveSeer) {
                want = true;
            } else if (isSelf) {
                want = ctx.view.round === 1 || ctx.persona.protectiveness > 0.6;
            } else if (ctx.view.round === 1) {
                // 首夜信息量为零，但「不救」等于白送狼队一个人头：
                // 大多数真女巫首夜会救，这里给一半，别每次都藏着。
                want = ctx.rng.next() < 0.5;
            } else {
                want = ctx.persona.protectiveness > 0.35 || ctx.belief.scoreOf(victim) < -3;
            }
            if (want) {
                return save;
            }
        }

        if (poisons.length) {
            // 预言家无争议地验出狼人 → 直接毒掉，这是好人最稳的一刀
            const claim = this.unopposedSeerClaim(ctx);
            if (claim && claim.result === '狼人') {
                const opt = poisons.find(o => o.target === claim.target);
                if (opt) {
                    return opt;
                }
            }

            const ranked = poisons
                .slice()
                .sort((a, b) => ctx.belief.scoreOf(b.target) - ctx.belief.scoreOf(a.target));
            if (ctx.belief.scoreOf(ranked[0].target) > 3) {
                return ranked[0];
            }
        }

        return none || options[options.length - 1];
    }

    actVote(ctx) {
        return this.voteForSuspect(ctx);
    }
}

/** 守卫：优先守「最像真预言家」的人，其次守自己，否则守最不像狼的人。 */
class GuardBrain extends Brain {
    static roleId = 'guard';

    actNight(ctx) {
        const options = ctx.options;
        if (!options.length) {
            return null;
        }

        // 守起跳预言家：狼队明晚必刀他
        const claimant = this.seerClaimant(ctx);
        const guardSeer = claimant != null
            ? options.find(o => o.target === claimant)
            : null;
        if (guardSeer && ctx.rng.next() < 0.6) {
            return guardSeer;
        }
        // 场上不止一个起跳预言家时，另一个也值得守
        const other = options.find(
            o => o.target !== claimant && this.isSeerClaimant(ctx, o.target)
        );
        if (other && ctx.rng.next() < 0.4) {
            return other;
        }

        const self = options.find(o => o.target === this.seat);
        if (self && ctx.rng.next() < 0.35) {
            return self;
        }

        return options
            .slice()
            .sort((a, b) => ctx.belief.scoreOf(a.target) - ctx.belief.scoreOf(b.target))[0];
    }

    actVote(ctx) {
        return this.voteForSuspect(ctx);
    }
}

/* ------------------------------------------------------------------ */
/* 狼人阵营                                                            */
/* ------------------------------------------------------------------ */

/**
 * 狼人：知道队友，刀「威胁最高」的好人，投票带节奏。
 * 威胁度用「被投次数」近似——场上最有存在感的人最可能是预言家。
 */
class WolfBrain extends Brain {
    static roleId = 'wolf';

    /** 存活的好人（狼面为负）。 */
    goodSeats(ctx) {
        return ctx.alive.filter(seat => ctx.belief.scoreOf(seat) < 0 && seat !== this.seat);
    }

    topThreat(ctx) {
        const good = this.goodSeats(ctx);
        if (!good.length) {
            return null;
        }
        return good
            .slice()
            .sort((a, b) => ctx.influence(b) - ctx.influence(a))[0];
    }

    actNight(ctx) {
        // 排除自己：狼人的自刀是策略而非默认行为
        const good = ctx.options.filter(o => o.target !== this.seat && ctx.belief.scoreOf(o.target) < 0);
        const pool = good.length ? good : ctx.options.filter(o => o.target !== this.seat);

        // 优先刀起跳预言家：狼人知道非队友的起跳者必是好人，刀掉他收益最大
        const claimant = pool.find(o => this.isSeerClaimant(ctx, o.target));
        if (claimant) {
            return claimant;
        }

        // 没有确定目标：别退化成「永远刀最小号」，一半按威胁度、一半随机
        const ranked = this.byInfluence(ctx, pool);
        // 场上还没有任何投票（首夜）时威胁度全是 0，此时排序等于按座位号——
        // 必须纯随机，否则每局都首刀 1 号。
        const informative = ranked.length > 0 && ctx.influence(ranked[0].target) > 0;
        if (!informative) {
            return pool[ctx.rng.int(pool.length)];
        }
        return ctx.rng.next() < 0.5 ? ranked[ctx.rng.int(ranked.length)] : ranked[0];
    }

    /**
     * 狼队「确定」的目标：非队友的预言家声明者。
     *
     * 狼人知道全部队友，所以一个不在队友名单里的起跳预言家必是好人
     * （真预言家，或帮他代跳的好人）——这是从「公开声明 + 自己的队友名单」
     * 推出来的，不是开天眼。这种目标才值得全队同投。
     */
    confirmedTarget(ctx) {
        return ctx.options.find(
            o => o.target != null && o.target !== this.seat
                && ctx.belief.scoreOf(o.target) < 0
                && (ctx.view.events || []).some(
                    e => e.type === 'claim' && e.roleId === 'seer' && e.seat === o.target
                )
        );
    }

    actVote(ctx) {
        const good = ctx.options.filter(
            o => o.target != null && o.target !== this.seat && ctx.belief.scoreOf(o.target) < 0
        );
        if (!good.length) {
            return {target: null};
        }

        const confirmed = this.confirmedTarget(ctx);
        if (confirmed) {
            return confirmed;
        }

        // 没有确定目标就各投各的：狼队之间并没有共享信息，硬凑到一个人身上不现实
        const ranked = this.byInfluence(ctx, good);
        return ctx.rng.next() < 0.5 ? ranked[ctx.rng.int(ranked.length)] : ranked[0];
    }

    /**
     * 上警竞选：狼人也想拿警徽（1.5 票 + 警徽流），够激进就上。
     * 真预言家必上警，所以「起跳预言家的人没上警」本身就是个信息——
     * 狼人悍跳时更该上警，否则一开口就露馅。
     */
    actCampaign(ctx) {
        const bold = ctx.persona.boldness;
        const chance = TUNING.runForSheriff + bold * 0.35;
        return ctx.rng.next() < chance ? {type: 'run'} : {type: 'none'};
    }

    /** 警长投票：优先把警徽弄到队友手里。 */
    actSheriffVote(ctx) {
        const options = ctx.options.filter(o => o.target != null);
        const mate = options.find(o => ctx.belief.scoreOf(o.target) > 0);
        if (mate) {
            return mate;
        }
        if (!options.length) {
            return {target: null};
        }
        options.sort((a, b) => ctx.belief.scoreOf(a.target) - ctx.belief.scoreOf(b.target));
        return options[0];
    }

    /** 传警徽：传给队友；没有队友就撕徽。 */
    actBadgeFlow(ctx) {
        const mate = ctx.options.find(
            o => o.type === 'pass' && ctx.belief.scoreOf(o.target) > 0
        );
        return mate || {type: 'destroy'};
    }

    /** 普通狼人：够激进、且场上确有高威胁好人时才自爆。 */
    actDay(ctx) {
        const none = ctx.options.find(o => o.type === 'none');
        const selfDestruct = ctx.options.find(o => o.type === 'selfDestruct');
        if (!selfDestruct) {
            return none || ctx.options[0];
        }
        if (!this.shouldSelfDestruct(ctx)) {
            return none || ctx.options[0];
        }
        return selfDestruct;
    }

    /** 自爆时机：两个窗口的激进程度不同，第二个窗口（听完发言）更敢跳。 */
    shouldSelfDestruct(ctx) {
        const threat = this.topThreat(ctx);
        if (threat == null || ctx.influence(threat) <= 0) {
            return false;
        }
        const early = ctx.view.stage === 'selfDestructEarly';
        return ctx.rng.next() < ctx.persona.boldness * (early ? 0.08 : 0.22);
    }

    /** 冒充预言家，诬告一个好人。 */
    fakeSeerClaim(ctx) {
        const good = ctx.alive.filter(s => s !== this.seat && ctx.belief.scoreOf(s) < 0);
        if (!good.length) {
            return null;
        }
        const target = good[ctx.rng.int(good.length)];
        return ctx.options.find(
            o => o.type === 'claim' && o.roleId === 'seer'
                && o.target === target && o.result === '狼人'
        ) || null;
    }

    /** 悍跳：够激进就冒充预言家，诬告一个好人；否则诈个神职身份混。 */
    actClaim(ctx) {
        const none = ctx.options.find(o => o.type === 'none') || {type: 'none'};

        // 一天最多一个狼悍跳：多个狼同时起跳只会把水搅浑，好人无从分辨
        const claimedThisRound = TUNING.oneBluffPerRound && (ctx.view.events || []).some(
            e => e.type === 'claim' && e.roleId === 'seer' && e.round === ctx.view.round
        );

        // 被查杀就必须反击：再不出声就等着被票出去
        if (this.isAccused(ctx) && !this.hasClaimed(ctx, 'seer') && !claimedThisRound
            && ctx.rng.next() < TUNING.accusedBluff) {
            const opt = this.fakeSeerClaim(ctx);
            if (opt) {
                return opt;
            }
            const bluff = this.bluffOther(ctx);
            if (bluff && bluff.type === 'claim') {
                return bluff;
            }
        }

        // 悍跳是「偶尔」的赌博：跳得越勤，好人越容易在 1v1 里按座位号选错边
        if (!claimedThisRound && !this.hasClaimed(ctx, 'seer')
            && ctx.rng.next() < ctx.persona.boldness * TUNING.wolfBluffSeer) {
            const opt = this.fakeSeerClaim(ctx);
            if (opt) {
                return opt;
            }
        }

        return ctx.rng.next() < TUNING.wolfBluffOther
            ? this.bluffOther(ctx)
            : (none || {type: 'none'});
    }
}

/** 白狼王：自爆必须带走一人，带走场上威胁最高的——队友共享视野，绝不打队友。 */
class WhiteWolfKingBrain extends WolfBrain {
    static roleId = 'whiteWolfKing';

    actDay(ctx) {
        const none = ctx.options.find(o => o.type === 'none');
        const options = ctx.options.filter(o => o.type === 'selfDestruct');
        if (!options.length) {
            return none || ctx.options[0];
        }
        if (!this.shouldSelfDestruct(ctx)) {
            return none || ctx.options[0];
        }

        const mates = this.teammates(ctx);
        const threat = this.topThreat(ctx);
        const target = threat != null && !mates.includes(threat)
            ? options.find(o => o.target === threat)
            : null;
        return target || none || ctx.options[0];
    }
}

/* ------------------------------------------------------------------ */
/* 注册                                                                */
/* ------------------------------------------------------------------ */

[
    VillagerBrain,
    HunterBrain,
    SeerBrain,
    WitchBrain,
    GuardBrain,
    WolfBrain,
    WhiteWolfKingBrain
].forEach(Cls => BrainRegistry.register(Cls.roleId, Cls));