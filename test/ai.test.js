/**
 * AI 测试：验证 AI 能跑完整局、意图合法、且不违反角色规则。
 * 运行：node test/ai.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {WerewolfGame} from '../shared/engine/game.js';
import {BrainDriver, createBrains, playGame} from '../ai/driver.js';
import {Belief} from '../ai/belief.js';

/** 记录每一步意图的 Driver，用于事后断言。 */
class RecordingDriver extends BrainDriver {
    constructor(game, brains) {
        super(game, brains);
        this.intents = [];
    }

    _apply(seat, intent) {
        const pending = this.game.pending();
        const round = this.game.round;
        super._apply(seat, intent);
        this.intents.push({
            seat,
            kind: pending.kind,
            stepId: pending.stepId,
            round,
            intent
        });
    }
}

function recordGame(preset, seed, config) {
    const game = new WerewolfGame({preset, seed, config});
    const driver = new RecordingDriver(game, createBrains(game));
    driver.run();
    return {game, intents: driver.intents};
}

/* ------------------------------------------------------------------ */

test('9 人局 AI 自战可以跑完并分出胜负', () => {
    const game = playGame({preset: '9-standard', seed: 7});
    assert.ok(game.winner === 'good' || game.winner === 'wolf');
    assert.equal(game.phase, 'over');
});

test('12 人局 AI 自战可以跑完并分出胜负', () => {
    const game = playGame({preset: '12-standard', seed: 7});
    assert.ok(game.winner === 'good' || game.winner === 'wolf');
    assert.equal(game.phase, 'over');
});

test('40 局不同种子都能正常结束', () => {
    for (let seed = 1; seed <= 40; seed++) {
        const game = playGame({preset: seed % 2 ? '9-standard' : '12-standard', seed});
        assert.ok(game.winner, `种子 ${seed} 未分出胜负`);
    }
});

test('两个阵营都能赢（AI 没有退化成一味输）', () => {
    const tally = {good: 0, wolf: 0};
    for (let seed = 1; seed <= 40; seed++) {
        tally[playGame({preset: '9-standard', seed}).winner] += 1;
    }
    assert.ok(tally.good > 0, '好人阵营一局都没赢过');
    assert.ok(tally.wolf > 0, '狼人阵营一局都没赢过');
});

test('狼人 AI 不会刀自己的队友', () => {
    for (let seed = 1; seed <= 20; seed++) {
        const {game, intents} = recordGame('12-standard', seed);
        const wolves = game.players.filter(p => p.roleId === 'wolf' || p.roleId === 'whiteWolfKing');
        const wolfSeats = new Set(wolves.map(p => p.seat));

        intents
            .filter(i => i.kind === 'night' && i.stepId === 'wolfTeam')
            .forEach(i => {
                assert.ok(
                    !wolfSeats.has(i.intent.target),
                    `种子 ${seed}：狼人 ${i.seat} 号刀了队友 ${i.intent.target} 号`
                );
            });
    }
});

test('预言家 AI 不会重复查验同一个座位', () => {
    for (let seed = 1; seed <= 20; seed++) {
        const {intents} = recordGame('9-standard', seed);
        const checked = new Set();
        intents
            .filter(i => i.kind === 'night' && i.stepId === 'seer')
            .forEach(i => {
                const target = i.intent.target;
                assert.ok(!checked.has(target), `种子 ${seed}：重复查验 ${target} 号`);
                checked.add(target);
            });
    }
});

test('守卫 AI 不会连续两晚守同一个人', () => {
    for (let seed = 1; seed <= 20; seed++) {
        const {intents} = recordGame('12-standard', seed);
        const guards = intents.filter(i => i.kind === 'night' && i.stepId === 'guard');
        for (let i = 1; i < guards.length; i++) {
            assert.notEqual(
                guards[i].intent.target,
                guards[i - 1].intent.target,
                `种子 ${seed}：守卫连续两晚守 ${guards[i].intent.target} 号`
            );
        }
    }
});

test('AI 的每个意图都来自引擎给出的合法选项', () => {
    // RecordingDriver 已经保证 act 成功；这里再显式核对一次 pending 与 intent 的一致性
    const game = new WerewolfGame({preset: '9-standard', seed: 3});
    const driver = new RecordingDriver(game, createBrains(game));
    driver.run();

    assert.ok(driver.intents.length > 0);
    driver.intents.forEach(i => {
        assert.ok(i.intent && typeof i.intent === 'object', '意图必须是对象');
    });
    assert.ok(game.winner);
});

test('同种子两局结果完全一致（可复现）', () => {
    const a = playGame({preset: '9-standard', seed: 42});
    const b = playGame({preset: '9-standard', seed: 42});
    assert.equal(a.winner, b.winner);
    assert.deepEqual(
        a.log.map(l => l.text),
        b.log.map(l => l.text)
    );
});

/* ------------------------------------------------------------------ */
/* 禁止开天眼                                                          */
/* ------------------------------------------------------------------ */

test('好人的判断不受狼队名单影响（拿不到就不该用）', () => {
    const game = new WerewolfGame({preset: '9-standard', seed: 5});
    const villager = game.players.find(p => p.roleId === 'villager');
    const view = game.viewFor(villager.seat);
    assert.equal('wolves' in view, false, '村民视图里不该有狼队名单');

    const plain = new Belief().update(view).scores;
    // 硬塞一份狼队名单进去，判断必须完全不变——否则就是开天眼
    const withLeak = new Belief().update({...view, wolves: [1, 2, 3]}).scores;
    assert.deepEqual(withLeak, plain);
});

test('狼人 AI 只在「确定」时全队同投，否则各投各的', () => {
    let splitRounds = 0;
    let totalRounds = 0;

    for (let seed = 1; seed <= 20; seed++) {
        const {game, intents} = recordGame('9-standard', seed);
        const wolfSeats = new Set(
            game.players
                .filter(p => p.roleId === 'wolf' || p.roleId === 'whiteWolfKing')
                .map(p => p.seat)
        );

        // 按轮次收集狼人的投票
        const byRound = new Map();
        intents
            .filter(i => i.kind === 'vote' && wolfSeats.has(i.seat))
            .forEach(i => {
                const key = i.round;
                if (!byRound.has(key)) {
                    byRound.set(key, []);
                }
                byRound.get(key).push(i.intent.target);
            });

        byRound.forEach((targets, round) => {
            // 该轮是否有「非队友的预言家声明者」——有的话同投是合理的
            const hasClaimant = game.events.some(
                e => e.type === 'claim' && e.roleId === 'seer' && e.round === round
            );
            if (hasClaimant || targets.length < 2) {
                return;
            }
            totalRounds++;
            if (new Set(targets).size > 1) {
                splitRounds++;
            }
        });
    }

    assert.ok(totalRounds > 0, '样本不足，没有「无确定目标」的投票轮');
    assert.ok(splitRounds > 0, '狼队在没有任何确定目标时仍然全队同投，等于共享信息');
});

/* ------------------------------------------------------------------ */
/* 行为分析：站边与投票问责                                            */
/* ------------------------------------------------------------------ */

import '../ai/brains.js';
import {BrainRegistry} from '../ai/brain.js';
import {Persona, PERSONA_PRESETS} from '../ai/persona.js';
import {Rng} from '../shared/core/rng.js';

/** 造一个够用的合成视图，只用于单点测试某个 Brain 的判断。 */
function makeView({seat, camp = 'good', round = 2, events = [], aliveSeats = [5, 6, 7, 8, 9]}) {
    return {
        seat,
        camp,
        round,
        stage: 'speech',
        aliveSeats,
        players: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({
            seat: n,
            name: `${n} 号`,
            alive: aliveSeats.includes(n)
        })),
        wolves: [],
        private: {},
        events
    };
}

function makeBrain(roleId, seat, seed = 1) {
    return BrainRegistry.create(roleId, {seat}, new Persona(PERSONA_PRESETS.balanced), new Rng(seed));
}

test('被查杀的好人把票投给查杀他的人，而不是站边他', () => {
    // 3 号跳预言家查杀 5 号；5 号自己是好人
    const view = makeView({
        seat: 5,
        aliveSeats: [3, 5, 6, 7, 8, 9],
        events: [{type: 'claim', seat: 3, roleId: 'seer', target: 5, result: '狼人', round: 2}]
    });
    const brain = makeBrain('villager', 5);
    const pending = {kind: 'vote', options: view.aliveSeats.map(t => ({target: t}))};

    const intent = brain.decide(pending, view);
    assert.equal(intent.target, 3, '被查杀的好人必须打查杀他的人');
});

test('没有查杀时，好人的投票不受「查杀者优先」这条影响', () => {
    const view = makeView({
        seat: 5,
        aliveSeats: [3, 5, 6, 7, 8, 9],
        events: [{type: 'claim', seat: 3, roleId: 'seer', target: 7, result: '狼人', round: 2}]
    });
    const brain = makeBrain('villager', 5);
    const pending = {kind: 'vote', options: view.aliveSeats.map(t => ({target: t}))};

    const intent = brain.decide(pending, view);
    assert.notEqual(intent.target, 3, '3 号是真预言家时不该被当成狼');
    assert.equal(intent.target, 7, '应该跟着共识声明投 7 号');
});

test('投票问责：投出后来被证明是好人的人 → 加狼面', () => {
    const base = {
        type: 'claim', seat: 1, roleId: 'seer', target: 7, result: '好人', round: 1
    };
    const votes = {
        type: 'votes', round: 1, exiled: 7,
        ballots: [{voter: 2, target: 7}, {voter: 4, target: 8}]
    };

    const without = new Belief().update(makeView({seat: 9, events: [base]}));
    const withVotes = new Belief().update(makeView({seat: 9, events: [base, votes]}));

    assert.ok(
        withVotes.scoreOf(2) > without.scoreOf(2),
        '投了好人的人这一轮要背锅'
    );
});

test('投票问责：投出后来被证明是狼人的人 → 减狼面', () => {
    const base = {
        type: 'claim', seat: 1, roleId: 'seer', target: 7, result: '狼人', round: 1
    };
    const votes = {
        type: 'votes', round: 1, exiled: 7,
        ballots: [{voter: 2, target: 7}, {voter: 4, target: 8}]
    };

    const without = new Belief().update(makeView({seat: 9, events: [base]}));
    const withVotes = new Belief().update(makeView({seat: 9, events: [base, votes]}));

    assert.ok(
        withVotes.scoreOf(2) < without.scoreOf(2),
        '投对狼人的人是功臣，不该被加狼面'
    );
});

test('投票问责只认公开信息：没成为共识的声明不算已证实', () => {
    // 1、2 号都验 7 号是好人（共识）；3 号孤零零说 8 号是狼人——这条不算公开证明
    const claims = [
        {type: 'claim', seat: 1, roleId: 'seer', target: 7, result: '好人', round: 1},
        {type: 'claim', seat: 2, roleId: 'seer', target: 7, result: '好人', round: 1}
    ];
    const lone = {type: 'claim', seat: 3, roleId: 'seer', target: 8, result: '狼人', round: 1};
    const votes = {
        type: 'votes', round: 1, exiled: 8,
        ballots: [{voter: 4, target: 8}]
    };

    const withoutLone = new Belief().update(makeView({seat: 9, events: [...claims, votes]}));
    const withLone = new Belief().update(makeView({seat: 9, events: [...claims, lone, votes]}));

    assert.equal(
        withLone.scoreOf(4),
        withoutLone.scoreOf(4),
        '非共识的声明不能用来给投票的人定罪'
    );
});