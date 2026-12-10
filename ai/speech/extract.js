/**
 * 人类发言 → 结构化立场：由大模型读，引擎不猜。
 *
 * 人类玩家只能打字。他一句「我是预言家，昨晚验 3 号是狼人」到底是
 * 自报身份、还是随口一提（「我觉得他是狼人」），只有理解语义才分得清。
 * 所以这里没有正则、没有关键词表——就是一段 prompt，把发言和公开局面
 * 交给大模型，让它输出 stance。
 *
 * 模型不可用 / 输出不合法时返回空 stance：发言照样公开记录，
 * 玩家仍然可以在「起跳」阶段用按钮声明身份，游戏不会卡住。
 */
import {parseJson} from './llm.js';

const SELF_ROLES = new Set([
    'seer', 'witch', 'hunter', 'guard', 'villager', 'wolf', 'whiteWolfKing', 'none'
]);

const SYSTEM = `你在给一局狼人杀做结构化记录。输入是一名玩家刚说的话，你要读懂它，输出 JSON。

判断规则：
1. self：他**自报**的身份，取值 seer | witch | hunter | guard | villager | wolf | whiteWolfKing | none。
   - 「我是预言家」「我跳女巫」→ 对应身份。
   - 「我觉得他是狼人」「他是狼人吧」→ 不是自报，self 为 none。
   - 「我不是狼人，我是村民」→ villager（否定不算，后半句才算）。
   - 没提身份 → none。
2. check：他自报预言家时给出的查验结果，{"target": 座位号, "result": "狼人" | "好人"}；
   没验人就是 null。
3. suspects：他点名怀疑的人，1-2 个，每个必须带 reason，reason 只能来自这段话或公开事实。
4. trusts：他明确说信的人。
5. steps_on：他明确踩的人（通常就是 suspects 里的）。
6. vote：他**这一轮**投给谁。只认「这轮/本轮/我投 X 号」；
   「上一轮我投的是 6 号」是复盘，不算。弃票或没提就是 null。
7. 只输出 JSON，不要任何解释、不要 markdown 围栏：
{"self":"none","check":null,"suspects":[{"seat":3,"reason":"..."}],"trusts":[],"steps_on":[3],"vote":3}`;

export class StanceExtractor {
    constructor({provider, retries = 1} = {}) {
        this.provider = provider;
        this.retries = retries;
        this.stats = {ok: 0, fallback: 0};
    }

    /**
     * @param {object} args {seat, text, view}
     * @returns {Promise<object>} stance（失败时是空 stance，不抛错）
     */
    async extract({seat, text, view}) {
        const alive = (view && view.aliveSeats) || [];
        const user = [
            `玩家：${seat} 号`,
            `存活：${alive.join('、')} 号`,
            view && view.sheriff != null ? `警长：${view.sheriff} 号` : '警长：暂无',
            '',
            '他的发言：',
            String(text || '')
        ].join('\n');

        for (let attempt = 0; attempt <= this.retries; attempt++) {
            try {
                const raw = await this.provider.complete({system: SYSTEM, user});
                const stance = this._validate(parseJson(raw), seat, alive);
                this.stats.ok += 1;
                return stance;
            } catch {
                // 换下一次
            }
        }

        this.stats.fallback += 1;
        if (process.env.WW_SPEECH_DEBUG) {
            console.error(`[StanceExtractor] ${seat} 号发言解析失败，按「没报身份」记录`);
        }
        return {self: 'none', check: null, suspects: [], trusts: [], steps_on: [], vote: null};
    }

    /** 校验：座位必须存活、不能是自己、self 必须是合法角色。 */
    _validate(raw, seat, alive) {
        if (!raw || typeof raw !== 'object') {
            throw new Error('输出不是对象');
        }
        const suspects = (Array.isArray(raw.suspects) ? raw.suspects : [])
            .filter(s => s && alive.includes(s.seat) && s.seat !== seat)
            .slice(0, 2)
            .map(s => ({
                seat: s.seat,
                reason: typeof s.reason === 'string' && s.reason.trim()
                    ? s.reason.trim()
                    : '发言里点名质疑'
            }));
        const clean = list => (Array.isArray(list) ? list : [])
            .filter(s => alive.includes(s) && s !== seat);

        const check = raw.check && alive.includes(raw.check.target) && raw.check.target !== seat
            && (raw.check.result === '狼人' || raw.check.result === '好人')
            ? {target: raw.check.target, result: raw.check.result}
            : null;

        return {
            self: SELF_ROLES.has(raw.self) ? raw.self : 'none',
            check,
            suspects,
            trusts: clean(raw.trusts),
            steps_on: clean(raw.steps_on),
            vote: alive.includes(raw.vote) && raw.vote !== seat ? raw.vote : null
        };
    }
}