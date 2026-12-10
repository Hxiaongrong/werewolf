/**
 * 一局游戏的会话：把引擎、AI、发言器包成一个「等人操作」的对象。
 *
 * 引擎本身是同步的、一次只等一个人；这里把「AI 连续行动」和「轮到人类」
 * 两件事分开，HTTP 层只需要问两个问题：现在轮到谁、我该提交什么。
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {WerewolfGame} from '../shared/engine/game.js';
import {AsyncBrainDriver, createBrains} from '../ai/driver.js';
import {SpeechRegistry, TemplateSpeaker} from '../ai/speech/index.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** 开发期把每局的公开过程落盘，方便复盘「谁干了啥、谁说了啥」。 */
const LOG_DIR = path.join(ROOT, '..', 'logs');

/** 这局发言是谁生成的——启动时打一行，免得玩家以为还在用模板。 */
function describeSpeaker(speaker) {
    return typeof speaker.describe === 'function' ? speaker.describe() : speaker.constructor.name;
}

const STAGE_LABELS = {
    reveal: '天亮',
    selfDestructEarly: '自爆窗口（死讯后）',
    lastWords: '遗言',
    campaign: '上警竞选',
    campaignSpeech: '上警发言',
    sheriffVote: '警长投票',
    speech: '发言',
    claim: '起跳',
    selfDestruct: '自爆窗口（投票前）',
    vote: '投票',
    exile: '放逐',
    done: '结束'
};

const KIND_LABELS = {
    night: '夜晚行动',
    dayAbility: '白天技能',
    vote: '投票',
    claim: '起跳声明',
    campaign: '上警竞选',
    sheriffVote: '警长投票',
    badgeFlow: '警徽流程',
    speech: '发言',
    deathAbility: '死亡技能'
};

export class GameSession {
    constructor({preset = '9-standard', humanSeat = 1, seed = Date.now(), speaker = null, game = null} = {}) {
        this.game = game || new WerewolfGame({preset, seed, humanSeat});
        this.humanSeat = humanSeat;
        this.speaker = speaker || new TemplateSpeaker(this.game.rng);
        this.speakerLabel = describeSpeaker(this.speaker);
        this.brains = createBrains(this.game);
        this.driver = new AsyncBrainDriver(this.game, this.brains, this.speaker);
    }

    /**
     * 异步工厂：要先探一下本机有没有 LLM，才能决定发言器。
     * 默认所有发言都走大模型，探不到才退回模板。
     */
    static async create(options = {}) {
        const game = new WerewolfGame({
            preset: options.preset,
            seed: options.seed,
            humanSeat: options.humanSeat
        });
        const speaker = await SpeechRegistry.create({rng: game.rng});
        return new GameSession({...options, game, speaker});
    }

    get over() {
        return this.game.winner != null;
    }

    /** 当前是否轮到人类。 */
    get needsHuman() {
        const pending = this.game.pending();
        return pending != null && pending.seat === this.humanSeat && !this.over;
    }

    /** 连续推进 AI，直到轮到人类或本局结束。 */
    async advance() {
        while (!this.over && !this.needsHuman) {
            await this.driver.step();
        }
        return this.state();
    }

    /**
     * 只推进一步：做一个 AI 决策就停。
     * 前端按自己的节奏反复调用它，游戏才会「一帧一帧」地展开，
     * 而不是一个请求里从开局直接跳到结算。
     */
    async step() {
        if (!this.over && !this.needsHuman) {
            await this.driver.step();
        }
        return this.state();
    }

    /** 人类提交一个意图；不合法时抛错。 */
    async submit(intent) {
        await this.submitOnce(intent);
        return this.advance();
    }

    /**
     * 只提交人类意图，不自动往下推——把节奏留给前端。
     *
     * 发言会先经过大模型：把「我是预言家，验 3 号是狼人」读成结构化立场，
     * 引擎才据此记起跳。模型不可用时按「没报身份」记录，游戏不卡。
     */
    async submitOnce(intent) {
        if (this.over) {
            throw new Error('本局已经结束');
        }
        if (!this.needsHuman) {
            throw new Error('现在还没轮到你');
        }
        const ready = await this._resolveStance(intent);
        const result = this.game.act(this.humanSeat, ready);
        if (!result.ok) {
            throw new Error(result.reason);
        }
        return this.state();
    }

    /** 用大模型读人类发言；没有大模型就原样交给引擎（立场为空）。 */
    async _resolveStance(intent) {
        if (!intent || typeof intent.speech !== 'string') {
            return intent;
        }
        const extractor = this.speaker && this.speaker.stanceExtractor;
        if (!extractor) {
            return intent;
        }
        const view = this.game.viewFor(this.humanSeat);
        const stance = await extractor.extract({seat: this.humanSeat, text: intent.speech, view});

        // 界面上「踩谁」是玩家自己选的，模型没读到就保留这个提示
        const hint = intent.stance && Array.isArray(intent.stance.steps_on)
            ? intent.stance.steps_on
            : [];
        if (!stance.steps_on.length && hint.length) {
            stance.steps_on = hint;
        }
        return {...intent, stance};
    }

    /**
     * 人类白天任意时刻自爆（白狼王要带走一人）。
     * 和 submitOnce 不同：它不要求「现在轮到你」，因为自爆随时可以发动。
     */
    selfDestruct(target = null) {
        const result = this.game.selfDestruct(this.humanSeat, target);
        if (!result.ok) {
            throw new Error(result.reason);
        }
        return this.state();
    }

    /**
     * 本局的公开过程记录（不含任何私有信息，可以直接给玩家看）。
     * 开发期用来复盘：谁参选、谁投了谁、谁说了什么。
     */
    transcript() {
        const head = [
            `# ${this.game.preset.id} · seed=${this.game.seed} · 人类=${this.humanSeat} 号`,
            `# 结果：${this.over ? (this.game.winner === 'good' ? '好人阵营胜' : '狼人阵营胜') : '进行中'}`
        ];
        const lines = this.game.log.map(e => `R${e.round} ${e.text}`);
        return [...head, ...lines].join('\n');
    }

    /** 把过程记录落盘到 logs/，返回文件名。 */
    saveTranscript() {
        fs.mkdirSync(LOG_DIR, {recursive: true});
        const name = `${this.id || 'game'}.log`;
        fs.writeFileSync(path.join(LOG_DIR, name), this.transcript(), 'utf8');
        return name;
    }

    /** 给前端的状态快照——只包含人类该看到的东西。 */
    state() {
        const view = this.game.viewFor(this.humanSeat);
        const pending = this.game.pending();
        return {
            over: this.over,
            winner: this.game.winner,
            round: this.game.round,
            phase: this.game.phase,
            stage: view.stage,
            stageLabel: STAGE_LABELS[view.stage] || view.stage,
            speaker: this.speakerLabel,
            sheriff: this.game.sheriff,
            me: {
                seat: view.seat,
                name: view.name,
                alive: view.alive,
                roleId: view.roleId,
                roleName: view.roleName,
                camp: view.camp,
                canSelfDestruct: view.canSelfDestruct === true,
                selfDestructTakesTarget: view.selfDestructTakesTarget === true,
                wolves: view.wolves || null,
                wolfTeam: view.wolfTeam || null,
                private: view.private
            },
            players: view.players,
            aliveSeats: view.aliveSeats,
            pending: this.needsHuman && pending ? {
                kind: pending.kind,
                kindLabel: KIND_LABELS[pending.kind] || pending.kind,
                stage: pending.stage || null,
                stepId: pending.stepId || null,
                options: pending.options
            } : null,
            log: view.log,
            events: view.events
        };
    }
}