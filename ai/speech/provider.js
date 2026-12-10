/**
 * LLM 提供方：零依赖，只用 node:http / node:https。
 *
 * 两种常见的线格式都支持：
 *   - OpenAI 兼容（Ollama 的 /v1、LM Studio、vLLM、各家网关）：POST /v1/chat/completions
 *   - Ollama 原生：POST /api/chat
 * 具体用哪个由 createSpeaker 根据配置决定。
 */
import http from 'node:http';
import https from 'node:https';
import {execFile, spawnSync} from 'node:child_process';

export class Provider {
    /* eslint-disable class-methods-use-this */
    async complete() {
        throw new Error('[Provider] 未实现 complete()');
    }
    /* eslint-enable class-methods-use-this */
}

export class HttpProvider extends Provider {
    constructor({
        baseUrl = 'http://127.0.0.1:11434',
        model = 'qwen2.5',
        apiKey = null,
        path = '/v1/chat/completions',
        temperature = 0.8,
        timeout = 30000
    } = {}) {
        super();
        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.model = model;
        this.apiKey = apiKey;
        this.path = path;
        this.temperature = temperature;
        this.timeout = timeout;
    }

    async complete({system, user}) {
        const payload = JSON.stringify(this._body(system, user));
        const raw = await this._post(this.baseUrl + this.path, payload);
        return this._extract(JSON.parse(raw));
    }

    _body(system, user) {
        return {
            model: this.model,
            temperature: this.temperature,
            messages: [
                {role: 'system', content: system},
                {role: 'user', content: user}
            ]
        };
    }

    _extract(json) {
        const text = json.choices && json.choices[0]
            && json.choices[0].message && json.choices[0].message.content;
        if (typeof text !== 'string') {
            throw new Error('[HttpProvider] 响应里没有 choices[0].message.content');
        }
        return text;
    }

    _post(url, body) {
        return new Promise((resolve, reject) => {
            const target = new URL(url);
            const lib = target.protocol === 'https:' ? https : http;
            const req = lib.request(target, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(body),
                    ...(this.apiKey ? {authorization: `Bearer ${this.apiKey}`} : {})
                }
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        reject(new Error(`[HttpProvider] HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
                        return;
                    }
                    resolve(text);
                });
            });
            req.setTimeout(this.timeout, () => req.destroy(new Error('[HttpProvider] 请求超时')));
            req.on('error', reject);
            req.write(body);
            req.end();
        });
    }
}

/** Ollama 原生 /api/chat：请求与响应结构和 OpenAI 那套不一样。 */
export class OllamaProvider extends HttpProvider {
    constructor(options = {}) {
        super({path: '/api/chat', ...options});
    }

    _body(system, user) {
        return {
            model: this.model,
            stream: false,
            options: {temperature: this.temperature},
            messages: [
                {role: 'system', content: system},
                {role: 'user', content: user}
            ]
        };
    }

    _extract(json) {
        const text = json.message && json.message.content;
        if (typeof text !== 'string') {
            throw new Error('[OllamaProvider] 响应里没有 message.content');
        }
        return text;
    }
}

/**
 * 探测本机有没有活着的 Ollama——「auto」模式用它决定走 LLM 还是模板。
 * 只打 127.0.0.1，超时 1.2 秒，探测失败就当没有。
 */
export function probeOllama(baseUrl = 'http://127.0.0.1:11434', timeout = 1200) {
    return new Promise(resolve => {
        const target = new URL(baseUrl.replace(/\/+$/, '') + '/api/tags');
        const lib = target.protocol === 'https:' ? https : http;
        const req = lib.request(target, {method: 'GET'}, res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        });
        req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
        req.on('error', () => resolve(false));
        req.end();
    });
}

/** 命令在不在 PATH 里——auto 模式用它判断能不能直接调 ducc。 */
export function hasCommand(command) {
    const probe = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(probe, [command], {stdio: 'ignore'});
    return r.status === 0;
}

/**
 * 命令行大模型：直接调 `ducc`，拿结构化结果。
 *
 * 这是最省事的一条路——本机装了 ducc 就有大模型可用，
 * 不用起 Ollama、不用配 base_url、不用 API key。
 *
 * 但别只会 `-p "<prompt>"`。几个开关值得开：
 *   --system-prompt   系统提示和用户输入分开传，别拼成一个大字符串
 *   --tools ''        一个工具都不给：模型不能跑命令、不能读文件，纯聊天
 *   --output-format json
 *                     拿 {result, total_cost_usd, duration_ms, usage}，
 *                     不用去 stdout 里刨正文（警告行混进来就解析崩）
 *   --permission-prompts none
 *                     没人能批准权限，直接拒绝——不会挂在那儿等输入
 *   --no-session-persistence
 *                     别把每局几百次发言都存成会话
 *   --bare            跳过 CLAUDE.md / hooks / 自动记忆 / 插件同步
 *   --json-schema     让 CLI 自己校验 JSON 结构（可选，默认不开）
 *
 * `--bare` 默认开：它少读 1000 多 token 的无关上下文，也不会把
 * 你机器上的 CLAUDE.md 和记忆灌进狼人杀的 prompt 里。万一你的
 * 登录方式不吃 `--bare`（它只认 ANTHROPIC_API_KEY / apiKeyHelper），
 * 第一次失败会自动去掉这个开关再试一次。
 */
export class CliProvider extends Provider {
    constructor({
        command = 'ducc',
        model = null,
        timeout = 120000,
        maxBuffer = 16 * 1024 * 1024,
        bare = process.env.WW_LLM_BARE !== '0',
        jsonSchema = null
    } = {}) {
        super();
        this.command = command;
        this.model = model;
        this.timeout = timeout;
        this.maxBuffer = maxBuffer;
        this.bare = bare;
        this.jsonSchema = jsonSchema;
        /** 上一次调用的用量（token / 花费 / 耗时），调试时打出来看。 */
        this.lastUsage = null;
    }

    /** 这局发言是谁生成的（会话启动时打给玩家看）。 */
    describe() {
        return this.model
            ? `大模型 ${this.model}（${this.command}）`
            : `大模型（${this.command} 命令行）`;
    }

    /** 拼参数：system 走 --system-prompt，user 走 -p。 */
    args(system, user, {bare = this.bare} = {}) {
        const args = [
            '-p', user,
            '--tools', '',
            '--output-format', 'json',
            '--no-session-persistence',
            '--permission-prompts', 'none'
        ];
        if (system) {
            args.push('--system-prompt', system);
        }
        if (bare) {
            args.push('--bare');
        }
        if (this.model) {
            args.push('--model', this.model);
        }
        if (this.jsonSchema) {
            args.push('--json-schema', JSON.stringify(this.jsonSchema));
        }
        return args;
    }

    async _run(args) {
        const {stdout} = await new Promise((resolve, reject) => {
            execFile(this.command, args, {
                timeout: this.timeout,
                maxBuffer: this.maxBuffer
            }, (err, out, stderr) => {
                if (err) {
                    reject(new Error(`[CliProvider] ${this.command} 调用失败: ${err.message}`
                        + (stderr ? `（${String(stderr).slice(0, 200)}）` : '')));
                    return;
                }
                resolve({stdout: out});
            });
        });
        return String(stdout || '').trim();
    }

    async complete({system, user}) {
        let raw;
        try {
            raw = await this._run(this.args(system, user));
        } catch (err) {
            // --bare 不被登录方式接受时，退回去掉它再来一次
            if (this.bare) {
                this.bare = false;
                raw = await this._run(this.args(system, user));
            } else {
                throw err;
            }
        }

        // --output-format json：正文在 result 里，其余是元信息
        try {
            const meta = JSON.parse(raw);
            const usage = meta.usage || {};
            this.lastUsage = {
                inputTokens: usage.input_tokens,
                // 系统提示会被缓存，大头在 cache_read 里，只报 input_tokens 会显得小得离谱
                cacheReadTokens: usage.cache_read_input_tokens,
                outputTokens: usage.output_tokens,
                costUsd: meta.total_cost_usd,
                durationMs: meta.duration_ms
            };
            const text = typeof meta.result === 'string' ? meta.result.trim() : '';
            if (text) {
                return text;
            }
            if (meta.is_error) {
                throw new Error(`[CliProvider] 模型返回错误: ${meta.api_error_status || '未知'}`);
            }
        } catch (err) {
            if (err instanceof SyntaxError) {
                // 老版本 CLI 没有 --output-format json，就当纯文本用
                this.lastUsage = null;
                if (raw) {
                    return raw;
                }
            }
            throw err;
        }
        throw new Error('[CliProvider] 模型没有输出');
    }
}