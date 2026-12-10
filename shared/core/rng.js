/**
 * 可复现的伪随机数发生器（mulberry32）。
 * 洗牌、随机决策都走这里，给定同一个 seed 就能复现整局，方便写测试与调参。
 */
export class Rng {
    constructor(seed = Date.now()) {
        this.seed = seed >>> 0;
        this.state = this.seed;
    }

    /** @returns {number} [0, 1) 的浮点数 */
    next() {
        this.state = (this.state + 0x6d2b79f5) >>> 0;
        let t = this.state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    /** @returns {number} [0, n) 的整数 */
    int(n) {
        return Math.floor(this.next() * n);
    }

    /** @returns {*} 数组中的随机一项 */
    pick(list) {
        return list[this.int(list.length)];
    }

    /** 返回洗牌后的新数组，不修改入参。 */
    shuffle(list) {
        const arr = list.slice();
        for (let i = arr.length - 1; i > 0; i--) {
            const j = this.int(i + 1);
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }
}