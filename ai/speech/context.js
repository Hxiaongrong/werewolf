/**
 * 发言上下文：把「这个座位此刻能看到的东西」整理成一份干净的快照。
 *
 * 硬约束（RULES.md 第 7 节 / SPEECH.md 第 1 节）：
 *   - 只包含 view 里本来就有的字段，绝不额外拼装别人的私有信息；
 *   - 公开时间线只从 events 里筛「公开」类型，私有类型（如别人的 checks）根本不在 view 里。
 */
const PUBLIC_EVENT_TYPES = new Set([
    'nightStart', 'deaths', 'claim', 'votes', 'sheriffVotes', 'selfDestruct',
    'hunterShoot', 'badge', 'badgeFlow', 'speech', 'withdraw',
    'campaign', 'campaignList'
]);

export class SpeechContext {
    constructor(view, pending) {
        this.view = view;
        this.pending = pending;
        this.seat = pending.seat;
        this.round = view.round;
        this.alive = view.aliveSeats;
    }

    /** 我自己这一轮的私有信息（可以说，也可以不说）。 */
    get privateInfo() {
        return this.view.private || {};
    }

    /** 我上一轮的发言（如果有）。 */
    get lastSpeech() {
        const mine = (this.view.events || []).filter(
            e => e.type === 'speech' && e.seat === this.seat
        );
        return mine.length ? mine[mine.length - 1] : null;
    }

    /** 我上一轮的投票（如果有）。 */
    get lastVote() {
        const mine = (this.view.events || []).filter(
            e => e.type === 'votes' && (e.ballots || []).some(b => b.voter === this.seat)
        );
        if (!mine.length) {
            return null;
        }
        const last = mine[mine.length - 1];
        const ballot = last.ballots.find(b => b.voter === this.seat);
        return {round: last.round, target: ballot.target, exiled: last.exiled};
    }

    /** 公开时间线，按时间排序，只保留公开类型。 */
    get timeline() {
        return (this.view.events || [])
            .filter(e => PUBLIC_EVENT_TYPES.has(e.type))
            .map(e => ({...e}));
    }

    /** 公开起跳声明（预言家）。 */
    get claims() {
        return this.timeline.filter(e => e.type === 'claim' && e.roleId === 'seer');
    }

    /** 公开查杀我的人。 */
    get accuser() {
        const claim = this.claims.find(
            e => e.target === this.seat && e.result === '狼人'
        );
        return claim ? claim.seat : null;
    }

    /** 本局我是否已经发过言（上警发言不算，那是竞选不是正式发言）。 */
    get hasSpoken() {
        return (this.view.events || []).some(
            e => e.type === 'speech' && e.seat === this.seat && e.stage !== 'campaignSpeech'
        );
    }

    /** 当前是不是上警竞选里的发言（参选人依次表态）。 */
    get isCampaignSpeech() {
        return this.pending.stage === 'campaignSpeech';
    }

    /**
     * 我的队友（含身份），只有狼阵营拿得到。
     * 白狼王也是队友——普通狼必须知道谁是白狼王，发言时不能把他卖了。
     */
    get teammates() {
        return (this.view.wolfTeam || []).filter(m => m.seat !== this.seat);
    }
}