/**
 * 发言层测试：引擎的 speech 阶段、模板兜底、LLM 校验与回退。
 * 运行：node test/speech.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {WerewolfGame} from '../shared/engine/game.js';
import {PRESETS} from '../shared/core/presets.js';
import {SpeechContext} from '../ai/speech/context.js';
import {PromptBuilder} from '../ai/speech/prompt.js';
import {TemplateSpeaker} from '../ai/speech/template.js';
import {LlmSpeaker} from '../ai/speech/llm.js';
import {CliProvider} from '../ai/speech/provider.js';
import {SPEECH_SCHEMA} from '../ai/speech/schema.js';

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

/** 把流程推到发言阶段用的意图：不自爆、不弃权之外随便走。 */
function stepIntent(p) {
    if (p.kind === 'speech') {
        return {
            speech: `${p.seat} 号：我过，先听大家的。`,
            stance: {self: 'none', suspects: [], trusts: [], steps_on: [], vote: null}
        };
    }
    if (p.kind === 'dayAbility') {
        return {type: 'none'};
    }
    if (p.kind === 'vote') {
        return {target: null};
    }
    return p.options[0];
}

function makeGame(roleIds, config = {}) {
    const counts = new Map();
    roleIds.forEach(id => counts.set(id, (counts.get(id) || 0) + 1));
    return new WerewolfGame({
        preset: {
            id: 'test',
            name: 'test',
            seats: roleIds.length,
            roles: [...counts.entries()].map(([id, n]) => ({id, n}))
        },
        players: roleIds.map((roleId, i) => ({name: `${i + 1} 号`, isHuman: false, roleId})),
        seed: 1,
        config
    });
}

/** 推到第一个「正式发言」pending（跳过上警竞选里的发言），返回 {game, pending}。 */
function reachSpeech(game) {
    for (let i = 0; i < 500; i++) {
        const p = game.pending();
        if (!p) {
            break;
        }
        if (p.kind === 'speech' && p.stage !== 'campaignSpeech') {
            return p;
        }
        game.act(p.seat, stepIntent(p));
    }
    return null;
}

/** 一个只会返回固定文本的假 provider。 */
class StubProvider {
    constructor(text) {
        this.text = text;
        this.calls = 0;
    }

    async complete() {
        this.calls += 1;
        if (this.text instanceof Error) {
            throw this.text;
        }
        return this.text;
    }
}

const NINE = [
    'wolf', 'wolf', 'wolf',
    'seer', 'witch', 'hunter',
    'villager', 'villager', 'villager'
];

const TWELVE = [
    'guard',
    'wolf', 'wolf', 'wolf',
    'whiteWolfKing',
    'seer', 'witch', 'hunter',
    'villager', 'villager', 'villager', 'villager'
];

/* ------------------------------------------------------------------ */
/* 引擎                                                                */
/* ------------------------------------------------------------------ */

test('白天发言阶段会产生 speech 事件并写日志', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    assert.ok(pending, '没有进入发言阶段');
    assert.equal(pending.kind, 'speech');

    const r = game.act(pending.seat, {
        speech: '我是好人，这轮我投 1 号。',
        stance: {self: 'none', suspects: [{seat: 1, reason: '发言划水'}], trusts: [], steps_on: [1], vote: 1}
    });
    assert.equal(r.ok, true);

    const event = game.events.find(e => e.type === 'speech' && e.stage === 'speech');
    assert.ok(event, '没有产生 speech 事件');
    assert.equal(event.seat, pending.seat);
    assert.equal(event.stance.vote, 1);
    assert.ok(game.log.some(l => l.kind === 'speech' && l.text.includes('我是好人')));
});

test('发言内容不能为空', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    assert.equal(game.act(pending.seat, {speech: '   '}).ok, false);
    assert.equal(game.act(pending.seat, {type: 'speech'}).ok, false);
});

test('发言顺序从「昨晚最小死亡号的下一号」开始', () => {
    const game = makeGame(NINE);
    // 手动把昨晚死亡设成 4 号，模拟第二天的发言起点
    game._nightDeaths = [4];
    game._startSpeech();
    assert.deepEqual(game._speechOrder, [5, 6, 7, 8, 9, 1, 2, 3, 4]);
});

/* ------------------------------------------------------------------ */
/* 模板兜底                                                            */
/* ------------------------------------------------------------------ */

test('模板发言：被查杀时打查杀他的人，不站边', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const ctx = new SpeechContext(game.viewFor(pending.seat), pending);

    // 伪造一条「3 号查杀我」的公开声明
    ctx.view.events.push({type: 'claim', seat: 3, roleId: 'seer', target: ctx.seat, result: '狼人', round: 1});

    const out = new TemplateSpeaker().speak(ctx);
    assert.equal(out.stance.vote, 3, '被查杀必须投查杀他的人');
    assert.deepEqual(out.stance.steps_on, [3]);
    assert.ok(out.speech.includes('3 号'));
});

/* ------------------------------------------------------------------ */
/* 上警发言：必须接住前面的人                                          */
/* ------------------------------------------------------------------ */

function ctxFor(game, seat, stage = 'speech') {
    return new SpeechContext(game.viewFor(seat), {seat, stage, options: [{type: 'speech'}]});
}

function campaignSpeech(seat, self, text) {
    return {
        type: 'speech',
        seat,
        stage: 'campaignSpeech',
        text,
        stance: {self, suspects: [], trusts: [], steps_on: [], vote: null}
    };
}

test('模板上警发言：第一个上警的村民不抢警徽', () => {
    const ctx = ctxFor(makeGame(NINE), 7, 'campaignSpeech');   // 7 号是村民
    const out = new TemplateSpeaker().speak(ctx);

    assert.ok(!out.speech.includes('警徽给我'), '村民不该说「警徽给我」');
    assert.ok(out.speech.includes('我是村民'));
    assert.equal(out.type, undefined, '第一个上警不退换警');
    assert.deepEqual(out.stance.suspects, [], '没有信息就不该硬点人');
});

test('模板上警发言：前面跳了神职就退警', () => {
    const ctx = ctxFor(makeGame(NINE), 7, 'campaignSpeech');
    ctx.view.events.push(campaignSpeech(4, 'seer', '我是预言家，警徽给我，我带队。'));

    const out = new TemplateSpeaker().speak(ctx);
    assert.equal(out.type, 'withdraw', '前面跳神职，后面的人应该放手');
    assert.ok(out.speech.includes('4 号'));
    assert.deepEqual(out.stance.trusts, [4]);
});

test('模板上警发言：前面只报身份不给理由就踩他', () => {
    const ctx = ctxFor(makeGame(NINE), 7, 'campaignSpeech');
    ctx.view.events.push(campaignSpeech(4, 'villager', '我是村民，警徽给我。'));

    const out = new TemplateSpeaker().speak(ctx);
    assert.notEqual(out.type, 'withdraw');
    assert.equal(out.stance.suspects[0].seat, 4, '踩前面那个没给理由的人');
    assert.deepEqual(out.stance.steps_on, [4]);
    assert.ok(out.speech.includes('4 号'));
});

test('模板常规发言会回应上一位发言者', () => {
    const ctx = ctxFor(makeGame(NINE), 7);
    ctx.view.events.push({
        type: 'speech',
        seat: 4,
        stage: 'speech',
        text: '我是预言家，昨晚验了 5 号是狼人，这轮我投 5 号。',
        stance: {self: 'seer', suspects: [{seat: 5, reason: '验人结果'}], trusts: [], steps_on: [5], vote: 5}
    });

    const out = new TemplateSpeaker().speak(ctx);
    assert.ok(out.speech.includes('4 号刚才说'), '必须引用上一位的话');
});

/* ------------------------------------------------------------------ */
/* LLM 校验与回退                                                      */
/* ------------------------------------------------------------------ */

function ctxOf(game) {
    const pending = reachSpeech(game);
    return new SpeechContext(game.viewFor(pending.seat), pending);
}

test('LLM 返回合法 JSON 时直接使用', async () => {
    const ctx = ctxOf(makeGame(NINE));
    const target = ctx.alive.find(s => s !== ctx.seat);
    const provider = new StubProvider(JSON.stringify({
        speech: `我是村民，我怀疑 ${target} 号。`,
        stance: {self: 'villager', suspects: [{seat: target, reason: '划水'}], trusts: [], steps_on: [target], vote: target}
    }));
    const speaker = new LlmSpeaker({provider, fallback: new TemplateSpeaker()});

    const out = await speaker.speak(ctx);
    assert.equal(out.stance.vote, target);
    assert.equal(speaker.stats.ok, 1);
    assert.equal(speaker.stats.fallback, 0);
});

test('LLM 的 vote 与 suspects 不一致时按 suspects 修正', async () => {
    const ctx = ctxOf(makeGame(NINE));
    const target = ctx.alive.find(s => s !== ctx.seat);
    const other = ctx.alive.find(s => s !== ctx.seat && s !== target);
    const provider = new StubProvider(JSON.stringify({
        speech: `我改主意了，我投 ${other} 号。`,
        stance: {self: 'none', suspects: [{seat: target, reason: '划水'}], trusts: [], steps_on: [], vote: other}
    }));
    const speaker = new LlmSpeaker({provider, fallback: new TemplateSpeaker()});

    const out = await speaker.speak(ctx);
    assert.equal(out.stance.vote, target, 'vote 必须跟 suspects[0] 一致');
    assert.equal(speaker.stats.repaired, 1);
});

test('LLM 输出不可用时回退模板发言', async () => {
    const ctx = ctxOf(makeGame(NINE));
    const provider = new StubProvider(new Error('连接被拒绝'));
    const speaker = new LlmSpeaker({provider, fallback: new TemplateSpeaker(), retries: 0});

    const out = await speaker.speak(ctx);
    assert.ok(out.speech.length > 0, '回退发言不能为空');
    assert.equal(speaker.stats.fallback, 1);
});

test('LLM 输出包了 markdown 围栏也能解析', async () => {
    const ctx = ctxOf(makeGame(NINE));
    const target = ctx.alive.find(s => s !== ctx.seat);
    const provider = new StubProvider('```json\n'
        + JSON.stringify({
            speech: `我投 ${target} 号。`,
            stance: {self: 'none', suspects: [{seat: target, reason: '划水'}], trusts: [], steps_on: [], vote: target}
        }) + '\n```');
    const speaker = new LlmSpeaker({provider, fallback: new TemplateSpeaker()});

    const out = await speaker.speak(ctx);
    assert.equal(out.stance.vote, target);
    assert.equal(speaker.stats.fallback, 0);
});

/* ------------------------------------------------------------------ */
/* 信息隔离                                                            */
/* ------------------------------------------------------------------ */

test('prompt 里不出现别人的私有信息', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const ctx = new SpeechContext(game.viewFor(pending.seat), pending);

    // 别人的验人链根本不在 view 里，这里再显式确认一次
    assert.equal(ctx.view.private.checks, undefined);

    const {system, user} = new PromptBuilder().build(ctx);
    assert.ok(system.includes('不许开天眼'));
    assert.ok(user.includes('公开信息'));
    assert.ok(!user.includes('wolves'), 'prompt 里不该出现狼队名单');
});

test('狼人的 prompt 写明队友身份，包括白狼王', () => {
    const game = makeGame(TWELVE);
    const pending = reachSpeech(game);
    // 2 号是狼，5 号是白狼王
    const wolfPending = {seat: 2, stage: pending.stage, options: pending.options};
    const ctx = new SpeechContext(game.viewFor(2), wolfPending);

    assert.deepEqual(ctx.teammates.map(m => [m.seat, m.roleId]), [
        [3, 'wolf'], [4, 'wolf'], [5, 'whiteWolfKing']
    ]);

    const {user} = new PromptBuilder().build(ctx);
    assert.ok(user.includes('你的身份：狼人（wolf）'));
    assert.ok(user.includes('5 号白狼王'), '普通狼必须知道谁是白狼王');
});

test('发言上下文只暴露公开事件类型', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const ctx = new SpeechContext(game.viewFor(pending.seat), pending);
    ctx.view.events.push({type: 'privateLeak', seat: 99, secret: true});

    const types = new Set(ctx.timeline.map(e => e.type));
    assert.equal(types.has('privateLeak'), false, '私有事件类型不该进时间线');
});

/* ------------------------------------------------------------------ */

test('PRESETS 仍然可用（防止 helpers 改动破坏导入）', () => {
    assert.ok(PRESETS['9-standard']);
});

/* ------------------------------------------------------------------ */
/* 给模型的信息要全（但不能开天眼）                                     */
/* ------------------------------------------------------------------ */

test('prompt 里带上本局游戏规则和角色能力', () => {
    const ctx = ctxOf(new WerewolfGame({preset: '12-standard', seed: 1}));
    const {system} = new PromptBuilder().build(ctx);

    assert.ok(system.includes('【游戏规则】'), '游戏规则要发给模型');
    assert.ok(system.includes('本局板子：12 人标准局'), '要说清本局板子');
    assert.ok(system.includes('守卫：每晚最先盲守一人'), '12 人局要解释守卫');
    assert.ok(system.includes('白狼王：白天自爆必须带走一人'), '12 人局要解释白狼王');
    assert.ok(system.includes('警长投票算 1.5 票'), '警长规则要发给模型');
    assert.ok(system.includes('屠边'), '胜负条件要发给模型');
});

test('9 人局不许出现场上不存在的守卫和白狼王', () => {
    const ctx = ctxOf(new WerewolfGame({preset: '9-standard', seed: 1}));
    const {system} = new PromptBuilder().build(ctx);

    assert.ok(system.includes('本局板子：9 人标准局'));
    assert.ok(!system.includes('白狼王：白天自爆'), '9 人局没有白狼王，别教模型跳这个身份');
    assert.ok(!system.includes('守卫：每晚最先盲守'), '9 人局没有守卫');
    assert.ok(system.includes('本局没有守卫'), '要主动说明缺哪个身份，免得模型脑补');
});

test('公开时间线里带上每个人怎么死的', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const ctx = new SpeechContext(game.viewFor(pending.seat), pending);
    ctx.view.events.push({type: 'deaths', round: 1, seats: [6], causes: [{seat: 6, cause: 'poison'}]});

    const {user} = new PromptBuilder().build(ctx);
    assert.ok(user.includes('6 号（被女巫毒杀）'), `要说明死因，实际：
${user}`);
});

test('警长竞选的票型也会发给模型', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const ctx = new SpeechContext(game.viewFor(pending.seat), pending);
    ctx.view.events.push({type: 'sheriffVotes', round: 1, ballots: [{voter: 3, target: 2}, {voter: 4, target: null}]});

    const {user} = new PromptBuilder().build(ctx);
    assert.ok(user.includes('警长投票（票型：3→2、4 弃票）'), `实际：
${user}`);
});

test('上警名单会进时间线（之前漏了这个事件类型）', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const ctx = new SpeechContext(game.viewFor(pending.seat), pending);
    ctx.view.events.push({
        type: 'campaignList', round: 1, seats: [1, 3], voters: [4, 5], withdrawn: [2], noCandidate: false
    });

    assert.ok(ctx.timeline.some(e => e.type === 'campaignList'), 'campaignList 是公开事件，必须进时间线');
    const {user} = new PromptBuilder().build(ctx);
    assert.ok(user.includes('退警：2 号'), `实际：
${user}`);
});

test('出局的人也会列出来，别让模型以为他还活着', () => {
    const game = makeGame(NINE);
    const pending = reachSpeech(game);
    const view = game.viewFor(pending.seat);
    view.players = view.players.map(p => (p.seat === 4 ? {...p, alive: false} : p));
    const ctx = new SpeechContext(view, pending);

    const {user} = new PromptBuilder().build(ctx);
    assert.ok(user.includes('已出局：4 号'), `实际：
${user}`);
});

/* ------------------------------------------------------------------ */
/* 命令行后端                                                          */
/* ------------------------------------------------------------------ */

test('ducc 参数：system 走 --system-prompt，工具全关，输出走 json', () => {
    const args = new CliProvider().args('系统提示', '本轮输入');

    assert.deepEqual(args.slice(0, 2), ['-p', '本轮输入'], 'user 直接给 -p，不拼 system');
    assert.ok(args.includes('--system-prompt'), 'system 要单独传');
    assert.equal(args[args.indexOf('--system-prompt') + 1], '系统提示');
    assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2), ['--tools', '']);
    assert.equal(args[args.indexOf('--output-format') + 1], 'json');
    assert.ok(args.includes('--permission-prompts'), '不给人批权限的机会，免得挂住');
    assert.ok(args.includes('--no-session-persistence'), '别把每局几百次发言存成会话');
    assert.ok(args.includes('--bare'), '默认跳过 CLAUDE.md / 自动记忆');
});

test('ducc 参数：--bare 可以关，--json-schema 按需加', () => {
    const plain = new CliProvider({bare: false}).args('s', 'u');
    assert.equal(plain.includes('--bare'), false);

    const withSchema = new CliProvider({jsonSchema: SPEECH_SCHEMA}).args('s', 'u');
    const schema = withSchema[withSchema.indexOf('--json-schema') + 1];
    assert.equal(JSON.parse(schema).required[0], 'speech');

    const withModel = new CliProvider({model: 'claude-sonnet-5-5'}).args('s', 'u');
    assert.equal(withModel[withModel.indexOf('--model') + 1], 'claude-sonnet-5-5');
});
