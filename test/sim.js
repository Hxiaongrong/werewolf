/**
 * 批量对战：跑 N 局 AI 对战，统计胜率与关键指标。
 *
 *   node test/sim.js                        # 两个预设各 300 局
 *   node test/sim.js 1000 9-standard        # 指定局数与预设
 *   WW_WOLF_BLUFF_SEER=0.8 node test/sim.js # 覆盖调参（见 ai/tuning.js）
 */
import {WerewolfGame} from '../shared/engine/game.js';
import {BrainDriver, createBrains} from '../ai/driver.js';

const N = Number(process.argv[2] || 300);
const only = process.argv[3] || null;
const PRESETS = only ? [only] : ['9-standard', '12-standard'];

function playOne(preset, seed) {
    const game = new WerewolfGame({preset, seed});
    const driver = new BrainDriver(game, createBrains(game));
    driver.run();

    const wolfSeats = new Set(
        game.players.filter(p => p.roleId === 'wolf' || p.roleId === 'whiteWolfKing').map(p => p.seat)
    );
    const seerSeat = game.players.find(p => p.roleId === 'seer').seat;
    const exiles = game.events
        .filter(e => e.type === 'votes' && e.exiled != null)
        .map(e => e.exiled);
    const deadWolf = new Set(
        game.players.filter(p => wolfSeats.has(p.seat) && !p.alive).map(p => p.seat)
    );

    return {
        winner: game.winner,
        rounds: game.round,
        exiledWolf: exiles.filter(s => wolfSeats.has(s)).length,
        exiledGood: exiles.filter(s => !wolfSeats.has(s)).length,
        seerExiled: exiles.includes(seerSeat),
        seerKnifed: game.events.some(e => e.type === 'deaths' && e.seats.includes(seerSeat)),
        hunterShotWolf: game.events.filter(e => e.type === 'hunterShoot' && wolfSeats.has(e.target)).length,
        hunterShotGood: game.events.filter(e => e.type === 'hunterShoot' && !wolfSeats.has(e.target)).length,
        wolfDeaths: deadWolf.size,
        wolfPoisoned: game.events.filter(e => e.type === 'deaths' && e.seats.some(s => deadWolf.has(s))).length
    };
}

for (const preset of PRESETS) {
    const acc = {
        good: 0, wolf: 0, exiledWolf: 0, exiledGood: 0,
        seerExiled: 0, seerKnifed: 0, hunterShotWolf: 0, hunterShotGood: 0, rounds: 0,
        wolfDeaths: 0, wolfPoisoned: 0
    };

    for (let seed = 1; seed <= N; seed++) {
        const r = playOne(preset, seed);
        acc[r.winner] += 1;
        acc.exiledWolf += r.exiledWolf;
        acc.exiledGood += r.exiledGood;
        acc.seerExiled += r.seerExiled ? 1 : 0;
        acc.seerKnifed += r.seerKnifed ? 1 : 0;
        acc.hunterShotWolf += r.hunterShotWolf;
        acc.hunterShotGood += r.hunterShotGood;
        acc.rounds += r.rounds;
        acc.wolfDeaths += r.wolfDeaths;
        acc.wolfPoisoned += r.wolfPoisoned;
    }

    const pct = (n) => (n / N * 100).toFixed(1) + '%';
    console.log(`\n${preset}  N=${N}`);
    console.log(`  好人胜 ${pct(acc.good)}   狼人胜 ${pct(acc.wolf)}`);
    console.log(`  平均放逐：狼 ${(acc.exiledWolf / N).toFixed(2)}   好人 ${(acc.exiledGood / N).toFixed(2)}`);
    console.log(`  预言家被放逐 ${pct(acc.seerExiled)}   被刀 ${pct(acc.seerKnifed)}`);
    console.log(`  猎人开枪：带走狼 ${acc.hunterShotWolf}   带走好人 ${acc.hunterShotGood}`);
    console.log(`  平均回合 ${(acc.rounds / N).toFixed(2)}`);
    console.log(`  狼人死亡总数 ${(acc.wolfDeaths / N).toFixed(2)}（其中夜间死亡 ${(acc.wolfPoisoned / N).toFixed(2)}）`);
}