/**
 * 发言输出的 JSON Schema——只在 `WW_LLM_JSON_SCHEMA=1` 时传给 CLI。
 *
 * 让 CLI 自己校验结构，能省掉「模型包了 markdown 围栏 / 少个字段」
 * 这类解析失败。但它是硬校验：模型一旦不合规，这次调用直接报错，
 * 只能退模板。所以默认不开，跑顺了再打开。
 *
 * 注意这里只管「形状」，语义（vote 要跟 suspects[0] 一致、座位必须存活）
 * 仍然由 llm.js 的 _validate 负责。
 */
export const SPEECH_SCHEMA = {
    type: 'object',
    properties: {
        speech: {type: 'string'},
        withdraw: {type: 'boolean'},
        stance: {
            type: 'object',
            properties: {
                self: {
                    type: 'string',
                    enum: ['seer', 'witch', 'hunter', 'guard', 'villager', 'none']
                },
                suspects: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            seat: {type: 'integer'},
                            reason: {type: 'string'}
                        },
                        required: ['seat', 'reason']
                    }
                },
                trusts: {type: 'array', items: {type: 'integer'}},
                steps_on: {type: 'array', items: {type: 'integer'}},
                vote: {type: ['integer', 'null']}
            },
            required: ['self', 'suspects', 'trusts', 'steps_on', 'vote']
        }
    },
    required: ['speech', 'stance']
};