/**
 * 座位「狼面」估计：log-odds 打分，分数越高越像狼人。
 *
 * 每次决策前从 view 全量重算（而不是增量维护），避免状态漂移、也保证同一份
 * 视图永远得到同一份判断，方便复现与调参。
 *
 * 证据来源：
 *   1. 自己的身份 —— 狼人知道队友（硬证据 ±HARD）；
 *   2. 自己的技能结果 —— 预言家的查验（硬证据）；
 *   3. 公开事件流 —— 死讯、放逐、自爆、开枪、投票（软证据，权重可调）。
 */
const HARD = 100;

/** 软证据权重，调参的入口。 */
export const WEIGHTS = {
    nightDeath: -4,
    exile: 3,
    selfDestruct: HARD,
    hunterShoot: -HARD,
    votedWithMajority: 0.6,
    votedAgainstMajority: -0.15,
    /** 起跳预言家：声明者本身偏好人，声明内容按狼面调整 */
    claimSeer: -8,
    /** 唱反调（与共识声明不一致）的声明者：略微加狼面 */
    claimDissent: 2,
    claimOther: -1,
    claimWolf: 6,
    claimGood: -6,
    /** 投票问责：投出去的人后来被证明是好人 → 投他的人加狼面 */
    votedOutGood: 1.5,
    /** 投票问责：投出去的人后来被证明是狼人 → 投他的人减狼面 */
    votedOutWolf: -1.5,
    /** 被公开踩（质疑）：压力测试本身不是证据，只给很弱的权重 */
    steppedOn: 0.2,
    /** 被踩之后不解释、反过来咬踩他的人：这才是真正的信号 */
    counterStep: 1.2
};

export class Belief {
    constructor() {
        /** @type {Map<number, number>} */
        this.scores = new Map();
    }

    update(view) {
        const scores = new Map();
        const add = (seat, delta) => {
            if (seat == null || Number.isNaN(seat)) {
                return;
            }
            scores.set(seat, (scores.get(seat) || 0) + delta);
        };

        // 谁在看这份视图——决定「我自己的偏好」，见 pickTarget()
        this._seat = view.seat;
        this._round = view.round;

        this._applySelf(view, add);
        this._applyPrivate(view, add);
        (view.events || []).forEach(e => this._applyEvent(e, add));

        // 起跳声明之前的行为分：对跳时用它决定「谁更像真预言家」，
        // 而不是按座位号/开口早晚——那等于抛硬币。
        this._preClaim = new Map(scores);

        this._applyClaims(view, add);
        this._applyVoteAccountability(view, add);
        this._applySpeechBehavior(view, add);

        this.scores = scores;
        return this;
    }

    /** 狼人知道自己的队友，也知道其余人必是好人。 */
    _applySelf(view, add) {
        if (view.camp !== 'wolf') {
            return;
        }
        const team = view.wolves || [];
        view.players.forEach(p => {
            if (!team.includes(p.seat)) {
                add(p.seat, -HARD);
            } else if (p.seat !== view.seat) {
                add(p.seat, HARD);
            }
        });
    }

    /** 预言家的查验结果是硬证据。 */
    _applyPrivate(view, add) {
        const checks = (view.private && view.private.checks) || [];
        checks.forEach(c => add(c.seat, c.result === '狼人' ? HARD : -HARD));
    }

    _applyEvent(event, add) {
        switch (event.type) {
            case 'deaths':
                // 夜里死的多半是好人；自刀存在，所以不是铁证
                event.seats.forEach(seat => add(seat, WEIGHTS.nightDeath));
                break;

            case 'exile':
                add(event.seat, WEIGHTS.exile);
                break;

            case 'selfDestruct':
                add(event.seat, WEIGHTS.selfDestruct);
                break;

            case 'hunterShoot':
                // 能开枪的必是猎人，一定是好人
                add(event.seat, WEIGHTS.hunterShoot);
                break;

            case 'badgeFlow':
                // 警徽流：警长死时公开的验人链，等价于公开的查验结果
                (event.checks || []).forEach(c => {
                    add(c.seat, c.result === '狼人' ? WEIGHTS.claimWolf : WEIGHTS.claimGood);
                });
                break;

            case 'votes':
                event.ballots.forEach(ballot => {
                    if (ballot.target == null) {
                        return;
                    }
                    const withMajority = ballot.target === event.exiled;
                    add(ballot.voter, withMajority
                        ? WEIGHTS.votedWithMajority
                        : WEIGHTS.votedAgainstMajority);
                });
                break;

            default:
                break;
        }
    }

    /**
     * 起跳声明：预言家的声明可能互相矛盾（真跳 + 悍跳 + 代跳）。
     * 不逐条累加，而是先选出「支持人数最多」的共识声明，只让共识生效；
     * 支持共识的声明者偏好人，唱反调的加狼面。
     */
    _applyClaims(view, add) {
        const claims = (view.events || []).filter(
            e => e.type === 'claim' && e.roleId === 'seer' && e.target != null
        );

        if (claims.length) {
            const best = this._consensusClaim(view);

            // 对跳时按「支持人数最多」的共识执行；1v1 平票则取最早的那条。
            // 好人靠这条共识把票集中到同一个目标上——没有它，好人票一分散，
            // 狼队三票同投就必然带走一个好人。
            const target = best.target;
            const result = best.result;
            const weight = result === '狼人' ? WEIGHTS.claimWolf : WEIGHTS.claimGood;
            add(target, weight * best.size);

            claims.forEach(c => {
                const agrees = c.target === target && c.result === result;
                add(c.seat, agrees ? WEIGHTS.claimSeer : WEIGHTS.claimDissent);
            });
        }

        // 非预言家声明（诈身份）：声明者略微偏好人
        (view.events || [])
            .filter(e => e.type === 'claim' && e.roleId !== 'seer')
            .forEach(e => add(e.seat, WEIGHTS.claimOther));
    }

    /**
     * 共识声明：支持人数最多的一组。
     *
     * 平票时**不再按「最早开口」**——那等于抛硬币，而悍跳的狼往往座位号更小、
     * 抢跳更快。改成按声明者在声明之前的行为分排序，狼面低的那个更像真预言家。
     * 这样和 seerClaimant() 的口径一致（守卫/女巫保的是同一个人）。
     */
    _consensusClaim(view) {
        const groups = new Map();
        (view.events || [])
            .filter(e => e.type === 'claim' && e.roleId === 'seer' && e.target != null)
            .forEach(c => {
                const key = `${c.target}:${c.result}`;
                if (!groups.has(key)) {
                    groups.set(key, []);
                }
                groups.get(key).push(c);
            });

        const pre = this._preClaim || new Map();
        const scoreOf = seat => pre.get(seat) || 0;

        let best = null;
        groups.forEach(group => {
            if (!best
                || group.length > best.length
                || (group.length === best.length && scoreOf(group[0].seat) < scoreOf(best[0].seat))) {
                best = group;
            }
        });
        if (!best) {
            return null;
        }
        return {target: best[0].target, result: best[0].result, size: best.length};
    }

    /**
     * 投票问责：每个人都要为自己的投票负责。
     *
     * 投出去的人后来被公开证明是好人 → 投他的人是「带节奏的」，加狼面；
     * 被证明是狼人 → 投他的人判断正确，减狼面。
     *
     * 「后来被证明」只认公开信息：共识预言家声明、警徽流。悍跳的声明不算
     * ——它本身可能就是假的，拿它当证据会变成循环论证。
     */
    _applyVoteAccountability(view, add) {
        const revealed = this._revealedAlignments(view);
        if (!revealed.size) {
            return;
        }
        (view.events || [])
            .filter(e => e.type === 'votes' && e.exiled != null)
            .forEach(e => {
                const align = revealed.get(e.exiled);
                if (!align) {
                    return;
                }
                e.ballots.forEach(ballot => {
                    if (ballot.target !== e.exiled || ballot.voter == null) {
                        return;
                    }
                    add(ballot.voter, align === 'good'
                        ? WEIGHTS.votedOutGood
                        : WEIGHTS.votedOutWolf);
                });
            });
    }

    /** 公开信息里已经「翻出来」的身份：共识声明 + 警徽流。 */
    _revealedAlignments(view) {
        const map = new Map();
        const claim = this._consensusClaim(view);
        if (claim) {
            map.set(claim.target, claim.result === '狼人' ? 'wolf' : 'good');
        }
        (view.events || [])
            .filter(e => e.type === 'badgeFlow')
            .forEach(e => (e.checks || []).forEach(c => {
                map.set(c.seat, c.result === '狼人' ? 'wolf' : 'good');
            }));
        return map;
    }

    /**
     * 发言里的行为信号：踩人与反应。
     *
     * 「踩人」本身不是证据——好人也会被踩。真正的信号是**被踩之后的反应**：
     * 不解释、反过来咬踩自己的人，是狼人转移火力的典型动作。
     * 所以 steppedOn 只给很弱的权重，counterStep 才是主要信号。
     */
    _applySpeechBehavior(view, add) {
        const speeches = (view.events || []).filter(e => e.type === 'speech');
        if (!speeches.length) {
            return;
        }

        const stepsOn = e => (e.stance && Array.isArray(e.stance.steps_on)) ? e.stance.steps_on : [];

        // 谁踩过我，以及最早是什么时候被踩的
        const steppedBy = new Map();
        const steppedAt = new Map();
        speeches.forEach(e => stepsOn(e).forEach(target => {
            if (!steppedBy.has(target)) {
                steppedBy.set(target, new Set());
            }
            steppedBy.get(target).add(e.seat);
            const prev = steppedAt.get(target);
            if (prev == null || e.round < prev) {
                steppedAt.set(target, e.round);
            }
        }));

        speeches.forEach(e => {
            stepsOn(e).forEach(target => add(target, WEIGHTS.steppedOn));

            // 反咬：我踩的人，正是之前踩过我的人
            const at = steppedAt.get(e.seat);
            if (at == null || e.round < at) {
                return;
            }
            const mySteppers = steppedBy.get(e.seat);
            if (mySteppers && stepsOn(e).some(target => mySteppers.has(target))) {
                add(e.seat, WEIGHTS.counterStep);
            }
        });
    }

    scoreOf(seat) {
        return this.scores.get(seat) || 0;
    }

    isWolf(seat) {
        return this.scoreOf(seat) > 0;
    }

    /** 存活座位按狼面从高到低排序。 */
    rank(aliveSeats) {
        return aliveSeats.slice().sort((a, b) => this.scoreOf(b) - this.scoreOf(a));
    }

    /**
     * 我这一轮真正会投 / 会点的人。
     *
     * 不能永远取狼面第一名——那样全场九个人说的是同一句话、投的是同一个人，
     * 那不是「各有想法」，是复读机。所以按「座位 + 轮次」稳定地偏一位：
     * 大多数时候跟第一名，少数人退到第二、第三名。
     *
     * 稳定性是关键：大脑投票和模板发言都调它，两边才会说「投 3 号」就真的投 3 号。
     */
    pickTarget(aliveSeats) {
        const ranked = this.rank(aliveSeats);
        if (ranked.length <= 1) {
            return ranked.length ? ranked[0] : null;
        }
        const h = ((this._seat || 0) * 31 + (this._round || 0) * 17) % 100;
        let idx = 0;
        if (h < 22) {
            idx = 1;
        } else if (h < 32 && ranked.length > 2) {
            idx = 2;
        }
        return ranked[idx];
    }
}