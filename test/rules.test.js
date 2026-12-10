/**
 * 规则测试：逐条覆盖 RULES.md 的判定条款。
 * 运行：node test/rules.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {WerewolfGame} from '../shared/engine/game.js';
import {PRESETS} from '../shared/core/presets.js';
import {fallbackIntent} from './helpers.js';

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const NINE = [
    'wolf', 'wolf', 'wolf', // 1-3
    'seer', // 4
    'witch', // 5
    'hunter', // 6
    'villager', 'villager', 'villager' // 7-9
];

const TWELVE = [
    'guard', // 1
    'wolf', 'wolf', 'wolf', // 2-4
    'whiteWolfKing', // 5
    'seer', // 6
    'witch', // 7
    'hunter', // 8
    'villager', 'villager', 'villager', 'villager' // 9-12
];

function presetFrom(roleIds) {
    const counts = new Map();
    roleIds.forEach(id => counts.set(id, (counts.get(id) || 0) + 1));
    return {
        id: 'test',
        name: 'test',
        seats: roleIds.length,
        roles: [...counts.entries()].map(([id, n]) => ({id, n}))
    };
}

function makeGame(roleIds, config = {}) {
    return new WerewolfGame({
        preset: presetFrom(roleIds),
        players: roleIds.map((roleId, i) => ({name: `${i + 1} 号`, isHuman: false, roleId})),
        seed: 1,
        config
    });
}

/** 一直提交行动，直到 predicate 为真或没有待决策。 */
function playUntil(game, predicate, policy) {
    let steps = 0;
    while (!predicate(game) && steps++ < 2000) {
        const p = game.pending();
        if (!p) {
            break;
        }
        const intent = policy(p, game);
        const r = game.act(p.seat, intent);
        assert.equal(r.ok, true, `act 失败: ${r.reason}（pending=${JSON.stringify(p)}）`);
    }
    assert.ok(steps < 2000, 'playUntil 超过步数上限');
    return steps;
}

/** 夜晚策略：按 stepId 指定行动，其余取第一个选项。 */
function night(map) {
    return (p, game) => {
        if (p.kind === 'night' && map[p.stepId] !== undefined) {
            const v = map[p.stepId];
            return typeof v === 'function' ? v(p, game) : v;
        }
        return fallbackIntent(p);
    };
}

/** 首夜被刀的人要等警长选完才真死——把流程推到死讯结算完。 */
function settleFirstNight(game) {
    return playUntil(game, g => g.phase === 'day' && !g._pendingDeaths.length, passDay);
}

/** 白天一律弃权、不自爆，用于把流程推到下一夜。 */
function passDay(p) {
    if (p.kind === 'dayAbility') {
        return {type: 'none'};
    }
    if (p.kind === 'vote') {
        return {target: null};
    }
    return fallbackIntent(p);
}

function roleCounts(game) {
    const counts = {};
    game.players.forEach(p => {
        counts[p.roleId] = (counts[p.roleId] || 0) + 1;
    });
    return counts;
}

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

test('9 人局角色配置', () => {
    const game = makeGame(NINE);
    assert.deepEqual(roleCounts(game), {wolf: 3, seer: 1, witch: 1, hunter: 1, villager: 3});
    assert.equal(game.players.length, 9);
});

test('12 人局角色配置（3 狼 + 白狼王）', () => {
    const game = makeGame(TWELVE);
    assert.deepEqual(roleCounts(game), {
        wolf: 3,
        whiteWolfKing: 1,
        guard: 1,
        seer: 1,
        witch: 1,
        hunter: 1,
        villager: 4
    });
    assert.equal(game.players.length, 12);
});

test('内置预设的角色总数与座位数一致', () => {
    Object.values(PRESETS).forEach(preset => {
        const total = preset.roles.reduce((sum, r) => sum + r.n, 0);
        assert.equal(total, preset.seats, `预设 ${preset.id} 角色数与座位数不符`);
    });
});

test('胜利条件按预设区分：9 人局屠城、12 人局屠边', () => {
    const nine = new WerewolfGame({preset: '9-standard', seed: 1});
    const twelve = new WerewolfGame({preset: '12-standard', seed: 1});
    assert.equal(nine.config.drawRule, 'city');
    assert.equal(twelve.config.drawRule, 'edge');
});

/* ------------------------------------------------------------------ */
/* 夜晚流程                                                            */
/* ------------------------------------------------------------------ */

test('夜晚顺序：守卫 → 狼人 → 女巫 → 预言家', () => {
    const game = makeGame(TWELVE);
    const seen = [];
    playUntil(game, g => g.phase !== 'night', p => {
        if (p.kind === 'night') {
            seen.push(p.stepId);
        }
        return fallbackIntent(p);
    });
    assert.deepEqual([...new Set(seen)], ['guard', 'wolfTeam', 'witch', 'seer']);
});

test('狼人不能空刀', () => {
    const game = makeGame(NINE);
    const p = game.pending();
    assert.equal(p.stepId, 'wolfTeam');
    assert.ok(p.options.length > 0);
    p.options.forEach(o => {
        assert.equal(o.type, 'kill');
        assert.notEqual(o.target, null);
    });
    assert.equal(game.act(p.seat, {type: 'kill'}).ok, false);
});

test('允许狼人自刀', () => {
    const game = makeGame(NINE);
    const p = game.pending();
    const wolfSeat = game.players.find(x => x.roleId === 'wolf').seat;
    assert.ok(p.options.some(o => o.target === wolfSeat), '自刀应作为合法目标出现');
});

test('预言家不能查验自己', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.phase === 'day', passDay);
    // 重新开一局直接推到预言家步骤
    const g2 = makeGame(NINE);
    let seerPending = null;
    playUntil(g2, gg => gg.phase !== 'night', p => {
        if (p.stepId === 'seer') {
            seerPending = p;
        }
        return fallbackIntent(p);
    });
    assert.ok(seerPending);
    assert.ok(seerPending.options.every(o => o.target !== seerPending.seat));
});

/* ------------------------------------------------------------------ */
/* 夜晚结算（RULES.md 5.2）                                            */
/* ------------------------------------------------------------------ */

test('守卫挡住狼刀 → 不死', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.phase !== 'night', night({
        guard: {type: 'guard', target: 9},
        wolfTeam: {type: 'kill', target: 9},
        witch: {type: 'none'}
    }));
    assert.equal(game.isAlive(9), true);
});

test('女巫解药救回 → 不死', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.phase !== 'night', night({
        wolfTeam: {type: 'kill', target: 9},
        witch: {type: 'save'}
    }));
    assert.equal(game.isAlive(9), true);
});

test('同守同救 → 仍然死亡', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.phase === 'day', night({
        guard: {type: 'guard', target: 9},
        wolfTeam: {type: 'kill', target: 9},
        witch: {type: 'save'}
    }));
    settleFirstNight(game);
    assert.equal(game.isAlive(9), false, '同守同救的玩家应当死亡');
});

test('守卫挡不住毒药', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.phase === 'day', night({
        guard: {type: 'guard', target: 9},
        wolfTeam: {type: 'kill', target: 11},
        witch: {type: 'poison', target: 9}
    }));
    settleFirstNight(game);
    assert.equal(game.isAlive(9), false, '被毒杀的玩家应当死亡');
});

test('女巫同一夜只能用一瓶药', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.phase !== 'night', night({
        wolfTeam: {type: 'kill', target: 9},
        witch: {type: 'save'}
    }));
    assert.equal(game.player(5).role.potions.save, false);
    assert.equal(game.player(5).role.potions.poison, true, '用药后另一瓶必须还在');
});

test('首夜女巫可以自救', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.phase !== 'night', night({
        wolfTeam: {type: 'kill', target: 5},
        witch: {type: 'save'}
    }));
    assert.equal(game.isAlive(5), true);
});

test('非首夜女巫不能自救', () => {
    const game = makeGame(NINE);
    // 第一夜：狼刀 9 号，女巫不用药
    playUntil(game, g => g.phase === 'day', night({
        wolfTeam: {type: 'kill', target: 9},
        witch: {type: 'none'}
    }));
    // 白天全部弃权，进入第二夜
    playUntil(game, g => g.round === 2 && g.phase === 'night', passDay);

    let witchOptions = null;
    playUntil(game, g => g.phase !== 'night', p => {
        if (p.stepId === 'witch') {
            witchOptions = p.options;
        }
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 5};
        }
        return fallbackIntent(p);
    });

    assert.ok(witchOptions, '应当轮到女巫行动');
    assert.ok(
        !witchOptions.some(o => o.type === 'save'),
        '非首夜女巫被刀时不应出现解药选项'
    );
});

/* ------------------------------------------------------------------ */
/* 猎人                                                                */
/* ------------------------------------------------------------------ */

test('猎人被狼刀可以开枪', () => {
    const game = makeGame(NINE);
    let shot = null;
    playUntil(game, g => shot != null || g.over, p => {
        if (p.kind === 'deathAbility') {
            shot = p;
            return {type: 'shoot', target: 1};
        }
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 6};
        }
        if (p.stepId === 'witch' || p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });
    assert.ok(shot, '猎人死后应出现开枪决策');
    assert.equal(shot.seat, 6);
    assert.equal(game.isAlive(1), false, '被猎人带走的玩家应当死亡');
});

test('猎人被毒死不能开枪', () => {
    const game = makeGame(NINE);
    let sawDeathAbility = false;
    playUntil(game, g => g.phase === 'day', p => {
        if (p.kind === 'deathAbility') {
            sawDeathAbility = true;
        }
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 9};
        }
        if (p.stepId === 'witch') {
            return {type: 'poison', target: 6};
        }
        return fallbackIntent(p);
    });
    settleFirstNight(game);
    assert.equal(sawDeathAbility, false, '被毒死的猎人不应获得开枪机会');
    assert.equal(game.isAlive(6), false);
});

/* ------------------------------------------------------------------ */
/* 白狼王                                                              */
/* ------------------------------------------------------------------ */

test('白狼王自爆带走一人并立即进入夜晚', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.phase === 'day', night({
        guard: {type: 'guard', target: 12},
        wolfTeam: {type: 'kill', target: 11},
        witch: {type: 'none'}
    }));
    playUntil(game, g => g.round === 2, p => {
        if (p.kind === 'dayAbility') {
            return p.seat === 5 ? {type: 'selfDestruct', target: 1} : {type: 'none'};
        }
        return fallbackIntent(p);
    });

    assert.equal(game.isAlive(5), false, '白狼王自爆后出局');
    assert.equal(game.isAlive(1), false, '被带走的玩家死亡');
    assert.equal(game.round, 2);
    assert.equal(game.phase, 'night');
});

test('白狼王自爆无视守卫守护', () => {
    const game = makeGame(TWELVE);
    // 第一夜守卫守 1 号，白天白狼王自爆带走 1 号
    playUntil(game, g => g.phase === 'day', night({
        guard: {type: 'guard', target: 1},
        wolfTeam: {type: 'kill', target: 9},
        witch: {type: 'none'}
    }));
    playUntil(game, g => g.round === 2, p => {
        if (p.kind === 'dayAbility') {
            return p.seat === 5 ? {type: 'selfDestruct', target: 1} : {type: 'none'};
        }
        return fallbackIntent(p);
    });
    assert.equal(game.isAlive(1), false, '守卫的守护不应挡住白狼王');
});

test('白狼王夜晚死亡不触发带走', () => {
    const game = makeGame(TWELVE);
    // 第一夜狼队自刀白狼王（5 号），女巫不用药
    playUntil(game, g => g.phase === 'day', night({
        guard: {type: 'guard', target: 9},
        wolfTeam: {type: 'kill', target: 5},
        witch: {type: 'none'}
    }));
    settleFirstNight(game);
    assert.equal(game.isAlive(5), false);
    // 白狼王已死，白天不应再出现它的自爆决策
    let sawWhiteWolfDay = false;
    playUntil(game, g => g.round === 2, p => {
        if (p.kind === 'dayAbility' && p.seat === 5) {
            sawWhiteWolfDay = true;
        }
        return p.kind === 'dayAbility' ? {type: 'none'} : fallbackIntent(p);
    });
    assert.equal(sawWhiteWolfDay, false);
});

/* ------------------------------------------------------------------ */
/* 守卫                                                                */
/* ------------------------------------------------------------------ */

test('守卫不能连续两晚守同一人', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.phase === 'day', night({
        guard: {type: 'guard', target: 9},
        wolfTeam: {type: 'kill', target: 11},
        witch: {type: 'none'}
    }));
    playUntil(game, g => g.round === 2 && g.phase === 'night', passDay);

    let guardOptions = null;
    playUntil(game, g => g.phase !== 'night', p => {
        if (p.stepId === 'guard') {
            guardOptions = p.options;
        }
        return fallbackIntent(p);
    });
    assert.ok(guardOptions);
    assert.ok(
        !guardOptions.some(o => o.target === 9),
        '上一晚守过的 9 号不应再出现在选项里'
    );
});

/* ------------------------------------------------------------------ */
/* 投票                                                                */
/* ------------------------------------------------------------------ */

test('平票本轮无人出局', () => {
    // 关掉警长：1.5 票会打破平票，这里只验证平票规则本身
    const game = makeGame(NINE, {sheriff: false});
    playUntil(game, g => g.round === 2 && g.phase === 'night', p => {
        if (p.kind === 'vote') {
            if (p.seat === 1) {
                return {target: 2};
            }
            if (p.seat === 2) {
                return {target: 1};
            }
            return {target: null};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });

    assert.equal(game.isAlive(1), true);
    assert.equal(game.isAlive(2), true);
    assert.equal(game.round, 2);
});

test('得票最高者被放逐', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.round === 2 && g.phase === 'night', p => {
        if (p.kind === 'vote') {
            return p.seat === 1 ? {target: 3} : {target: 3};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });
    assert.equal(game.isAlive(3), false, '3 号应被放逐');
});

/* ------------------------------------------------------------------ */
/* 胜负（RULES.md 第 6 节）                                            */
/* ------------------------------------------------------------------ */

test('狼人全部出局 → 好人胜', () => {
    const game = makeGame(['wolf', 'villager', 'villager', 'villager', 'villager']);
    // 第一夜狼刀 5 号，白天放逐 1 号狼
    playUntil(game, g => g.winner !== null, p => {
        if (p.kind === 'vote') {
            return {target: 1};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 5};
        }
        return fallbackIntent(p);
    });
    assert.equal(game.winner, 'good');
});

test('狼人数量不少于好人 → 狼人胜', () => {
    const game = makeGame(['wolf', 'villager', 'villager', 'villager', 'villager']);
    // 狼每夜刀一名村民，白天全部弃权
    playUntil(game, g => g.winner !== null, p => {
        if (p.kind === 'vote') {
            return {target: null};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.stepId === 'wolfTeam') {
            const target = game.aliveSeats().filter(s => s !== 1).pop();
            return {type: 'kill', target};
        }
        return fallbackIntent(p);
    });
    assert.equal(game.winner, 'wolf');
});

/* ------------------------------------------------------------------ */
/* 警长 / 警徽（RULES.md 4.2 / 4.4）                                    */
/* ------------------------------------------------------------------ */

/** 让 1 号参选并当选警长，其余人弃权。 */
function electSheriffOne(p, game) {
    if (p.kind === 'campaign') {
        return p.seat === 1 ? {type: 'run'} : {type: 'none'};
    }
    if (p.kind === 'sheriffVote') {
        return {target: 1};
    }
    if (p.kind === 'dayAbility') {
        return {type: 'none'};
    }
    if (p.kind === 'badgeFlow') {
        return {type: 'destroy'};
    }
    return fallbackIntent(p);
}

test('警长竞选：参选人中得票最高者当选', () => {
    const game = makeGame(NINE);
    let sawCampaign = false;
    let sawSheriffVote = false;

    playUntil(game, g => g.phase === 'day' && g.pending()?.kind === 'vote', p => {
        if (p.kind === 'campaign') {
            sawCampaign = true;
        }
        if (p.kind === 'sheriffVote') {
            sawSheriffVote = true;
        }
        if (p.kind === 'vote') {
            return {target: null};
        }
        return electSheriffOne(p, game);
    });

    assert.ok(sawCampaign, '第一天应有上警竞选');
    assert.ok(sawSheriffVote, '第一天应有警长投票');
    assert.equal(game.sheriff, 1, '1 号应当选警长');
});

test('上警的人先发言，之后只有警下的人投票，参选人不参与', () => {
    const game = makeGame(NINE);
    const seen = [];

    playUntil(game, g => g.sheriff != null, p => {
        seen.push(p);
        return electSheriffOne(p, game);
    });

    // 只有 1 号参选 → 只有 1 号上警发言
    const campaignSpeeches = seen.filter(p => p.kind === 'speech' && p.stage === 'campaignSpeech');
    assert.deepEqual(campaignSpeeches.map(p => p.seat), [1], '只有参选人上警发言');

    // 上警发言必须发生在警长投票之前
    const firstSpeech = seen.findIndex(p => p.kind === 'speech' && p.stage === 'campaignSpeech');
    const firstVote = seen.findIndex(p => p.kind === 'sheriffVote');
    assert.ok(firstSpeech >= 0 && firstVote > firstSpeech, '上警发言要在警长投票之前');

    // 参选人 1 号不能投票，且任何人都不能投自己
    const sheriffVotes = seen.filter(p => p.kind === 'sheriffVote');
    assert.ok(sheriffVotes.length > 0, '应有警长投票');
    sheriffVotes.forEach(p => {
        assert.notEqual(p.seat, 1, '参选人不能参与警长投票');
        assert.ok(
            !p.options.some(o => o.target === p.seat),
            `${p.seat} 号的警长投票选项里不该有自己`
        );
    });
    assert.deepEqual(
        sheriffVotes.map(p => p.seat),
        [2, 3, 4, 5, 6, 7, 8, 9],
        '警下玩家按座位号依次投票'
    );
});

test('警长的票算 1.5 票', () => {
    const game = makeGame(NINE);

    playUntil(game, g => g.events.some(e => e.type === 'votes'), p => {
        if (p.kind === 'vote') {
            // 警长 1 号 + 2 号都投 3 号，其余弃票 → 3 号 2.5 票
            return (p.seat === 1 || p.seat === 2) ? {target: 3} : {target: null};
        }
        return electSheriffOne(p, game);
    });

    assert.equal(game.sheriff, 1);
    assert.equal(game.isAlive(3), false, '3 号应被放逐');
});

test('警长死亡 → 传警徽给指定玩家', () => {
    const game = makeGame(NINE);

    playUntil(game, g => g.round === 2 && g.phase === 'day' && g.sheriff === 2, p => {
        if (p.kind === 'badgeFlow') {
            return {type: 'pass', target: 2};
        }
        if (p.kind === 'vote') {
            return {target: null};
        }
        if (p.stepId === 'wolfTeam') {
            return game.round === 2 ? {type: 'kill', target: 1} : {type: 'kill', target: 7};
        }
        if (p.stepId === 'witch') {
            return {type: 'none'};
        }
        return electSheriffOne(p, game);
    });

    assert.equal(game.sheriff, 2, '警徽应传给 2 号');
});

test('警徽流：警长（预言家）死亡时公开验人链', () => {
    const game = makeGame([
        'seer', // 1
        'wolf', 'wolf', 'wolf', // 2-4
        'witch', 'hunter', // 5-6
        'villager', 'villager', 'villager' // 7-9
    ]);

    playUntil(game, g => g.round === 2 && g.phase === 'day' && g.sheriff === 2, p => {
        if (p.kind === 'badgeFlow') {
            return {type: 'pass', target: 2};
        }
        if (p.kind === 'vote') {
            return {target: null};
        }
        if (p.stepId === 'wolfTeam') {
            return game.round === 2 ? {type: 'kill', target: 1} : {type: 'kill', target: 7};
        }
        if (p.stepId === 'seer') {
            return {type: 'check', target: 2};
        }
        if (p.stepId === 'witch') {
            return {type: 'none'};
        }
        return electSheriffOne(p, game);
    });

    const flow = game.events.find(e => e.type === 'badgeFlow');
    assert.ok(flow, '应产生警徽流事件');
    assert.equal(flow.seat, 1);
    assert.deepEqual(flow.checks, [{seat: 2, result: '狼人'}], '验人链应公开 2 号是狼人');

    // 警徽流是公开信息：任何存活玩家都能看到
    assert.deepEqual(game.viewFor(9).events.find(e => e.type === 'badgeFlow').checks, flow.checks);
    assert.deepEqual(game.viewFor(9).private, {}, '警徽流不该进入私有视图');
});

test('撕警徽后无人持有警徽', () => {
    const game = makeGame(NINE);

    playUntil(game, g => g.round === 2 && g.phase === 'day' && g.sheriff === null
        && g.events.some(e => e.type === 'badge' && e.seat === null && e.from === 1), p => {
        if (p.kind === 'badgeFlow') {
            return {type: 'destroy'};
        }
        if (p.kind === 'vote') {
            return {target: null};
        }
        if (p.stepId === 'wolfTeam') {
            return game.round === 2 ? {type: 'kill', target: 1} : {type: 'kill', target: 7};
        }
        if (p.stepId === 'witch') {
            return {type: 'none'};
        }
        return electSheriffOne(p, game);
    });

    assert.equal(game.sheriff, null);
});

/* ------------------------------------------------------------------ */
/* 信息隔离（RULES.md 第 7 节）                                        */
/* ------------------------------------------------------------------ */

test('viewFor 不泄露他人身份', () => {
    const game = makeGame(TWELVE);
    const view = game.viewFor(9);
    assert.ok(view.players.every(p => !('roleId' in p)), '公开玩家列表不应包含 roleId');
    assert.ok(!('wolves' in view), '村民不应看到狼队名单');
    assert.deepEqual(view.private, {});
});

test('狼人能看到队友，村民看不到', () => {
    const game = makeGame(TWELVE);
    const wolfView = game.viewFor(2);
    assert.deepEqual(wolfView.wolves, [2, 3, 4, 5]);

    const villagerView = game.viewFor(9);
    assert.equal('wolves' in villagerView, false);
});

test('狼队共享队友身份：普通狼知道谁是白狼王', () => {
    const game = makeGame(TWELVE);
    const wolfView = game.viewFor(2);

    assert.deepEqual(
        wolfView.wolfTeam.map(m => [m.seat, m.roleId]),
        [[2, 'wolf'], [3, 'wolf'], [4, 'wolf'], [5, 'whiteWolfKing']]
    );
    const king = wolfView.wolfTeam.find(m => m.roleId === 'whiteWolfKing');
    assert.equal(king.seat, 5, '白狼王是 5 号');
    assert.ok(king.alive);

    // 白狼王自己也看得到完整队友名单
    const kingView = game.viewFor(5);
    assert.deepEqual(kingView.wolves, [2, 3, 4, 5]);
    assert.equal(kingView.wolfTeam.length, 4);

    // 好人拿不到这份名单
    assert.equal('wolfTeam' in game.viewFor(9), false);
});

test('白狼王自爆不能带走队友', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.phase === 'day' && g.pending()?.seat === 5, passDay);

    const pending = game.pending();
    assert.equal(pending.kind, 'dayAbility');
    const targets = pending.options
        .filter(o => o.type === 'selfDestruct')
        .map(o => o.target);

    const goodSeats = game.aliveSeats().filter(s => game.campOf(s) !== 'wolf');
    assert.deepEqual(targets, goodSeats, '只能带走狼队以外的存活玩家');
    assert.ok(!targets.includes(2) && !targets.includes(3) && !targets.includes(4));
    assert.ok(pending.options.some(o => o.type === 'none'), '仍然可以放弃自爆');
});

test('上警发言可以退警，退警的人退出参选、也不能投警长', () => {
    const game = makeGame(NINE);
    const seen = [];
    playUntil(game, g => g.sheriff != null, p => {
        seen.push(p);
        if (p.kind === 'campaign') {
            return p.seat === 1 || p.seat === 2 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech' && p.seat === 1) {
            return {type: 'withdraw', speech: '我退警。'};
        }
        if (p.kind === 'sheriffVote') {
            return {target: 2};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });

    assert.ok(game.events.some(e => e.type === 'withdraw' && e.seat === 1), '应该产生退警事件');
    assert.equal(game.sheriff, 2, '退警后只剩 2 号参选，警徽归 2 号');

    const sheriffVotes = seen.filter(p => p.kind === 'sheriffVote');
    // 退警就是放手：1 号不再投票；仍然参选的人也不能投
    assert.deepEqual(sheriffVotes.map(p => p.seat), [3, 4, 5, 6, 7, 8, 9]);
    sheriffVotes.forEach(p => {
        assert.ok(!p.options.some(o => o.target === 1), '退警的人不该出现在投票选项里');
        assert.ok(p.options.some(o => o.target === 2), '选项里要有留下的参选人');
    });
});

test('全部参选人退警时直接进入正式发言', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g._dayStage === 'speech', p => {
        if (p.kind === 'campaign') {
            return {type: 'run'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            return {type: 'withdraw', speech: '我退警。'};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });

    assert.equal(game.sheriff, null, '没人参选就没有警长');
    assert.equal(game._dayStage, 'speech');
});

test('白狼王和其他狼在同一个夜晚步骤里共同决定刀口', () => {
    const game = makeGame(TWELVE);
    const seen = [];
    playUntil(game, g => g.phase !== 'night', p => {
        if (p.kind === 'night') {
            seen.push({seat: p.seat, stepId: p.stepId});
        }
        return night({wolfTeam: {type: 'kill', target: 9}})(p, game);
    });

    const wolfStep = seen.filter(s => s.stepId === 'wolfTeam');
    assert.deepEqual(wolfStep.map(s => s.seat), [2, 3, 4, 5], '白狼王和狼队同一步行动');
    assert.equal(game._nightVictim, 9);
});

test('预言家的查验结果只存在于自己的视图', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.phase !== 'night', night({
        wolfTeam: {type: 'kill', target: 9},
        seer: {type: 'check', target: 1}
    }));

    const seerView = game.viewFor(4);
    assert.deepEqual(seerView.private.checks, [{seat: 1, result: '狼人'}]);

    const otherView = game.viewFor(7);
    assert.deepEqual(otherView.private, {});
});

test('女巫的当晚被刀者只存在于自己的视图', () => {
    const game = makeGame(NINE);
    let witchView = null;
    playUntil(game, g => g.phase !== 'night', p => {
        if (p.stepId === 'witch') {
            witchView = game.viewFor(p.seat);
        }
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 9};
        }
        return fallbackIntent(p);
    });
    assert.equal(witchView.private.tonightVictim, 9);
    assert.deepEqual(game.viewFor(7).private, {});
});

/* ------------------------------------------------------------------ */
/* 冒烟：整局能跑完                                                     */
/* ------------------------------------------------------------------ */

test('9 人局可以完整跑完并分出胜负', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.winner !== null, p => {
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'vote') {
            return {target: null};
        }
        return fallbackIntent(p);
    });
    assert.ok(game.winner === 'good' || game.winner === 'wolf');
    assert.equal(game.phase, 'over');
});

test('12 人局可以完整跑完并分出胜负', () => {
    const game = makeGame(TWELVE);
    playUntil(game, g => g.winner !== null, p => {
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'vote') {
            return {target: null};
        }
        return fallbackIntent(p);
    });
    assert.ok(game.winner === 'good' || game.winner === 'wolf');
});
/* ------------------------------------------------------------------ */
/* 白天任意时刻自爆（RULES.md 3.1 / 3.2 / 4.2）                        */
/* ------------------------------------------------------------------ */

/** 指定每个座位的角色，并指定人类坐几号。 */
function gameWithHuman(roleIds, humanSeat, config = {sheriff: false}) {
    return new WerewolfGame({
        preset: presetFrom(roleIds),
        players: roleIds.map((roleId, i) => ({
            name: `${i + 1} 号`,
            isHuman: i + 1 === humanSeat,
            roleId
        })),
        humanSeat,
        seed: 1,
        config
    });
}

/** 推到第 1 天的白天。 */
function toDay(game) {
    playUntil(game, g => g.phase === 'day', fallbackIntent);
    return game;
}

/** 白狼王坐 5 号的 12 人局，人类就是白狼王，已经天亮了。 */
const KING_IS_HUMAN = () => toDay(gameWithHuman(TWELVE, 5));

/** 推到「有别人正在待决策」的时刻。 */
function untilOthersPending(game) {
    playUntil(game, g => {
        const p = g.pending();
        return g.phase === 'day' && p != null && p.seat !== 5;
    }, fallbackIntent);
}

test('人类坐几号就是几号（humanSeat 生效）', () => {
    const game = KING_IS_HUMAN();
    assert.equal(game.player(5).isHuman, true);
    assert.equal(game.player(1).isHuman, false);
    assert.equal(game.humanSeat, 5);
});

test('白天任意时刻都能自爆，不要求「现在轮到你」', () => {
    const game = KING_IS_HUMAN();
    assert.equal(game.canSelfDestructNow(5), true, '白天一开始就允许自爆');

    untilOthersPending(game);
    const pending = game.pending();
    assert.ok(pending && pending.seat !== 5, '此刻轮到的不是人类');
    assert.equal(game.canSelfDestructNow(5), true, '别人的待决策不该挡住自爆');

    assert.equal(game.selfDestruct(5, null).ok, false, '白狼王自爆必须带人');
    assert.equal(game.selfDestruct(5, 9).ok, true);
    assert.equal(game.phase, 'night', '自爆立刻结束白天，直接进入夜晚');
    assert.equal(game.round, 2);
});

test('自爆打断别人的待决策是安全的（本白天已经结束）', () => {
    const game = KING_IS_HUMAN();
    untilOthersPending(game);
    assert.ok(game.pending() != null);

    const stale = game.pending();
    game.selfDestruct(5, 9);
    const now = game.pending();
    // 白天已经结束，剩下的只可能是新一夜的行动，不会是白天那个待决策
    assert.ok(now == null || now.kind === 'night', `不该残留白天的待决策: ${JSON.stringify(now)}`);
    assert.notEqual(now && now.stepId, stale.stepId);
    assert.equal(game.phase, 'night');
});

test('白狼王自爆不能带走自己或队友', () => {
    const game = KING_IS_HUMAN();
    assert.equal(game.selfDestruct(5, 5).ok, false, '不能带走自己');
    assert.equal(game.selfDestruct(5, 2).ok, false, '不能带走狼队友');
    assert.equal(game.selfDestruct(5, 99).ok, false, '不能带走不存在的座位');
    assert.equal(game.isAlive(5), true, '失败的自爆不产生任何效果');
    assert.equal(game.phase, 'day', '失败的自爆不结束白天');
});

test('普通狼人自爆不需要目标', () => {
    const game = toDay(gameWithHuman(NINE, 1));   // 1 号是狼人
    assert.equal(game.campOf(1), 'wolf');
    assert.equal(game.canSelfDestructNow(1), true);

    const result = game.selfDestruct(1, null);
    assert.equal(result.ok, true);
    assert.equal(game.isAlive(1), false);
    assert.equal(game.phase, 'night');
});

test('夜晚不能自爆', () => {
    const game = gameWithHuman(TWELVE, 5);   // 刚开局，天还没亮
    assert.equal(game.phase, 'night');
    assert.equal(game.canSelfDestructNow(5), false, '夜晚不允许自爆');
    assert.equal(game.selfDestruct(5, 9).ok, false);
});

test('出局的人不能自爆', () => {
    const game = toDay(gameWithHuman(NINE, 7));
    const wolfGame = toDay(gameWithHuman(NINE, 1));
    wolfGame.selfDestruct(1, null);
    assert.equal(wolfGame.canSelfDestructNow(1), false, '自爆过的人不能再自爆');
    assert.equal(game.viewFor(7).canSelfDestruct, false, '村民本来就不能自爆');
});

test('人类狼人不会被弹「自爆/放弃」的选择题', () => {
    const game = toDay(gameWithHuman(NINE, 1));
    const seen = [];
    playUntil(game, g => g.phase === 'day' && g.round >= 2, p => {
        seen.push(p);
        return fallbackIntent(p);
    });
    const asked = seen.filter(p => p.kind === 'dayAbility' && p.seat === 1);
    assert.deepEqual(asked, [], '人类不该被自爆窗口打断——他随时可以按界面上的自爆');
});

test('viewFor 暴露自爆能力，好人永远拿不到', () => {
    const king = KING_IS_HUMAN();
    assert.equal(king.viewFor(5).canSelfDestruct, true);
    assert.equal(king.viewFor(5).selfDestructTakesTarget, true);

    const wolf = toDay(gameWithHuman(NINE, 1));
    assert.equal(wolf.viewFor(1).canSelfDestruct, true);
    assert.equal(wolf.viewFor(1).selfDestructTakesTarget, false);

    const good = toDay(gameWithHuman(NINE, 4));   // 4 号是预言家
    assert.equal(good.viewFor(4).canSelfDestruct, false, '好人不能自爆');
    assert.equal(good.viewFor(4).selfDestructTakesTarget, false);
});

/* ------------------------------------------------------------------ */
/* 过程记录：参选与票型必须可见（RULES.md 第 7 节）                     */
/* ------------------------------------------------------------------ */

test('上警竞选会把「参选 / 放弃」写进日志', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.sheriff != null || g.round > 1, p => {
        if (p.kind === 'night') {
            return avoidFirstNightKill(p);
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat <= 2 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            return {type: 'withdraw', speech: '我退警。'};
        }
        return fallbackIntent(p);
    });

    const campaign = game.log.filter(l => l.kind === 'campaign');
    const choices = campaign.find(l => l.text.startsWith('参选：'));
    assert.ok(choices, '参选情况要单独一行');
    assert.ok(choices.text.includes('参选：1、2 号'), `参选名单，实际：${choices.text}`);
    assert.ok(choices.text.includes('放弃：'), `放弃名单，实际：${choices.text}`);
    assert.ok(campaign.some(l => l.text.includes('退警')), '退警要记');
});

test('警长投票与放逐投票都会记录票型', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.round >= 2, p => {
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat === 1 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'sheriffVote') {
            return {target: 1};
        }
        if (p.kind === 'vote') {
            return {target: 2};
        }
        return fallbackIntent(p);
    });

    const votes = game.log.filter(l => l.kind === 'vote');
    assert.ok(votes.some(l => l.text.startsWith('警长投票：')), '警长投票要有票型');
    assert.ok(votes.some(l => l.text.startsWith('投票：')), '放逐投票要有票型');
    assert.ok(votes.some(l => l.text.includes('→')), '票型要能看出谁投了谁');
});

/* ------------------------------------------------------------------ */
/* 人类发言：自报身份必须被引擎看懂（RULES.md 第 7 节）                 */
/* ------------------------------------------------------------------ */

/** 推到人类（1 号）的上警发言。 */
function toHumanCampaignSpeech(game) {
    playUntil(game, g => {
        const p = g.pending();
        return p != null && p.kind === 'speech' && p.stage === 'campaignSpeech' && p.seat === 1;
    }, p => {
        if (p.kind === 'night') {
            return avoidFirstNightKill(p);
        }
        if (p.kind === 'campaign') {
            return p.seat === 1 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });
    return game;
}

/** 首夜别刀 1、2 号——测试要留着他们上警。 */
function avoidFirstNightKill(p) {
    const kills = p.options.filter(o => o.type === 'kill');
    return kills.length ? kills[kills.length - 1] : p.options[0];
}

test('人类发言里自报的身份会落成公开起跳声明', () => {
    const game = toHumanCampaignSpeech(gameWithHuman(TWELVE, 1, {sheriff: true}));

    // stance 由大模型读出来（ai/speech/extract.js），引擎不猜
    const r = game.act(1, {
        speech: '我是预言家，昨晚验 3 号是狼人。这轮我投 3 号。',
        stance: {self: 'seer', check: {target: 3, result: '狼人'}, vote: 3}
    });
    assert.equal(r.ok, true, r.reason);

    const claim = game.events.find(e => e.type === 'claim' && e.seat === 1);
    assert.ok(claim, '发言里的「我是预言家」要变成 claim 事件，否则 AI 看不见');
    assert.equal(claim.roleId, 'seer');
    assert.equal(claim.target, 3);
    assert.equal(claim.result, '狼人');

    assert.ok(
        game.log.some(l => l.text === '1 号起跳 预言家，验 3 号是狼人'),
        '日志里要能看到这条起跳'
    );
});

test('人类发言里的身份会被记进 stance，不再永远是 none', () => {
    const game = toHumanCampaignSpeech(gameWithHuman(TWELVE, 1, {sheriff: true}));
    game.act(1, {speech: '我是女巫，这轮我投 3 号。', stance: {self: 'witch', vote: 3}});

    const speech = game.events.find(e => e.type === 'speech' && e.seat === 1);
    assert.ok(speech, '要有 speech 事件');
    assert.equal(speech.stance.self, 'witch', '前端不再硬编码 none，引擎从原文解析');
    assert.equal(speech.stance.vote, 3);
});

test('人类重复自报同一个身份不会记出两条起跳', () => {
    const game = toHumanCampaignSpeech(gameWithHuman(TWELVE, 1, {sheriff: true}));
    const intent = {speech: '我是预言家，验 3 号是狼人。', stance: {self: 'seer', check: {target: 3, result: '狼人'}}};
    game.act(1, intent);

    const claims = game.events.filter(
        e => e.type === 'claim' && e.seat === 1 && e.roleId === 'seer'
    );
    assert.equal(claims.length, 1, '同一条声明只记一次，否则「支持人数」会失真');
});

test('引擎不自己猜身份：没有大模型给的 stance 就不记起跳', () => {
    const game = toHumanCampaignSpeech(gameWithHuman(TWELVE, 1, {sheriff: true}));
    game.act(1, {speech: '我是预言家，验 3 号是狼人。'});

    assert.equal(
        game.events.some(e => e.type === 'claim' && e.seat === 1),
        false,
        '语义解析是大模型的活，引擎不许用关键词硬猜'
    );
});

test('上警竞选结束会单独列出上警名单与警下名单', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.sheriff != null || g.round > 1, p => {
        if (p.kind === 'night') {
            return avoidFirstNightKill(p);
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat <= 2 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            return {type: 'speech', speech: '我上警，我是村民，听安排。'};
        }
        return fallbackIntent(p);
    });

    const line = game.log.find(l => l.text.startsWith('上警：'));
    assert.ok(line, '要有单独一行上警名单');
    assert.ok(line.text.includes('上警：1、2 号'), `名单里要有参选人，实际：${line.text}`);
    assert.ok(line.text.includes('警下：'), '还要能看出谁在警下');
});

test('退警也是一次发言：日志里要能看到他说了什么', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.sheriff != null || g.round > 1, p => {
        if (p.kind === 'night') {
            return avoidFirstNightKill(p);
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat <= 2 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            return {type: 'withdraw', speech: '我是村民，警徽给他，我退警。'};
        }
        return fallbackIntent(p);
    });

    const line = game.log.find(l => l.text.includes('退警'));
    assert.ok(line, '要有退警记录');
    assert.ok(line.text.includes('我是村民'), `退警要带上他说了什么，实际：${line.text}`);
});

test('死讯在警长选出来之后才公布', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.log.some(l => l.text.startsWith('昨晚')), p => {
        if (p.kind === 'night') {
            return avoidFirstNightKill(p);
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat === 1 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'sheriffVote') {
            return {target: 1};
        }
        return fallbackIntent(p);
    });

    const text = l => game.log.findIndex(x => x.text === l);
    const campaign = game.log.findIndex(l => l.text.startsWith('参选：'));
    const badge = game.log.findIndex(l => l.text.includes('当选警长') || l.text.includes('无人当选'));
    const deaths = game.log.findIndex(l => l.text.startsWith('昨晚'));

    assert.ok(campaign >= 0, '要有参选记录');
    assert.ok(badge > campaign, `警长要先选出来（参选 ${campaign} / 当选 ${badge}）`);
    assert.ok(deaths > badge, `死讯要等警长选完才公布（当选 ${badge} / 死讯 ${deaths}）`);
});

test('退警的人单独列进上警名单，并且不算警下', () => {
    const game = makeGame(NINE);
    playUntil(game, g => g.sheriff != null, p => {
        if (p.kind === 'night') {
            return avoidFirstNightKill(p);
        }
        if (p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat <= 2 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            return p.seat === 1
                ? {type: 'withdraw', speech: '我退警。'}
                : {type: 'speech', speech: '我上警，我是村民，听安排。'};
        }
        if (p.kind === 'sheriffVote') {
            return {target: 2};
        }
        return fallbackIntent(p);
    });

    const list = game.events.find(e => e.type === 'campaignList');
    assert.deepEqual(list.withdrawn, [1], '退警的人要单独成列');
    assert.equal(list.voters.includes(1), false, '退警的人不算警下，不能投警长');

    const line = game.log.find(l => l.text.startsWith('上警：'));
    assert.ok(line.text.includes('退警：1 号'), `日志里要能看到退警的人，实际：${line.text}`);
});

test('第一天夜里死的猎人要等警长选完才能开枪', () => {
    const game = makeGame(NINE);
    const order = [];
    playUntil(game, g => g.over || order.includes('shot'), p => {
        if (p.kind === 'deathAbility') {
            order.push('shot');
            return {type: 'shoot', target: 1};
        }
        if (p.kind === 'campaign' || p.kind === 'sheriffVote') {
            order.push(p.kind);
        }
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 6};      // 6 号是猎人，第一夜被刀
        }
        if (p.stepId === 'witch' || p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        return fallbackIntent(p);
    });

    assert.ok(order.includes('shot'), '猎人死后应出现开枪决策');
    assert.ok(order.includes('campaign'), '第一天要先走警长竞选');
    assert.ok(
        order.indexOf('campaign') < order.indexOf('shot'),
        `开枪必须排在竞选之后，实际顺序：${order.join(' → ')}`
    );

    // 开枪时死讯已经公布，日志里「昨晚死亡」要排在「开枪」前面
    const death = game.log.findIndex(l => l.text.startsWith('昨晚死亡'));
    const shoot = game.log.findIndex(l => l.text.includes('开枪带走'));
    assert.ok(death >= 0 && shoot > death, `日志顺序不对：${game.log.map(l => l.text).join(' / ')}`);
});

/* ------------------------------------------------------------------ */
/* 首夜死亡延后结算                                                     */
/* ------------------------------------------------------------------ */

test('首夜被狼刀的人能上警、能发言、能投警徽，警长选完才死', () => {
    const game = makeGame(NINE);          // 7 号是村民，首夜被刀
    const order = [];
    let aliveAtCampaign = null;
    let aliveAtSheriffVote = null;

    playUntil(game, g => g.phase === 'day' && !g._pendingDeaths.length, p => {
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 7};
        }
        if (p.stepId === 'witch' || p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            order.push(`campaign:${p.seat}`);
            if (p.seat === 7) {
                aliveAtCampaign = game.isAlive(7);
                return {type: 'run'};
            }
            return {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            order.push(`campaignSpeech:${p.seat}`);
            return {
                speech: '我上警，我是好人，先听听后面怎么跳。',
                stance: {self: 'none', suspects: [], trusts: [], steps_on: [], vote: null}
            };
        }
        if (p.kind === 'sheriffVote') {
            if (aliveAtSheriffVote === null) {
                aliveAtSheriffVote = game.isAlive(7);
            }
            order.push(`sheriffVote:${p.seat}`);
            return {target: 7};
        }
        return passDay(p);
    });

    assert.equal(aliveAtCampaign, true, '7 号首夜被刀，上警竞选时还活着');
    assert.equal(aliveAtSheriffVote, true, '7 号警徽投票时还活着');
    assert.ok(order.includes('campaign:7'), '7 号要被问到参不参选');
    assert.ok(order.includes('campaignSpeech:7'), '7 号要能上警发言');
    assert.ok(order.includes('sheriffVote:1'), '警下玩家要能投票');
    assert.equal(game.isAlive(7), false, '警长选完之后 7 号才真死');

    const elected = game.log.findIndex(l => l.text.includes('当选警长'));
    const dead = game.log.findIndex(l => l.text.startsWith('昨晚死亡'));
    assert.ok(elected >= 0, `日志里应有当选记录：${game.log.map(l => l.text).join(' / ')}`);
    assert.ok(dead > elected, `死讯必须排在警长选出之后：${game.log.map(l => l.text).join(' / ')}`);
});

test('首夜被刀的人退警后就不能投警徽了', () => {
    const game = makeGame(NINE);
    const voters = [];

    playUntil(game, g => g.phase === 'day' && !g._pendingDeaths.length, p => {
        if (p.stepId === 'wolfTeam') {
            return {type: 'kill', target: 7};
        }
        if (p.stepId === 'witch' || p.kind === 'dayAbility') {
            return {type: 'none'};
        }
        if (p.kind === 'campaign') {
            return p.seat === 7 ? {type: 'run'} : {type: 'none'};
        }
        if (p.kind === 'speech' && p.stage === 'campaignSpeech') {
            return {type: 'withdraw', speech: '我退警。'};
        }
        if (p.kind === 'sheriffVote') {
            voters.push(p.seat);
            return {target: null};
        }
        return passDay(p);
    });

    assert.equal(voters.includes(7), false, '退警的 7 号不能投警徽');
    assert.equal(game.isAlive(7), false, '警长选完 7 号才死');
});
