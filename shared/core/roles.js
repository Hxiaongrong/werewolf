/**
 * 角色注册表 + 全部角色实现（见 RULES.md 第 3 节、第 9 节）。
 *
 * 约定：
 *   - 一个角色 = 一个 Role 子类。静态字段描述规则元数据，实例持有该玩家的私有状态；
 *   - 角色只负责「给出合法目标」与「产出一个意图」，不修改任何全局状态；
 *     Engine 负责校验意图、落效果、推进流程；
 *   - 夜晚行动由 nightOrder / nightGroup 决定顺序，同 group 的角色合并成一个行动步骤
 *     （狼人阵营共用 wolfTeam 这一步，全队各自提交、由 Engine 汇总）；
 *   - 新增角色 = 新增一个 Role 子类 + RoleRegistry.register，Engine 与流程代码无需改动。
 */

export class Role {
    /** 唯一 id，与预设中的角色 id 对应 */
    static id = '';
    /** 显示名 */
    static name = '';
    /** 阵营：'wolf' | 'good'，胜负只按阵营判定 */
    static camp = 'good';
    /** 夜晚行动顺序，null 表示夜晚不行动 */
    static nightOrder = null;
    /** 夜晚行动分组，同 order 同 group 的角色合并为一步 */
    static nightGroup = null;
    /** 白天能否自爆 */
    static canSelfDestruct = false;
    /** 自爆时是否必须带走一名玩家 */
    static selfDestructTakesTarget = false;
    /** 死亡附加技能：'shoot' | null */
    static deathAbility = null;

    constructor(player) {
        this.player = player;
    }

    get seat() {
        return this.player.seat;
    }

    get alive() {
        return this.player.alive;
    }

    /** 夜晚合法目标（不含「不使用」）。 */
    legalNightTargets(ctx) {
        return [];
    }

    /** 白天合法目标。 */
    legalDayTargets(ctx) {
        return [];
    }

    /** 死亡技能合法目标。 */
    legalDeathTargets(ctx) {
        return [];
    }

    /** 默认夜晚行动：取第一个合法目标；无合法目标则不使用。 */
    actNight(ctx) {
        const options = this.legalNightTargets(ctx);
        return options.length ? options[0] : null;
    }

    /** 默认白天行动：不自爆。 */
    actDay(ctx) {
        return null;
    }

    /** 默认死亡行动：不使用技能。 */
    onDeath(ctx) {
        return null;
    }

    /** 私有信息视图，只有本人可见（见 RULES.md 第 7 节）。 */
    privateView() {
        return {};
    }
}

/* ------------------------------------------------------------------ */
/* 狼人阵营                                                            */
/* ------------------------------------------------------------------ */

/** 狼人：夜晚与队友共同击杀，白天伪装、可自爆。 */
export class Wolf extends Role {
    static id = 'wolf';
    static name = '狼人';
    static camp = 'wolf';
    static nightOrder = 20;
    static nightGroup = 'wolfTeam';
    static canSelfDestruct = true;

    legalNightTargets(ctx) {
        return ctx.aliveSeats
            .filter(seat => this.player.seat === seat || ctx.allowWolfSelfKnife || ctx.campOf(seat) !== 'wolf')
            .map(target => ({type: 'kill', target}));
    }

    actDay() {
        return {type: 'none'};
    }

    legalDayTargets() {
        return [{type: 'selfDestruct'}, {type: 'none'}];
    }
}

/** 白狼王：夜晚同普通狼人，白天自爆时必须带走一人（无视守卫与解药）。 */
export class WhiteWolfKing extends Role {
    static id = 'whiteWolfKing';
    static name = '白狼王';
    static camp = 'wolf';
    static nightOrder = 20;
    static nightGroup = 'wolfTeam';
    static canSelfDestruct = true;
    static selfDestructTakesTarget = true;

    legalNightTargets(ctx) {
        return ctx.aliveSeats
            .filter(seat => this.player.seat === seat || ctx.allowWolfSelfKnife || ctx.campOf(seat) !== 'wolf')
            .map(target => ({type: 'kill', target}));
    }

    actDay() {
        return {type: 'none'};
    }

    legalDayTargets(ctx) {
        // 白狼王和队友共享视野，自爆带走的人不能是队友（「允许自刀」只作用于夜晚狼刀）
        const options = ctx.aliveSeats
            .filter(seat => ctx.campOf(seat) !== 'wolf')
            .map(target => ({type: 'selfDestruct', target}));
        options.push({type: 'none'});
        return options;
    }
}

/* ------------------------------------------------------------------ */
/* 好人阵营                                                            */
/* ------------------------------------------------------------------ */

/** 预言家：每晚查验一人，结果为「狼人 / 好人」二元。 */
export class Seer extends Role {
    static id = 'seer';
    static name = '预言家';
    static camp = 'good';
    static nightOrder = 40;
    static nightGroup = 'seer';

    constructor(player) {
        super(player);
        /** @type {Map<number, '狼人'|'好人'>} */
        this.checks = new Map();
    }

    legalNightTargets(ctx) {
        return ctx.aliveSeats
            .filter(seat => seat !== this.player.seat)
            .map(target => ({type: 'check', target}));
    }

    privateView() {
        return {checks: [...this.checks.entries()].map(([seat, result]) => ({seat, result}))};
    }
}

/** 女巫：一瓶解药、一瓶毒药，同一夜只能用一瓶。 */
export class Witch extends Role {
    static id = 'witch';
    static name = '女巫';
    static camp = 'good';
    static nightOrder = 30;
    static nightGroup = 'witch';

    constructor(player) {
        super(player);
        this.potions = {save: true, poison: true};
        /** 当晚被狼人击杀的座位，由 Engine 在狼人行动后写入 */
        this.tonightVictim = null;
    }

    /** 解药是否可用：有药、当晚有人被刀、且不是「非首夜救自己」。 */
    canSave(ctx) {
        if (!this.potions.save || this.tonightVictim == null) {
            return false;
        }
        if (this.tonightVictim !== this.player.seat) {
            return true;
        }
        return ctx.round === 1 && ctx.allowSelfSaveFirstNight;
    }

    legalNightTargets(ctx) {
        const options = [];
        if (this.canSave(ctx)) {
            options.push({type: 'save'});
        }
        if (this.potions.poison) {
            ctx.aliveSeats
                .filter(seat => seat !== this.player.seat)
                .forEach(target => options.push({type: 'poison', target}));
        }
        options.push({type: 'none'});
        return options;
    }

    actNight(ctx) {
        return this.legalNightTargets(ctx)[0];
    }

    privateView() {
        return {
            potions: {...this.potions},
            tonightVictim: this.tonightVictim
        };
    }
}

/** 猎人：被狼刀或被放逐时可以开枪带走一人；被毒死不能开枪。 */
export class Hunter extends Role {
    static id = 'hunter';
    static name = '猎人';
    static camp = 'good';
    static deathAbility = 'shoot';

    legalDeathTargets(ctx) {
        return ctx.aliveSeats.map(target => ({type: 'shoot', target}));
    }

    onDeath(ctx) {
        const options = this.legalDeathTargets(ctx);
        return options.length ? options[0] : {type: 'none'};
    }
}

/** 守卫：最先行动（盲守），不能连续两晚守同一人，挡不住毒药。 */
export class Guard extends Role {
    static id = 'guard';
    static name = '守卫';
    static camp = 'good';
    static nightOrder = 10;
    static nightGroup = 'guard';

    constructor(player) {
        super(player);
        /** 上一晚守护的座位，null 表示还没守过 */
        this.lastGuard = null;
    }

    legalNightTargets(ctx) {
        return ctx.aliveSeats
            .filter(seat => seat !== this.lastGuard)
            .map(target => ({type: 'guard', target}));
    }

    privateView() {
        return {lastGuard: this.lastGuard};
    }
}

/** 村民：无技能。 */
export class Villager extends Role {
    static id = 'villager';
    static name = '村民';
    static camp = 'good';
}

/* ------------------------------------------------------------------ */
/* 注册表                                                              */
/* ------------------------------------------------------------------ */

export const RoleRegistry = {
    _reg: new Map(),

    register(cls) {
        if (!cls.id) {
            throw new Error('[RoleRegistry] 角色必须声明静态 id');
        }
        this._reg.set(cls.id, cls);
        return cls;
    },

    get(id) {
        return this._reg.get(id) || null;
    },

    all() {
        return [...this._reg.values()];
    }
};

[Wolf, WhiteWolfKing, Seer, Witch, Hunter, Guard, Villager].forEach(cls => RoleRegistry.register(cls));