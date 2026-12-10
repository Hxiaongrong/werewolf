/**
 * 诊断：把「好人为什么输」拆成可核对的数字。
 * 运行：node test/diag.js [N] [preset]
 */
import {WerewolfGame} from '../shared/engine/game.js';
import {BrainDriver, createBrains} from '../ai/driver.js';

const N = Number(process.argv[2] || 300);
const PRESETS = process.argv[3] ? [process.argv[3]] : ['9-standard', '12-standard'];

for (const preset of PRESETS) {
    const acc = {
        good: 0, wolf: 0,
        exile0: 0, exile1: 0, exile2: 0,
        tieDays: 0, days: 0,
        goodAbstain: 0, goodVotes: 0,
        wolfAbstain: 0, wolfVotes: 0,
        seerDiedRound: new Map(),
        goodDeathsByRound: new Map(),
        wolfDeathsByRound: new Map(),
        endBy: {allWolfDead: 0, city: 0, edge: 0},
        sheriffWolf: 0, sheriffGood: 0, sheriffNone: 0,
        exileAcc: new Map(),
        r1ClaimCount: {},
        witchAliveR2: 0,
        rounds: 0
    };

    for (let seed = 1; seed <= N; seed++) {
        const game = new WerewolfGame({preset, seed});
        const driver = new BrainDriver(game, createBrains(game));
        driver.run();

        const wolfSeats = new Set(
            game.players.filter(p => p.roleId === 'wolf' || p.roleId === 'whiteWolfKing').map(p => p.seat)
        );
        const seerSeat = game.players.find(p => p.roleId === 'seer').seat;

        acc[game.winner] += 1;
        acc.rounds += game.round;

        // 每天是否有人出局 / 是否平票
        const voteEvents = game.events.filter(e => e.type === 'votes');
        acc.days += voteEvents.length;
        voteEvents.forEach(e => {
            if (e.exiled == null) {
                acc.exile0 += 1;
            } else if (wolfSeats.has(e.exiled)) {
                acc.exile1 += 1;
            } else {
                acc.exile2 += 1;
            }
            const counts = new Map();
            e.ballots.forEach(b => {
                if (b.target != null) {
                    counts.set(b.target, (counts.get(b.target) || 0) + 1);
                }
            });
            const max = Math.max(0, ...counts.values());
            const top = [...counts.values()].filter(n => n === max).length;
            if (top > 1) {
                acc.tieDays += 1;
            }
            e.ballots.forEach(b => {
                if (wolfSeats.has(b.voter)) {
                    b.target == null ? acc.wolfAbstain++ : acc.wolfVotes++;
                } else {
                    b.target == null ? acc.goodAbstain++ : acc.goodVotes++;
                }
            });
        });

        // 死亡分布
        game.events.filter(e => e.type === 'deaths').forEach(e => {
            e.seats.forEach(s => {
                const key = e.round;
                if (wolfSeats.has(s)) {
                    acc.wolfDeathsByRound.set(key, (acc.wolfDeathsByRound.get(key) || 0) + 1);
                } else {
                    acc.goodDeathsByRound.set(key, (acc.goodDeathsByRound.get(key) || 0) + 1);
                    if (s === seerSeat) {
                        acc.seerDiedRound.set(key, (acc.seerDiedRound.get(key) || 0) + 1);
                    }
                }
            });
        });
        game.events.filter(e => e.type === 'hunterShoot').forEach(e => {
            if (wolfSeats.has(e.target)) {
                acc.wolfDeathsByRound.set(e.round, (acc.wolfDeathsByRound.get(e.round) || 0) + 1);
            } else {
                acc.goodDeathsByRound.set(e.round, (acc.goodDeathsByRound.get(e.round) || 0) + 1);
            }
        });
        const exiles = voteEvents.map(e => e.exiled).filter(s => s != null);
        exiles.forEach(s => {
            if (wolfSeats.has(s)) {
                acc.wolfDeathsByRound.set(game.round, (acc.wolfDeathsByRound.get(game.round) || 0) + 1);
            }
        });

        // 结束方式
        const aliveWolf = game.players.filter(p => wolfSeats.has(p.seat) && p.alive).length;
        const aliveGood = game.players.filter(p => !wolfSeats.has(p.seat) && p.alive).length;
        if (aliveWolf === 0) {
            acc.endBy.allWolfDead += 1;
        } else if (aliveWolf >= aliveGood) {
            acc.endBy.city += 1;
        } else {
            acc.endBy.edge += 1;
        }

        // 警长阵营
        if (game.sheriff != null && wolfSeats.has(game.sheriff)) {
            acc.sheriffWolf += 1;
        } else if (game.sheriff != null) {
            acc.sheriffGood += 1;
        } else {
            acc.sheriffNone += 1;
        }

        // 每天放逐准确率（按轮次）
        voteEvents.forEach(e => {
            if (e.exiled == null) {
                return;
            }
            const key = e.round;
            if (!acc.exileAcc.has(key)) {
                acc.exileAcc.set(key, {wolf: 0, good: 0});
            }
            const slot = acc.exileAcc.get(key);
            wolfSeats.has(e.exiled) ? slot.wolf++ : slot.good++;
        });

        // 第一天有几个起跳预言家（>1 说明有悍跳，好人票会被分）
        const r1Claims = new Set(
            game.events
                .filter(e => e.type === 'claim' && e.roleId === 'seer' && e.round === 1)
                .map(e => e.seat)
        );
        acc.r1ClaimCount[r1Claims.size] = (acc.r1ClaimCount[r1Claims.size] || 0) + 1;

        // 女巫是否在第二夜还活着、有没有救起跳预言家
        const witchSeat = game.players.find(p => p.roleId === 'witch').seat;
        const witchAliveR2 = game.players.find(p => p.seat === witchSeat).alive;
        acc.witchAliveR2 += witchAliveR2 ? 1 : 0;
    }

    const pct = n => (n / N * 100).toFixed(1) + '%';
    const perDay = n => (n / acc.days).toFixed(2);
    console.log(`\n===== ${preset}  N=${N} =====`);
    console.log(`好人胜 ${pct(acc.good)}   狼人胜 ${pct(acc.wolf)}   平均回合 ${(acc.rounds / N).toFixed(2)}`);
    console.log(`每天出局人数：0 人 ${pct(acc.exile0)}   1 人(狼) ${pct(acc.exile1)}   1 人(好人) ${pct(acc.exile2)}`);
    console.log(`平票天数占比 ${pct(acc.tieDays)}   平均每天投票 ${acc.days / N} 次`);
    console.log(`好人投票：弃票 ${perDay(acc.goodAbstain)} / 有效 ${perDay(acc.goodVotes)}`);
    console.log(`狼人投票：弃票 ${perDay(acc.wolfAbstain)} / 有效 ${perDay(acc.wolfVotes)}`);
    console.log(`结束方式：狼全灭 ${pct(acc.endBy.allWolfDead)}   屠城(W>=G) ${pct(acc.endBy.city)}   屠边 ${pct(acc.endBy.edge)}`);
    console.log(`警长：狼 ${pct(acc.sheriffWolf)}   好人 ${pct(acc.sheriffGood)}   无 ${pct(acc.sheriffNone)}`);
    console.log(`女巫第二夜仍存活 ${pct(acc.witchAliveR2)}`);
    console.log(`第一天起跳预言家数量分布 ${JSON.stringify(acc.r1ClaimCount)}`);
    console.log('每轮放逐准确率（放逐到狼 / 放逐到好人）：');
    for (let r = 1; r <= 6; r++) {
        const slot = acc.exileAcc.get(r);
        if (!slot || (slot.wolf + slot.good) === 0) {
            continue;
        }
        const total = slot.wolf + slot.good;
        console.log(`  第${r}轮  ${(slot.wolf / N).toFixed(2)} / ${(slot.good / N).toFixed(2)}   准确率 ${(slot.wolf / total * 100).toFixed(1)}%`);
    }
    console.log('每轮死亡（好人 / 狼 / 其中预言家）：');
    for (let r = 1; r <= 6; r++) {
        const g = acc.goodDeathsByRound.get(r) || 0;
        const w = acc.wolfDeathsByRound.get(r) || 0;
        const s = acc.seerDiedRound.get(r) || 0;
        if (g || w) {
            console.log(`  第${r}轮  ${(g / N).toFixed(2)} / ${(w / N).toFixed(2)} / ${(s / N).toFixed(2)}`);
        }
    }
}