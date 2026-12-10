/**
 * 人类发言解析测试：立场由大模型读，引擎不猜。
 *
 * 这里用假 provider 模拟大模型输出，验证三件事：
 *   1. 模型给的 stance 会被采用；
 *   2. 越界内容（死人、自己、非法角色）会被剔掉；
 *   3. 模型挂了就按「没报身份」记录，游戏不卡。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {StanceExtractor} from '../ai/speech/extract.js';

const VIEW = {aliveSeats: [1, 2, 3, 4, 5, 6, 7, 8, 9], sheriff: 2};

/** 假 provider：返回一段固定文本。 */
function fake(text) {
    return {complete: async () => text};
}

test('模型读出自报身份与查验结果', async () => {
    const ex = new StanceExtractor({
        provider: fake(JSON.stringify({
            self: 'seer',
            check: {target: 3, result: '狼人'},
            suspects: [{seat: 3, reason: '验出狼人'}],
            trusts: [],
            steps_on: [3],
            vote: 3
        }))
    });
    const s = await ex.extract({seat: 1, text: '我是预言家，验 3 号是狼人。', view: VIEW});
    assert.equal(s.self, 'seer');
    assert.deepEqual(s.check, {target: 3, result: '狼人'});
    assert.equal(s.vote, 3);
});

test('模型说「我觉得他是狼人」时 self 是 none', async () => {
    const ex = new StanceExtractor({
        provider: fake(JSON.stringify({self: 'none', check: null, suspects: [], trusts: [], steps_on: [], vote: 3}))
    });
    const s = await ex.extract({seat: 1, text: '我觉得他是狼人，投 3 号。', view: VIEW});
    assert.equal(s.self, 'none');
    assert.equal(s.vote, 3);
});

test('越界内容会被剔掉：死人、自己、非法角色', async () => {
    const ex = new StanceExtractor({
        provider: fake(JSON.stringify({
            self: 'superman',
            check: {target: 99, result: '狼人'},
            suspects: [{seat: 1, reason: '自己'}, {seat: 99, reason: '死人'}],
            trusts: [1],
            steps_on: [99],
            vote: 99
        }))
    });
    const s = await ex.extract({seat: 1, text: '我全都要。', view: VIEW});
    assert.equal(s.self, 'none', '非法角色按 none');
    assert.equal(s.check, null, '查验对象不存在');
    assert.deepEqual(s.suspects, [], '不能怀疑自己或死人');
    assert.deepEqual(s.trusts, []);
    assert.deepEqual(s.steps_on, []);
    assert.equal(s.vote, null);
});

test('模型输出不是 JSON 时按「没报身份」记录，不抛错', async () => {
    const ex = new StanceExtractor({provider: fake('我觉得今天天气不错'), retries: 0});
    const s = await ex.extract({seat: 1, text: '我是预言家。', view: VIEW});
    assert.deepEqual(s, {self: 'none', check: null, suspects: [], trusts: [], steps_on: [], vote: null});
    assert.equal(ex.stats.fallback, 1);
});

test('模型调用直接失败时也不卡游戏', async () => {
    const ex = new StanceExtractor({
        provider: {complete: async () => { throw new Error('ducc 挂了'); }},
        retries: 0
    });
    const s = await ex.extract({seat: 1, text: '我是女巫。', view: VIEW});
    assert.equal(s.self, 'none');
});

test('模型输出包了 markdown 围栏也能读', async () => {
    const ex = new StanceExtractor({
        provider: fake('```json\\n{"self":"witch","check":null,"suspects":[],"trusts":[],"steps_on":[],"vote":null}\\n```')
    });
    const s = await ex.extract({seat: 1, text: '我是女巫。', view: VIEW});
    assert.equal(s.self, 'witch');
});