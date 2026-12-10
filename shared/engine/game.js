/**
 * 狼人杀规则引擎：只维护状态、校验合法性、推进流程，不接触 DOM。
 * 规则依据见 RULES.md。
 *
 * 用法（Driver 视角）：
 *   const game = new WerewolfGame({preset: '9-standard', seed: 1});
 *   while (game.pending()) {
 *       const p = game.pending();               // {seat, kind, roleId, options}
 *       const intent = choose(p, game);         // 人类 / AI 决策
 *       const r = game.act(p.seat, intent);     // {ok} | {ok:false, reason}
 *   }
 *
 * 所有对外方法都返回 {ok, reason?}，不抛异常（构造参数错误除外）。
 */
import {Rng} from '../core/rng.js';
import {RoleRegistry} from '../core/roles.js';
import {PRESETS} from '../core/presets.js';

const DEFAULT_CONFIG = {
    /** 首夜女巫能否自救 */
    allowSelfSaveFirstNight: true,
    /** 狼人能否自刀 */
    allowWolfSelfKnife: true,
    /** 平票处理：'none' 无人出局 | 'revote' 加时再投 */
    tieRule: 'none',
    /** 遗言开关 */
    lastWords: true,
    /** 警长竞选 / 警徽流 */
    sheriff: true,
    /** 胜利条件：'city' 屠城 | 'edge' 屠边 */
    drawRule: 'city'
};

/** 两个意图是否等价（用于校验提交内容是否在合法选项里）。 */
function sameIntent(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

export class WerewolfGame {
    constructor({preset = '9-standard', players = null, seed = Date.now(), config = {}, humanSeat = null} = {}) {
        const def = typeof preset === 'string' ? PRESETS[preset] : preset;
        if (!def) {
            throw new Error(`[WerewolfGame] 未知预设: ${preset}`);
        }

        this.preset = def;
        /** 人类坐几号（null = 默认 1 号）；只有他能收到「轮到你」的提示 */
        this.humanSeat = humanSeat;
        // 胜利条件由预设决定（9 人局屠城、12 人局屠边），config 可覆盖
        this.config = {
            ...DEFAULT_CONFIG,
            drawRule: def.drawRule || DEFAULT_CONFIG.drawRule,
            ...config
        };
        this.seed = seed;
        this.rng = new Rng(seed);

        this.log = [];
        this.events = [];
        this.winner = null;
        this.round = 0;
        this.phase = 'idle';

        this._pending = null;
        this._nightPlan = [];
        this._nightIndex = 0;
        this._submissions = new Map();
        this._dayStage = null;
        this._votes = new Map();
        this._deathQueue = [];
        // 第一天夜里死的猎人要等警长选完才开枪，先把死亡技能压住
        this._deathHold = false;
        // 首夜被刀的人先不算死：让他上警、发言、投票，警长选完再结算
        this._pendingDeaths = [];
        this._nightDeathCauses = new Map();
        this._nightDeaths = [];
        this._deathCauses = new Map();
        this._selfDestructed = new Set();
        this._claims = new Set();

        // 发言阶段（RULES.md 4.2 第 5 步）
        this._speeches = new Set();
        this._speechOrder = [];
        this._speechIndex = 0;

        // 警长 / 警徽
        this.sheriff = null;
        this._candidates = new Set();
        this._asked = new Set();
        this._sheriffVotes = new Map();
        this._withdrawn = new Set();
        this._badgeQueue = [];
        /** 上警竞选里已经发过言的参选人 */
        this._campaignSpoken = new Set();

        this._nightVictim = null;
        this._guardTarget = null;
        this._saveTarget = null;
        this._poisonTarget = null;

        this.players = this._createPlayers(def, players, humanSeat);
        this._bindRoles();

        this._startNight();
        this._pump();
    }

    /* ---------------------------------------------------------------- */
    /* 构造                                                              */
    /* ---------------------------------------------------------------- */

    _createPlayers(def, players, humanSeat = null) {
        const seats = def.seats;
        let list;

        if (players) {
            if (players.length !== seats) {
                throw new Error(`[WerewolfGame] 预设 ${def.id} 需要 ${seats} 名玩家，收到 ${players.length}`);
            }
            list = players.map((p, i) => ({
                seat: i + 1,
                name: p.name == null ? `${i + 1} 号` : p.name,
                isHuman: Boolean(p.isHuman),
                roleId: p.roleId || null
            }));
        } else {
            list = Array.from({length: seats}, (_, i) => ({
                seat: i + 1,
                name: `${i + 1} 号`,
                isHuman: humanSeat != null ? i + 1 === humanSeat : i === 0,
                roleId: null
            }));
        }

        // 角色池：预设展开成 id 列表
        const pool = [];
        def.roles.forEach(entry => {
            for (let i = 0; i < entry.n; i++) {
                pool.push(entry.id);
            }
        });
        if (pool.length !== seats) {
            throw new Error(`[WerewolfGame] 预设 ${def.id} 角色总数 ${pool.length} 与座位数 ${seats} 不一致`);
        }

        // 显式指定的角色先从池里扣掉
        const rest = pool.slice();
        list.forEach(p => {
            if (!p.roleId) {
                return;
            }
            const idx = rest.indexOf(p.roleId);
            if (idx < 0) {
                throw new Error(`[WerewolfGame] 预设 ${def.id} 不含角色 ${p.roleId}`);
            }
            rest.splice(idx, 1);
        });

        // 剩下的随机分配
        const shuffled = this.rng.shuffle(rest);
        let cursor = 0;
        list.forEach(p => {
            if (!p.roleId) {
                p.roleId = shuffled[cursor++];
            }
        });

        return list.map(p => ({...p, alive: true, role: null}));
    }

    _bindRoles() {
        this.players.forEach(p => {
            const Cls = RoleRegistry.get(p.roleId);
            if (!Cls) {
                throw new Error(`[WerewolfGame] 未注册的角色: ${p.roleId}`);
            }
            p.role = new Cls(p);
        });
    }

    /* ---------------------------------------------------------------- */
    /* 基础查询                                                          */
    /* ---------------------------------------------------------------- */

    player(seat) {
        return this.players[seat - 1] || null;
    }

    isAlive(seat) {
        const p = this.player(seat);
        return Boolean(p && p.alive);
    }

    aliveSeats() {
        return this.players.filter(p => p.alive).map(p => p.seat);
    }

    campOf(seat) {
        const p = this.player(seat);
        return p ? p.role.constructor.camp : null;
    }

    roleOf(seat) {
        const p = this.player(seat);
        return p ? p.roleId : null;
    }

    /** 当前等待决策的快照，null 表示流程已结束或正在自动推进。 */
    pending() {
        return this._pending;
    }

    /** 该座位的可见视图，严格按 RULES.md 第 7 节隔离信息。 */
    viewFor(seat) {
        const p = this.player(seat);
        if (!p) {
            return null;
        }
        const cls = p.role.constructor;
        const view = {
            seat,
            name: p.name,
            isHuman: p.isHuman,
            alive: p.alive,
            roleId: cls.id,
            roleName: cls.name,
            camp: cls.camp,
            round: this.round,
            phase: this.phase,
            stage: this._dayStage,
            winner: this.winner,
            sheriff: this.sheriff,
            aliveSeats: this.aliveSeats(),
            canSelfDestruct: this.canSelfDestructNow(seat),
            selfDestructTakesTarget: cls.selfDestructTakesTarget === true,
            players: this.players.map(x => ({seat: x.seat, name: x.name, alive: x.alive})),
            log: this.log.slice(),
            events: this.events.slice(),
            private: p.role.privateView(),
            // 板子构成是开局就公开的（谁上警、有几个狼大家都知道），
            // 给模型一份，免得它凭空跳一个本局不存在的身份
            preset: {
                id: this.preset.id,
                name: this.preset.name,
                seats: this.preset.seats,
                drawRule: this.preset.drawRule,
                roles: this.preset.roles.map(r => {
                    const cls = RoleRegistry.get(r.id);
                    return {id: r.id, name: cls ? cls.name : r.id, n: r.n};
                })
            }
        };
        if (cls.camp === 'wolf') {
            // 狼队共享队友身份：白狼王也是队友，普通狼必须知道谁是白狼王
            const team = this.players.filter(x => x.role.constructor.camp === 'wolf');
            view.wolves = team.map(x => x.seat);
            view.wolfTeam = team.map(x => ({
                seat: x.seat,
                roleId: x.roleId,
                roleName: x.role.constructor.name,
                alive: x.alive
            }));
        }
        return view;
    }

    _addLog(text, kind) {
        this.log.push({round: this.round, text, kind: kind || 'info'});
    }

    /** 结构化公开事件，供 AI 推理使用（见 ai/belief.js）。 */
    _addEvent(event) {
        this.events.push({round: this.round, ...event});
    }

    /* ---------------------------------------------------------------- */
    /* 对外行动入口                                                      */
    /* ---------------------------------------------------------------- */

    act(seat, intent) {
        const pending = this._pending;
        if (!pending) {
            return {ok: false, reason: '当前没有待决策'};
        }
        if (pending.seat !== seat) {
            return {ok: false, reason: `现在轮到 ${pending.seat} 号行动`};
        }
        // 发言是自由文本，不在固定选项里——只校验形状。
        // 上警发言额外允许「退警」：后面的人听完前面的，可以放手把警徽让出去。
        if (pending.kind === 'speech') {
            if (intent && intent.type === 'withdraw') {
                if (pending.stage !== 'campaignSpeech') {
                    return {ok: false, reason: '只有上警发言阶段可以退警'};
                }
            } else if (!intent || typeof intent.speech !== 'string' || !intent.speech.trim()) {
                return {ok: false, reason: '发言内容不能为空'};
            }
        } else if (!pending.options.some(o => sameIntent(o, intent))) {
            return {ok: false, reason: '非法行动：不在可选范围内'};
        }

        this._pending = null;
        this._record(pending, intent);
        this._pump();
        return {ok: true};
    }

    _record(pending, intent) {
        switch (pending.kind) {
            case 'night':
                this._submissions.set(pending.seat, intent);
                break;
            case 'vote':
                this._votes.set(pending.seat, intent.target);
                break;
            case 'dayAbility':
                this._applySelfDestruct(pending.seat, intent);
                break;
            case 'claim':
                this._claims.add(pending.seat);
                this._applyClaim(pending.seat, intent);
                break;
            case 'campaign':
                // 逐条记「X 号参选」刷屏，等全部问完统一写一行（见 _logCampaignChoices）
                if (intent.type === 'run') {
                    this._candidates.add(pending.seat);
                }
                this._addEvent({type: 'campaign', seat: pending.seat, run: intent.type === 'run'});
                break;
            case 'sheriffVote':
                this._sheriffVotes.set(pending.seat, intent.target);
                break;
            case 'badgeFlow':
                this._applyBadgeFlow(pending.seat, intent);
                break;
            case 'deathAbility':
                this._applyDeathAbility(pending.seat, intent);
                break;
            case 'speech':
                this._applySpeech(pending, intent);
                break;
            default:
                break;
        }
    }

    /* ---------------------------------------------------------------- */
    /* 主循环                                                            */
    /* ---------------------------------------------------------------- */

    _pump() {
        for (let i = 0; i < 100000; i++) {
            this._checkWin();
            if (this.winner) {
                this.phase = 'over';
                this._pending = null;
                return;
            }
            if (this._pending) {
                return;
            }
            if (this._badgeQueue.length) {
                this._pumpBadge();
                continue;
            }
            if (this._deathQueue.length && !this._deathHold) {
                this._pumpDeath();
                continue;
            }
            if (this.phase === 'night') {
                this._pumpNight();
                continue;
            }
            if (this.phase === 'day') {
                this._pumpDay();
                continue;
            }
            return;
        }
        throw new Error('[WerewolfGame] 流程推进超过 10 万步，疑似死循环');
    }

    /* ---------------------------------------------------------------- */
    /* 夜晚                                                              */
    /* ---------------------------------------------------------------- */

    _startNight() {
        // 白天被自爆打断时也要把压着的死亡技能放出来，不能让它凭空消失
        this._deathHold = false;
        this.round += 1;
        this.phase = 'night';
        this._nightIndex = 0;
        this._submissions.clear();
        this._nightDeaths = [];
        this._nightDeathCauses = new Map();
        this._pendingDeaths = [];
        this._deathsAnnounced = false;
        this._nightVictim = null;
        this._guardTarget = null;
        this._saveTarget = null;
        this._poisonTarget = null;
        this._nightPlan = this._buildNightPlan();
        this._selfDestructed.clear();
        this._claims.clear();
        if (this.round === 1) {
            this._candidates.clear();
            this._asked.clear();
            this._sheriffVotes.clear();
            this._withdrawn.clear();
        }
        this._addLog(`第 ${this.round} 夜`, 'phase');
        this._addEvent({type: 'nightStart'});
    }

    /** 按 nightOrder 分组生成夜晚步骤，同 order 同 group 的角色合并为一步。 */
    _buildNightPlan() {
        const groups = new Map();
        this.players.forEach(p => {
            const cls = p.role.constructor;
            if (cls.nightOrder == null || !p.alive) {
                return;
            }
            const key = `${cls.nightOrder}:${cls.nightGroup}`;
            if (!groups.has(key)) {
                groups.set(key, {order: cls.nightOrder, group: cls.nightGroup, seats: []});
            }
            groups.get(key).seats.push(p.seat);
        });

        return [...groups.values()]
            .sort((a, b) => a.order - b.order)
            .map(g => ({...g, seats: g.seats.filter(s => this.isAlive(s))}))
            .filter(g => g.seats.length > 0);
    }

    _pumpNight() {
        if (this._nightIndex >= this._nightPlan.length) {
            this._resolveNight();
            return;
        }

        const step = this._nightPlan[this._nightIndex];
        const seat = step.seats.find(s => !this._submissions.has(s));

        if (seat !== undefined) {
            const p = this.player(seat);
            this._pending = {
                kind: 'night',
                seat,
                roleId: p.roleId,
                stepId: step.group,
                options: this._nightOptions(p)
            };
            return;
        }

        this._applyNightStep(step);
        this._nightIndex += 1;
        this._submissions.clear();
    }

    _nightOptions(p) {
        return p.role.legalNightTargets(this._ctx(p));
    }

    _applyNightStep(step) {
        if (step.group === 'wolfTeam') {
            this._nightVictim = this._resolveWolfTarget(step);
            // 狼刀结果在女巫行动前就要可见
            this.players.forEach(p => {
                if (p.role.constructor.nightGroup === 'witch') {
                    p.role.tonightVictim = this._nightVictim;
                }
            });
            return;
        }

        const seat = step.seats[0];
        const p = this.player(seat);
        const intent = this._submissions.get(seat);
        if (!intent) {
            return;
        }

        if (step.group === 'guard') {
            p.role.lastGuard = intent.target;
            this._guardTarget = intent.target;
            return;
        }

        if (step.group === 'witch') {
            if (intent.type === 'save') {
                p.role.potions.save = false;
                this._saveTarget = this._nightVictim;
            } else if (intent.type === 'poison') {
                p.role.potions.poison = false;
                this._poisonTarget = intent.target;
            }
            return;
        }

        if (step.group === 'seer') {
            const target = intent.target;
            const result = this.campOf(target) === 'wolf' ? '狼人' : '好人';
            p.role.checks.set(target, result);
        }
    }

    /** 狼队目标：人类是狼人则听人类；否则多数决，平票取最早提交者。 */
    _resolveWolfTarget(step) {
        const entries = [...this._submissions.entries()].filter(([seat]) => step.seats.includes(seat));
        if (!entries.length) {
            return null;
        }

        const human = entries.find(([seat]) => this.player(seat).isHuman);
        if (human) {
            return human[1].target;
        }

        const counts = new Map();
        entries.forEach(([, intent]) => {
            counts.set(intent.target, (counts.get(intent.target) || 0) + 1);
        });

        let best = null;
        let bestCount = -1;
        entries.forEach(([, intent]) => {
            const n = counts.get(intent.target);
            if (n > bestCount) {
                bestCount = n;
                best = intent.target;
            }
        });
        return best;
    }

    /** 夜晚结算，见 RULES.md 5.2。 */
    _resolveNight() {
        const K = this._nightVictim;
        const g = this._guardTarget;
        const s = this._saveTarget;
        const p = this._poisonTarget;

        const deaths = [];

        if (K != null) {
            const guarded = g === K;
            const saved = s === K;
            if (guarded && saved) {
                deaths.push(K); // 同守同救，仍死亡
            } else if (!guarded && !saved) {
                deaths.push(K);
            }
        }
        if (p != null) {
            deaths.push(p); // 毒药无视守卫
        }

        this._nightDeaths = [...new Set(deaths)];
        this._nightDeathCauses = new Map(
            this._nightDeaths.map(seat => [seat, seat === p ? 'poison' : 'kill'])
        );

        // 死讯不在这里公布——警长选完之后才说（见 _announceDeaths）。
        // 首夜死的人也一样：先让他活着上警、发言、投票，警长选完再真死。
        // 否则他一死就什么都干不了，「昨晚谁死了」也失去了悬念。
        this._deathHold = this.config.sheriff && this.round === 1;
        this._pendingDeaths = this._deathHold
            ? this._nightDeaths.map(seat => ({seat, cause: this._nightDeathCauses.get(seat)}))
            : [];
        if (!this._deathHold) {
            this._nightDeaths.forEach(
                seat => this._kill(seat, this._nightDeathCauses.get(seat), null, true)
            );
        }

        this.phase = 'day';
        this._dayStage = 'reveal';
        this._addLog(`第 ${this.round} 天`, 'phase');
    }

    /**
     * 公布昨晚死讯：警长选出来之后。
     * 之前是天一擦亮就报，玩家还没看到谁上警、警徽归谁，信息顺序是乱的。
     */
    _announceDeaths() {
        if (this._deathsAnnounced) {
            return;
        }
        this._deathsAnnounced = true;
        this._addLog(
            this._nightDeaths.length
                ? `昨晚死亡：${this._nightDeaths.join('、')} 号`
                : '昨晚是平安夜',
            'death'
        );
        this._addEvent({
            type: 'deaths',
            seats: this._nightDeaths.slice(),
            causes: this._nightDeaths.map(seat => ({
                seat,
                cause: this._nightDeathCauses.get(seat) || this._deathCauses.get(seat) || 'kill'
            }))
        });
    }

    /** 首夜压着的死亡在这里结算：警长选完、死讯公布之后。 */
    _applyPendingDeaths() {
        if (!this._pendingDeaths.length) {
            return;
        }
        const list = this._pendingDeaths;
        this._pendingDeaths = [];
        list.forEach(({seat, cause}) => this._kill(seat, cause, null, true));
    }

    /* ---------------------------------------------------------------- */
    /* 白天                                                              */
    /* ---------------------------------------------------------------- */

    _pumpDay() {
        switch (this._dayStage) {
            case 'reveal':
                this._dayStage = 'selfDestructEarly';
                return;

            case 'selfDestructEarly':
                this._pumpSelfDestruct('lastWords');
                return;

            case 'lastWords':
                if (this.config.sheriff && this.round === 1) {
                    this._dayStage = 'campaign';
                } else {
                    this._startSpeech();
                }
                return;

            case 'campaign': {
                const seat = this.aliveSeats().find(s => !this._candidates.has(s) && !this._asked.has(s));
                if (seat !== undefined) {
                    this._asked.add(seat);
                    this._pending = {
                        kind: 'campaign',
                        seat,
                        roleId: this.player(seat).roleId,
                        options: [{type: 'run'}, {type: 'none'}]
                    };
                    return;
                }
                this._logCampaignChoices();

                // 没人参选就不用往下走了
                if (!this._candidates.size) {
                    this._logCampaignList();
                    this._startSpeech();
                    return;
                }
                this._startCampaignSpeech();
                return;
            }

            case 'campaignSpeech': {
                const seat = this._candidateSeats().find(s => !this._campaignSpoken.has(s));
                if (seat !== undefined) {
                    this._pending = {
                        kind: 'speech',
                        seat,
                        roleId: this.player(seat).roleId,
                        stage: 'campaignSpeech',
                        options: [{type: 'speech'}, {type: 'withdraw'}]
                    };
                    return;
                }
                // 全都退警了就没人可投，直接进正式发言
                if (!this._candidateSeats().length) {
                    this._logCampaignList();
                    this._startSpeech();
                    return;
                }
                this._logCampaignList();
                this._dayStage = 'sheriffVote';
                return;
            }

            case 'sheriffVote': {
                // 只有警下的玩家（没参选的）能投票，参选人不参与
                const seat = this._sheriffVoters().find(s => !this._sheriffVotes.has(s));
                if (seat !== undefined) {
                    this._pending = {
                        kind: 'sheriffVote',
                        seat,
                        roleId: this.player(seat).roleId,
                        options: this._sheriffVoteOptions(seat)
                    };
                    return;
                }
                this._resolveSheriffVote();
                return;
            }

            case 'speech': {
                if (this._speechIndex >= this._speechOrder.length) {
                    // 进入第二个自爆窗口，允许狼人改变主意
                    this._selfDestructed.clear();
                    this._dayStage = 'claim';
                    return;
                }
                const seat = this._speechOrder[this._speechIndex];
                this._pending = {
                    kind: 'speech',
                    seat,
                    roleId: this.player(seat).roleId,
                    options: [{type: 'speech'}]
                };
                return;
            }

            case 'claim': {
                const seat = this.aliveSeats().find(s => !this._claims.has(s));
                if (seat !== undefined) {
                    this._pending = {
                        kind: 'claim',
                        seat,
                        roleId: this.player(seat).roleId,
                        options: this._claimOptions(this.player(seat))
                    };
                    return;
                }
                this._dayStage = 'selfDestruct';
                return;
            }

            case 'selfDestruct':
                this._pumpSelfDestruct('vote');
                return;

            case 'vote': {
                const seat = this.aliveSeats().find(s => !this._votes.has(s));
                if (seat !== undefined) {
                    this._pending = {
                        kind: 'vote',
                        seat,
                        roleId: this.player(seat).roleId,
                        options: this._voteOptions()
                    };
                    return;
                }
                this._resolveVote();
                return;
            }

            case 'exile':
                this._dayStage = 'done';
                return;

            case 'done':
                this._startNight();
                return;

            default:
                this._dayStage = 'reveal';
                return;
        }
    }

    /** 自爆窗口：逐个询问还能自爆的狼人；全部放弃后进入 nextStage。 */
    _pumpSelfDestruct(nextStage) {
        const seat = this._nextSelfDestructor();
        if (seat === undefined) {
            if (nextStage === 'vote') {
                this._votes.clear();
            }
            this._dayStage = nextStage;
            return;
        }
        const p = this.player(seat);
        this._pending = {
            kind: 'dayAbility',
            seat,
            roleId: p.roleId,
            options: p.role.legalDayTargets(this._ctx(p))
        };
    }

    _nextSelfDestructor() {
        return this.aliveSeats().find(seat => {
            const p = this.player(seat);
            const cls = p.role.constructor;
            // 真人玩家不弹「自爆/放弃」的选择题——他随时可以用界面上的自爆按钮。
            // 只有明确指定了 humanSeat 才算「有真人」，否则（AI 对战 / 批量模拟）
            // 1 号照样要走自爆判定，保持和以前一致的行为。
            const isHumanPlayer = this.humanSeat != null && p.isHuman;
            return cls.canSelfDestruct && !isHumanPlayer && !this._selfDestructed.has(seat);
        });
    }

    /** 这个座位现在能不能自爆：白天任意时刻都行。 */
    canSelfDestructNow(seat) {
        if (this.phase !== 'day' || this.winner) {
            return false;
        }
        const p = this.player(seat);
        if (!p || !p.alive) {
            return false;
        }
        return p.role.constructor.canSelfDestruct && !this._selfDestructed.has(seat);
    }

    /**
     * 白天任意时刻自爆。人类走这个入口，AI 走 dayAbility 那个 pending。
     * 自爆会立刻结束本白天，所以丢掉别人的待决策是安全的——那些决策已经没有意义了。
     * @param {number} seat
     * @param {number|null} target 白狼王必须带走一人
     */
    selfDestruct(seat, target = null) {
        if (!this.canSelfDestructNow(seat)) {
            return {ok: false, reason: '现在不能自爆'};
        }
        const cls = this.player(seat).role.constructor;
        if (cls.selfDestructTakesTarget) {
            if (target == null || !this.aliveSeats().includes(target)) {
                return {ok: false, reason: '白狼王自爆必须带走一名存活玩家'};
            }
            if (target === seat) {
                return {ok: false, reason: '不能带走自己'};
            }
            if (this.campOf(target) === 'wolf') {
                return {ok: false, reason: '不能带走队友'};
            }
        }

        this._pending = null;
        this._applySelfDestruct(
            seat,
            cls.selfDestructTakesTarget ? {type: 'selfDestruct', target} : {type: 'selfDestruct'}
        );
        this._pump();
        return {ok: true};
    }

    /** 参选人（按座位号升序）。 */
    _candidateSeats() {
        return this.aliveSeats().filter(seat => this._candidates.has(seat));
    }

    /**
     * 警下玩家：没参选的存活玩家，只有他们能投警长。
     * 退警（放手）的人既不是参选人也不是警下——他已经放弃这一局警徽，
     * 不能再投票，否则「退警」就成了白拿一票的免费选项。
     */
    _sheriffVoters() {
        return this.aliveSeats().filter(
            seat => !this._candidates.has(seat) && !this._withdrawn.has(seat)
        );
    }

    /** 参选人依次上警发言。 */
    _startCampaignSpeech() {
        this._campaignSpoken = new Set();
        this._dayStage = 'campaignSpeech';
    }

    /**
     * 参选情况：全部问完后写一行「参选：4、5 号；放弃：1、2 号」。
     * 逐条记「X 号参选警长」十几行刷屏，根本看不出全场格局。
     */
    _logCampaignChoices() {
        const asked = this.aliveSeats().filter(seat => this._asked.has(seat));
        const run = asked.filter(seat => this._candidates.has(seat));
        const pass = asked.filter(seat => !this._candidates.has(seat));
        const parts = [];
        if (run.length) {
            parts.push(`参选：${run.join('、')} 号`);
        }
        if (pass.length) {
            parts.push(`放弃：${pass.join('、')} 号`);
        }
        if (parts.length) {
            this._addLog(parts.join('；'), 'campaign');
        }
    }

    /**
     * 上警名单：竞选结束后把「谁上警、谁在警下」单独列一行。
     * 逐条的「X 号参选警长」刷屏时根本看不出全场格局，这一行才是给玩家看的。
     */
    _logCampaignList() {
        const seats = this._candidateSeats();
        const voters = this._sheriffVoters();
        const quit = this.aliveSeats().filter(seat => this._withdrawn.has(seat));
        const parts = [seats.length ? `上警：${seats.join('、')} 号` : '上警：无人参选'];
        if (seats.length && voters.length) {
            parts.push(`警下：${voters.join('、')} 号`);
        }
        if (quit.length) {
            parts.push(`退警：${quit.join('、')} 号（不投票）`);
        }
        this._addLog(parts.join('；'), 'campaign');
        this._addEvent({
            type: 'campaignList',
            seats,
            voters,
            withdrawn: quit,
            noCandidate: seats.length === 0
        });
    }

    /** 警长竞选投票选项：只能投给参选人，不能投自己，可以弃票。 */
    _sheriffVoteOptions(voterSeat) {
        const options = this.aliveSeats()
            .filter(seat => this._candidates.has(seat) && seat !== voterSeat)
            .map(target => ({target}));
        options.push({target: null});
        return options;
    }

    /** 警长竞选结算：得票最高者当选；平票则无人当选。 */
    _resolveSheriffVote() {
        this._addLog(this._ballotLine(this._sheriffVotes, '警长投票'), 'vote');
        this._addEvent({
            type: 'sheriffVotes',
            ballots: [...this._sheriffVotes]
                .map(([voter, target]) => ({voter, target: target == null ? null : target}))
        });

        const counts = new Map();
        this._sheriffVotes.forEach(target => {
            if (target != null) {
                counts.set(target, (counts.get(target) || 0) + 1);
            }
        });

        let max = 0;
        let top = [];
        counts.forEach((n, seat) => {
            if (n > max) {
                max = n;
                top = [seat];
            } else if (n === max) {
                top.push(seat);
            }
        });

        if (top.length === 1) {
            this.sheriff = top[0];
            this._addLog(`${top[0]} 号当选警长`, 'badge');
            this._addEvent({type: 'badge', seat: top[0], from: null});
        } else {
            this._addLog('警长竞选无人当选', 'badge');
            this._addEvent({type: 'badge', seat: null, from: null});
        }

        this._startSpeech();
    }

    /**
     * 发言顺序（RULES.md 4.2 第 5 步）：昨晚有死亡则从「最小死亡号的下一号」开始，
     * 否则从 1 号开始，按座位号升序。
     */
    _startSpeech() {
        // 警长竞选全部结束（含无人参选、全部退警）才公布死讯
        this._announceDeaths();
        // 死讯都公布了，压着的死亡技能（第一天夜里死的猎人）可以放出来
        this._deathHold = false;
        // 首夜被刀的人到这儿才真死——上警、发言、投票都已经让他干完了
        this._applyPendingDeaths();

        const alive = this.aliveSeats();
        const total = this.players.length;
        const start = this._nightDeaths.length
            ? Math.min(...this._nightDeaths) + 1
            : 1;

        const order = [];
        for (let i = 0; i < total; i++) {
            const seat = ((start - 1 + i) % total) + 1;
            if (alive.includes(seat)) {
                order.push(seat);
            }
        }
        this._speechOrder = order;
        this._speechIndex = 0;
        this._dayStage = 'speech';
    }

    /**
     * 记录一条发言：公开事件 + 日志。
     *
     * 上警竞选里的发言（stage === 'campaignSpeech'）单独记，不占用正式发言的顺序。
     */
    _applySpeech(pending, intent) {
        const seat = pending.seat;
        const isCampaign = pending.stage === 'campaignSpeech';

        // 退警：上警发言阶段听完前面的可以放手，退出参选。
        // 退警也是一次发言——必须把他说了什么记下来，不能只留一句「X 号退警」。
        if (intent.type === 'withdraw') {
            this._candidates.delete(seat);
            this._withdrawn.add(seat);
            this._campaignSpoken.add(seat);
            const text = typeof intent.speech === 'string' ? intent.speech.trim() : '';
            this._addLog(`${seat} 号退警${text ? `：${text}` : ''}`, 'campaign');
            this._addEvent({type: 'withdraw', seat, text});
            return;
        }

        if (isCampaign) {
            this._campaignSpoken.add(seat);
        } else {
            this._speeches.add(seat);
            this._speechIndex += 1;
        }

        const stance = this._normalizeStance(seat, intent);
        this._addLog(`${seat} 号${isCampaign ? '（上警）' : ''}：${intent.speech}`, 'speech');
        this._addEvent({
            type: 'speech',
            seat,
            stage: isCampaign ? 'campaignSpeech' : 'speech',
            text: intent.speech,
            stance
        });

        // 人类玩家是打字发言的，立场由大模型读出来（见 ai/speech/extract.js），
        // 引擎只负责把这份立场落成公开的起跳声明——否则其他 AI 会把他当成
        // 「连身份都没报」的人（警下自然没人给他投票）。
        if (seat === this.humanSeat) {
            this._claimFromSpeech(seat, stance);
        }
    }

    /**
     * 归一化一条发言的立场。
     *
     * 引擎不做任何语义解析——「我是预言家」还是「我觉得他是狼人」只有大模型
     * 分得清。这里只做形状兜底：字段缺失就是 none / 空。
     */
    _normalizeStance(seat, intent) {
        const raw = intent.stance && typeof intent.stance === 'object' ? intent.stance : {};
        const check = raw.check && typeof raw.check === 'object' ? raw.check : null;
        return {
            self: raw.self == null ? 'none' : raw.self,
            suspects: Array.isArray(raw.suspects) ? raw.suspects : [],
            trusts: Array.isArray(raw.trusts) ? raw.trusts : [],
            steps_on: Array.isArray(raw.steps_on) ? raw.steps_on : [],
            vote: raw.vote == null ? null : raw.vote,
            check: check && check.target != null ? check : null
        };
    }

    /**
     * 把发言里自报的身份落成一条公开起跳声明。
     * 同一条声明只记一次（重复声明会让「支持人数」失真）。
     */
    _claimFromSpeech(seat, stance) {
        const roleId = stance.self;
        if (!roleId || roleId === 'none' || this._claims.has(seat)) {
            return;
        }
        const check = roleId === 'seer' && stance.check ? stance.check : null;
        const target = check ? check.target : null;
        const result = check ? check.result : null;

        const dup = (this.events || []).some(
            e => e.type === 'claim' && e.seat === seat && e.roleId === roleId
                && e.target === target && e.result === result
        );
        if (dup) {
            return;
        }

        this._claims.add(seat);
        this._applyClaim(seat, {type: 'claim', roleId, target, result});
    }

    /** 起跳选项：任何存活玩家都可以声明任意身份，声明可以是假的（悍跳）。 */
    _claimOptions(player) {
        const options = [{type: 'none'}];
        this.aliveSeats()
            .filter(seat => seat !== player.seat)
            .forEach(target => {
                options.push({type: 'claim', roleId: 'seer', target, result: '狼人'});
                options.push({type: 'claim', roleId: 'seer', target, result: '好人'});
            });
        ['witch', 'hunter', 'guard', 'villager'].forEach(roleId => {
            if (RoleRegistry.get(roleId)) {
                options.push({type: 'claim', roleId});
            }
        });
        return options;
    }

    _applyClaim(seat, intent) {
        // 放弃起跳：不记事件、不写日志
        if (intent.type === 'none' || !intent.roleId) {
            return;
        }
        const roleName = (RoleRegistry.get(intent.roleId) || {}).name || intent.roleId;
        let text = `${seat} 号起跳 ${roleName}`;
        if (intent.roleId === 'seer' && intent.target != null) {
            text += `，验 ${intent.target} 号是${intent.result}`;
        }
        this._addLog(text, 'claim');
        this._addEvent({
            type: 'claim',
            seat,
            roleId: intent.roleId,
            target: intent.target == null ? null : intent.target,
            result: intent.result == null ? null : intent.result
        });
    }

    _voteOptions() {
        const options = this.aliveSeats().map(target => ({target}));
        options.push({target: null});
        return options;
    }

    /**
     * 票型日志：`投票：1→3、2→3、4 弃票`。
     * @param {Map} votes voter → target
     * @param {string} label
     * @param {number|null} sheriff 警长的票要标出来（1.5 票）
     */
    _ballotLine(votes, label, sheriff = null) {
        const parts = [...votes.entries()].map(([voter, target]) => {
            const weight = voter === sheriff ? '(1.5)' : '';
            return target == null ? `${voter} 弃票` : `${voter}→${target}${weight}`;
        });
        return `${label}：${parts.length ? parts.join('、') : '（无人投票）'}`;
    }

    _resolveVote() {
        this._addLog(this._ballotLine(this._votes, '投票', this.sheriff), 'vote');

        const counts = new Map();
        this._votes.forEach((target, voter) => {
            if (target != null) {
                // 警长的票算 1.5 票
                const weight = voter === this.sheriff ? 1.5 : 1;
                counts.set(target, (counts.get(target) || 0) + weight);
            }
        });

        let max = 0;
        let top = [];
        counts.forEach((n, seat) => {
            if (n > max) {
                max = n;
                top = [seat];
            } else if (n === max) {
                top.push(seat);
            }
        });

        if (top.length === 0) {
            this._addLog('无人被放逐', 'vote');
        } else if (top.length > 1) {
            this._addLog(`平票：${top.join('、')} 号，本轮无人出局`, 'vote');
        } else {
            this._kill(top[0], 'exile');
        }

        this._addEvent({
            type: 'votes',
            ballots: [...this._votes.entries()].map(([voter, target]) => ({voter, target})),
            exiled: top.length === 1 ? top[0] : null
        });

        this._dayStage = 'exile';
    }

    /* ---------------------------------------------------------------- */
    /* 警徽                                                              */
    /* ---------------------------------------------------------------- */

    /** 警长死亡 → 先公开警徽流（验人链），再让警长决定传徽还是撕徽。 */
    _pumpBadge() {
        const seat = this._badgeQueue[0];
        const p = this.player(seat);
        const options = this.aliveSeats()
            .filter(s => s !== seat)
            .map(target => ({type: 'pass', target}));
        options.push({type: 'destroy'});

        this._pending = {
            kind: 'badgeFlow',
            seat,
            roleId: p.roleId,
            options
        };
    }

    _applyBadgeFlow(seat, intent) {
        this._badgeQueue.shift();
        if (intent.type === 'pass' && intent.target != null && this.isAlive(intent.target)) {
            this.sheriff = intent.target;
            this._addLog(`${seat} 号传警徽给 ${intent.target} 号`, 'badge');
            this._addEvent({type: 'badge', seat: intent.target, from: seat});
            return;
        }
        this.sheriff = null;
        this._addLog(`${seat} 号撕警徽`, 'badge');
        this._addEvent({type: 'badge', seat: null, from: seat});
    }

    /** 警徽流：警长死时把验人链公开（只有预言家手里才有验人记录）。 */
    _emitBadgeFlow(seat) {
        const p = this.player(seat);
        const checks = (p.role.privateView().checks || []).map(c => ({...c}));
        if (!checks.length) {
            return;
        }
        this._addLog(`${seat} 号警徽流：${checks.map(c => `${c.seat} 号${c.result}`).join('、')}`, 'badge');
        this._addEvent({type: 'badgeFlow', seat, checks});
    }

    /* ---------------------------------------------------------------- */
    /* 死亡与技能                                                        */
    /* ---------------------------------------------------------------- */

    /**
     * @param {boolean} silent 夜里死的不立刻写日志——天亮后（警长选完）统一公布
     */
    _kill(seat, cause, label, silent = false) {
        const p = this.player(seat);
        if (!p || !p.alive) {
            return;
        }
        p.alive = false;
        this._deathCauses.set(seat, cause);

        const labels = {
            kill: '被狼人击杀',
            poison: '被女巫毒杀',
            exile: '被放逐',
            selfDestruct: '自爆',
            whiteWolfKill: '被白狼王带走',
            shoot: '被猎人枪杀'
        };

        if (!silent) {
            this._addLog(`${seat} 号${label || labels[cause] || '死亡'}`, 'death');
        }

        // 警长死亡：公开警徽流，并进入传徽 / 撕徽流程
        if (this.sheriff === seat) {
            this._emitBadgeFlow(seat);
            this._badgeQueue.push(seat);
            this.sheriff = null;
        }

        const cls = p.role.constructor;
        const canShoot = cls.deathAbility === 'shoot' && (cause === 'kill' || cause === 'exile');
        if (canShoot) {
            this._deathQueue.push(seat);
        }
    }

    _pumpDeath() {
        if (this._pending) {
            return;
        }
        const seat = this._deathQueue[0];
        const p = this.player(seat);
        const options = p.role.legalDeathTargets(this._ctx(p));
        if (!options.length) {
            this._deathQueue.shift();
            return;
        }
        this._pending = {
            kind: 'deathAbility',
            seat,
            roleId: p.roleId,
            options: [...options, {type: 'none'}]
        };
    }

    _applyDeathAbility(seat, intent) {
        this._deathQueue.shift();
        if (intent.type === 'shoot') {
            this._addLog(`${seat} 号猎人开枪带走 ${intent.target} 号`, 'death');
            this._addEvent({type: 'hunterShoot', seat, target: intent.target});
            this._kill(intent.target, 'shoot');
        }
    }

    _applySelfDestruct(seat, intent) {
        const p = this.player(seat);
        const cls = p.role.constructor;
        this._selfDestructed.add(seat);

        // 放弃自爆：标记后继续白天流程
        if (intent.type === 'none') {
            return;
        }

        if (cls.selfDestructTakesTarget) {
            this._addEvent({type: 'selfDestruct', seat, target: intent.target});
            this._kill(seat, 'selfDestruct', '白狼王自爆');
            this._kill(intent.target, 'whiteWolfKill');
        } else {
            this._addEvent({type: 'selfDestruct', seat, target: null});
            this._kill(seat, 'selfDestruct');
        }

        // 自爆立即结束白天
        this._dayStage = 'done';
        this._votes.clear();
    }

    /* ---------------------------------------------------------------- */
    /* 胜负                                                              */
    /* ---------------------------------------------------------------- */

    _setWinner(side, text) {
        this.winner = side;
        this._addLog(text, 'over');
        this._addEvent({type: 'gameOver', winner: side});
    }

    _checkWin() {
        if (this.winner) {
            return;
        }
        const alive = this.aliveSeats();
        const wolves = alive.filter(s => this.campOf(s) === 'wolf').length;
        const good = alive.length - wolves;

        if (wolves === 0) {
            this._setWinner('good', '狼人全部出局，好人阵营胜利');
            return;
        }
        if (this.config.drawRule === 'edge') {
            const gods = alive.filter(s => this.campOf(s) === 'good' && this.roleOf(s) !== 'villager').length;
            const villagers = good - gods;
            if (gods === 0 || villagers === 0) {
                this._setWinner('wolf', '屠边达成，狼人阵营胜利');
                return;
            }
        }
        if (wolves >= good) {
            this._setWinner('wolf', '狼人数量不少于好人，狼人阵营胜利');
        }
    }

    /* ---------------------------------------------------------------- */
    /* 决策上下文                                                        */
    /* ---------------------------------------------------------------- */

    _ctx(p) {
        return {
            seat: p.seat,
            round: this.round,
            aliveSeats: this.aliveSeats(),
            allowWolfSelfKnife: this.config.allowWolfSelfKnife,
            allowSelfSaveFirstNight: this.config.allowSelfSaveFirstNight,
            campOf: seat => this.campOf(seat)
        };
    }
}