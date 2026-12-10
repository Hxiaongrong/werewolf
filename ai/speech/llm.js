/**
 * LLM 发言：拼 prompt → 调 provider → 校验 → 兜底。
 *
 * 校验按 SPEECH.md 第 2 节的约束做；任何一步失败都退回模板发言，
 * 保证引擎永远不会因为模型抽风而卡住。
 */
import {PromptBuilder} from './prompt.js';

const SELF_ROLES = new Set(['seer', 'witch', 'hunter', 'guard', 'villager', 'none']);

/** 从模型输出里抠出 JSON——模型很爱包一层 ```json 围栏。 */
export function parseJson(text) {
    const cleaned = String(text)
        .replace(/^\s*```(?:json)?/i, '')
        .replace(/```\s*$/, '')
        .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) {
        throw new Error('输出里没有 JSON 对象');
    }
    return JSON.parse(cleaned.slice(start, end + 1));
}

export class LlmSpeaker {
    constructor({provider, fallback, promptBuilder = new PromptBuilder(), retries = 1} = {}) {
        this.provider = provider;
        this.fallback = fallback;
        this.promptBuilder = promptBuilder;
        this.retries = retries;
        this.stats = {ok: 0, repaired: 0, fallback: 0};
    }

    /** 这局发言是谁生成的（会话启动时打给玩家看）。 */
    describe() {
        if (this.provider && typeof this.provider.describe === 'function') {
            return this.provider.describe();
        }
        const model = this.provider && this.provider.model ? this.provider.model : '未知模型';
        return `大模型 ${model}`;
    }

    async speak(ctx) {
        const {system, user} = this.promptBuilder.build(ctx);
        let lastError = null;

        for (let attempt = 0; attempt <= this.retries; attempt++) {
            try {
                const raw = await this.provider.complete({system, user});
                const parsed = this._validate(ctx, parseJson(raw));
                this.stats.ok += 1;
                return parsed;
            } catch (err) {
                lastError = err;
            }
        }

        this.stats.fallback += 1;
        if (process.env.WW_SPEECH_DEBUG) {
            console.error(`[LlmSpeaker] ${ctx.seat} 号回退模板：${lastError && lastError.message}`);
        }
        return this.fallback.speak(ctx);
    }

    /** 校验并修正；不合法就抛错，让上层重试或兜底。 */
    _validate(ctx, raw) {
        if (!raw || typeof raw !== 'object') {
            throw new Error('输出不是对象');
        }
        const speech = typeof raw.speech === 'string' ? raw.speech.trim() : '';
        if (!speech) {
            throw new Error('speech 为空');
        }

        const stance = raw.stance && typeof raw.stance === 'object' ? raw.stance : {};
        const alive = ctx.alive;
        // 上警发言可以退警：这时不需要 suspects
        const withdraw = raw.withdraw === true && ctx.isCampaignSpeech;

        const suspects = (Array.isArray(stance.suspects) ? stance.suspects : [])
            .filter(s => s && alive.includes(s.seat) && s.seat !== ctx.seat)
            .slice(0, 2)
            .map(s => ({
                seat: s.seat,
                reason: typeof s.reason === 'string' && s.reason.trim()
                    ? s.reason.trim()
                    : '（未给出理由）'
            }));
        if (!suspects.length && !withdraw) {
            throw new Error('suspects 为空');
        }

        const trusts = (Array.isArray(stance.trusts) ? stance.trusts : [])
            .filter(s => alive.includes(s) && s !== ctx.seat);
        const stepsOn = (Array.isArray(stance.steps_on) ? stance.steps_on : [])
            .filter(s => alive.includes(s) && s !== ctx.seat);

        let vote = alive.includes(stance.vote) ? stance.vote : null;
        if (vote != null && suspects.length && vote !== suspects[0].seat) {
            // SPEECH.md：vote 必须与 suspects[0] 一致，不一致按 suspects[0] 修
            vote = suspects[0].seat;
            this.stats.repaired += 1;
        }

        return {
            ...(withdraw ? {type: 'withdraw'} : {}),
            speech,
            stance: {
                self: SELF_ROLES.has(stance.self) ? stance.self : 'none',
                suspects,
                trusts,
                steps_on: stepsOn,
                vote
            }
        };
    }
}