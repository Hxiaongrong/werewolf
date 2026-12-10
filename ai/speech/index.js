/**
 * 发言器工厂：按配置决定用哪个大模型。
 *
 * 环境变量：
 *   WW_LLM_PROVIDER   ducc | openai | ollama | none | auto（默认 auto）
 *   WW_DUCC_CMD       命令行大模型，默认 ducc
 *   WW_DUCC_MODEL     可选，透传给 --model
 *   WW_DUCC_TIMEOUT   单次发言超时毫秒，默认 120000
 *   WW_LLM_BARE       置 0 时不加 --bare（默认加，见 provider.js）
 *   WW_LLM_JSON_SCHEMA 置 1 时加 --json-schema，让 CLI 自己校验结构
 *   WW_LLM_BASE_URL   默认 http://127.0.0.1:11434
 *   WW_LLM_MODEL      默认 qwen2.5
 *   WW_LLM_API_KEY    可选
 *   WW_SPEECH_DEBUG   置 1 时把回退原因打到 stderr
 *
 * auto：本机有 ducc 就直接调 ducc 拿大模型输出；没有就探 Ollama；
 * 都没有才退回模板——「每个人的发言都走大模型」是默认行为，
 * 而不是要玩家自己去配环境变量。
 *
 * 大模型同时负责两件事：
 *   1. 生成 AI 玩家的发言（LlmSpeaker）；
 *   2. 读懂人类玩家打的字（StanceExtractor）——引擎不做任何语义解析。
 */
import {TemplateSpeaker} from './template.js';
import {LlmSpeaker} from './llm.js';
import {StanceExtractor} from './extract.js';
import {CliProvider, HttpProvider, OllamaProvider, hasCommand, probeOllama} from './provider.js';
import {SPEECH_SCHEMA} from './schema.js';

export class SpeechRegistry {
    /**
     * @param {object} options 显式配置，优先于环境变量
     * @returns {Promise<{speak: Function, isAsync: boolean, stats?: object}>}
     */
    static async create(options = {}) {
        const requested = options.provider || process.env.WW_LLM_PROVIDER || 'auto';
        const provider = requested === 'auto'
            ? await SpeechRegistry._autoDetect(options)
            : requested;

        if (provider === 'none' || !provider) {
            return new TemplateSpeaker(options.rng || null);
        }

        // 命令行大模型：ducc -p，本机装了就能用
        if (provider === 'ducc' || provider === 'cli') {
            return SpeechRegistry._withLlm(new CliProvider({
                command: options.command || process.env.WW_DUCC_CMD || 'ducc',
                model: options.model || process.env.WW_DUCC_MODEL || null,
                timeout: Number(process.env.WW_DUCC_TIMEOUT || 120000),
                jsonSchema: process.env.WW_LLM_JSON_SCHEMA === '1' ? SPEECH_SCHEMA : null
            }), options.rng);
        }

        const shared = {
            baseUrl: options.baseUrl || process.env.WW_LLM_BASE_URL || 'http://127.0.0.1:11434',
            model: options.model || process.env.WW_LLM_MODEL || 'qwen2.5',
            apiKey: options.apiKey || process.env.WW_LLM_API_KEY || null
        };

        return SpeechRegistry._withLlm(
            provider === 'ollama' ? new OllamaProvider(shared) : new HttpProvider(shared),
            options.rng
        );
    }

    /** 同一个 provider 既生成发言，也读人类发言。 */
    static _withLlm(provider, rng = null) {
        const speaker = new LlmSpeaker({
            provider,
            fallback: new TemplateSpeaker(rng)
        });
        speaker.stanceExtractor = new StanceExtractor({provider});
        return speaker;
    }

    /**
     * auto 的优先级：本机 ducc → 活着的 Ollama → 模板。
     * 「每个人的发言都走大模型」是默认，不需要玩家先配环境变量。
     */
    static async _autoDetect(options = {}) {
        const command = options.command || process.env.WW_DUCC_CMD;
        if (command || hasCommand('ducc')) {
            return 'ducc';
        }
        const baseUrl = options.baseUrl || process.env.WW_LLM_BASE_URL || 'http://127.0.0.1:11434';
        const alive = await probeOllama(baseUrl);
        return alive ? 'ollama' : 'none';
    }
}

export {TemplateSpeaker} from './template.js';
export {LlmSpeaker} from './llm.js';
export {StanceExtractor} from './extract.js';
export {PromptBuilder} from './prompt.js';
export {SpeechContext} from './context.js';
export {CliProvider, HttpProvider, OllamaProvider, hasCommand, probeOllama} from './provider.js';
export {SPEECH_SCHEMA} from './schema.js';