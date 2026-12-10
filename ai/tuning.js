/**
 * 调参入口。
 *
 * 所有「策略强度」类常量集中在这里，可以用环境变量覆盖，方便批量扫参：
 *   WW_WOLF_BLUFF_SEER=0.8 node test/sim.js
 *
 * 默认值是当前实测最好的一组；改这里不需要碰策略代码。
 */

const num = (key, fallback) => {
    const raw = process.env[key];
    if (raw == null || raw === '') {
        return fallback;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
};

const bool = (key, fallback) => {
    const raw = process.env[key];
    if (raw == null || raw === '') {
        return fallback;
    }
    return raw === '1' || raw === 'true';
};

export const TUNING = {
    /** 狼人悍跳预言家的概率系数（再乘人设 boldness）。 */
    wolfBluffSeer: num('WW_WOLF_BLUFF_SEER', 0.5),

    /**
     * 一天最多只允许一个狼人悍跳。
     *
     * 多狼齐跳不会让狼队更强，只会制造「1v1 甚至 1v3」的混战，让好人只能靠
     * 座位号瞎猜——那不是博弈，是噪音。关掉它实测好人胜率掉 5~8 个点。
     */
    oneBluffPerRound: bool('WW_ONE_BLUFF_PER_ROUND', true),

    /** 狼人诈其他神职身份的概率。 */
    wolfBluffOther: num('WW_WOLF_BLUFF_OTHER', 0.1),

    /** 好人诈其他神职身份的概率。 */
    goodBluffOther: num('WW_GOOD_BLUFF_OTHER', 0.1),

    /** 好人被公开查杀后「穿神衣」自保的概率。 */
    accusedBluff: num('WW_ACCUSED_BLUFF', 0.8),

    /** 上警竞选的概率。 */
    runForSheriff: num('WW_RUN_FOR_SHERIFF', 0.3),

    /** 警长撕警徽（而不是传徽）的概率。 */
    destroyBadge: num('WW_DESTROY_BADGE', 0.2),

    /** 好人代跳可信预言家的概率。 */
    supportSeer: num('WW_SUPPORT_SEER', 0.5),

    /** 好人代跳的最早轮次（第一天不代跳，分不清真假）。 */
    supportSeerFromRound: num('WW_SUPPORT_SEER_FROM_ROUND', 2)
};