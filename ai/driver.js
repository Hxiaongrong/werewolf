/**
 * Driver：把引擎的 pending()/act() 循环接到 Brain 与 Speaker 上。
 *
 * 分工：
 *   - 引擎   —— 只管状态与合法性；
 *   - Brain  —— 管「 night / vote / claim / campaign ... 」这些有固定选项的决策；
 *   - Speaker—— 管「 speech 」，因为发言是自由文本，不属于任何角色的策略。
 *
 * 人类玩家、AI、测试用的是同一套引擎接口，只是 Driver 不同。
 */
import {WerewolfGame} from '../shared/engine/game.js';
import {BrainRegistry} from './brain.js';
import {Persona} from './persona.js';
import {TemplateSpeaker} from './speech/template.js';
import {SpeechContext} from './speech/context.js';
import './brains.js'; // 注册全部角色 AI

/** 为每个座位创建 AI，人设随机分配。 */
export function createBrains(game) {
    const brains = new Map();
    game.players.forEach(player => {
        const persona = Persona.random(game.rng);
        brains.set(player.seat, BrainRegistry.create(player.roleId, player, persona, game.rng));
    });
    return brains;
}

class BaseDriver {
    constructor(game, brains, speaker = null) {
        this.game = game;
        this.brains = brains;
        this.speaker = speaker || new TemplateSpeaker(game.rng);
        this.steps = 0;
    }

    /** 发言意图：同步 speaker 直接返回对象，异步 speaker 返回 Promise。 */
    _speechIntent(pending) {
        return this.speaker.speak(new SpeechContext(this.game.viewFor(pending.seat), pending));
    }

    _brainIntent(pending) {
        const brain = this.brains.get(pending.seat);
        if (!brain) {
            throw new Error(`[BrainDriver] ${pending.seat} 号没有对应的 AI`);
        }
        return brain.decide(pending, this.game.viewFor(pending.seat));
    }

    _apply(seat, intent) {
        const result = this.game.act(seat, intent);
        if (!result.ok) {
            throw new Error(
                `[BrainDriver] ${seat} 号意图非法: ${JSON.stringify(intent)}（${result.reason}）`
            );
        }
        this.steps += 1;
    }
}

/** 同步 Driver：speaker 必须是同步的（模板发言）。 */
export class BrainDriver extends BaseDriver {
    step() {
        const pending = this.game.pending();
        if (!pending) {
            return false;
        }
        const intent = pending.kind === 'speech'
            ? this._speechIntent(pending)
            : this._brainIntent(pending);
        this._apply(pending.seat, intent);
        return true;
    }

    run(limit = 50000) {
        while (this.step()) {
            if (this.steps > limit) {
                throw new Error('[BrainDriver] 超过步数上限，疑似死循环');
            }
        }
        return this.steps;
    }
}

/** 异步 Driver：给 LLM 发言用。 */
export class AsyncBrainDriver extends BaseDriver {
    async step() {
        const pending = this.game.pending();
        if (!pending) {
            return false;
        }
        const intent = pending.kind === 'speech'
            ? await this._speechIntent(pending)
            : this._brainIntent(pending);
        this._apply(pending.seat, intent);
        return true;
    }

    async run(limit = 50000) {
        while (await this.step()) {
            if (this.steps > limit) {
                throw new Error('[AsyncBrainDriver] 超过步数上限，疑似死循环');
            }
        }
        return this.steps;
    }
}

/** 无头跑完一整局 AI 对战，返回结束后的 game。 */
export function playGame({preset = '9-standard', seed = 1, config = {}, speaker = null} = {}) {
    const game = new WerewolfGame({preset, seed, config});
    const driver = new BrainDriver(game, createBrains(game), speaker);
    driver.run();
    return game;
}