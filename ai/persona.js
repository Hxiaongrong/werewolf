/**
 * 人设：只影响 AI 的决策风格与随机噪声，不影响规则合法性。
 * 同一个角色在不同人设下会打出完全不同的节奏。
 */
export const PERSONA_PRESETS = {
    cautious: {label: '谨慎', aggression: 0.30, boldness: 0.30, protectiveness: 0.75, noise: 0.15},
    aggressive: {label: '激进', aggression: 0.80, boldness: 0.80, protectiveness: 0.40, noise: 0.25},
    balanced: {label: '稳健', aggression: 0.50, boldness: 0.50, protectiveness: 0.55, noise: 0.20},
    wild: {label: '狂野', aggression: 0.60, boldness: 0.90, protectiveness: 0.30, noise: 0.45}
};

export class Persona {
    constructor(preset) {
        Object.assign(this, preset);
    }

    static random(rng) {
        const keys = Object.keys(PERSONA_PRESETS);
        return new Persona(PERSONA_PRESETS[rng.pick(keys)]);
    }

    /**
     * 从「已按优先级排序」的候选里挑一个。
     * 以 1 - noise 的概率取最优，否则随机，制造行为多样性。
     */
    choose(rng, bestFirst) {
        if (bestFirst.length <= 1) {
            return bestFirst[0];
        }
        return rng.next() < this.noise ? rng.pick(bestFirst) : bestFirst[0];
    }
}