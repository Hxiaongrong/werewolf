/**
 * 前端：把游戏「一帧一帧」地演出来。
 *
 * 服务器每调一次 /api/next 只推进一步（一个 AI 决策），所以这里可以：
 *   - 逐条播放新日志；
 *   - 发言用打字机效果显示在气泡里；
 *   - 死亡座位闪一下再变灰；
 *   - 天黑时盖一层夜色。
 * 玩家出局后不会瞬间结算——继续 tick，可以看完剩下的人怎么打完。
 */

const ROLE_NAMES = {
    seer: '预言家', witch: '女巫', hunter: '猎人', guard: '守卫',
    villager: '村民', wolf: '狼人', whiteWolfKing: '白狼王'
};

const els = {
    home: document.getElementById('home'),
    setup: document.getElementById('setup'),
    game: document.getElementById('game'),
    presetList: document.getElementById('presetList'),
    seatList: document.getElementById('seatList'),
    setupHint: document.getElementById('setupHint'),
    presetLabel: document.getElementById('presetLabel'),
    deal: document.getElementById('deal'),
    dealCard: document.getElementById('dealCard'),
    dealRole: document.getElementById('dealRole'),
    dealCamp: document.getElementById('dealCamp'),
    dealPrivate: document.getElementById('dealPrivate'),
    dealTip: document.getElementById('dealTip'),
    dealStage: document.querySelector('.deal-stage'),
    rules: document.getElementById('rules'),
    round: document.getElementById('roundLabel'),
    stage: document.getElementById('stageLabel'),
    sheriff: document.getElementById('sheriffLabel'),
    speaker: document.getElementById('speakerLabel'),
    alive: document.getElementById('aliveLabel'),
    deck: document.getElementById('deckLabel'),
    seats: document.getElementById('seatLayer'),
    arena: document.getElementById('arena'),
    campaign: document.getElementById('campaign'),
    bubble: document.getElementById('bubble'),
    bubbleWho: document.getElementById('bubbleWho'),
    bubbleText: document.getElementById('bubbleText'),
    roleCard: document.getElementById('roleCard'),
    meSeat: document.getElementById('meSeat'),
    action: document.getElementById('action'),
    selfDestruct: document.getElementById('selfDestruct'),
    sdBtn: document.getElementById('sdBtn'),
    sdTarget: document.getElementById('sdTarget'),
    sdHint: document.getElementById('sdHint'),
    log: document.getElementById('log'),
    drawer: document.getElementById('drawer'),
    drawerToggle: document.getElementById('drawerToggle'),
    veil: document.getElementById('veil'),
    veilText: document.getElementById('veilText'),
    overlay: document.getElementById('overlay'),
    overlayTitle: document.getElementById('overlayTitle'),
    overlayText: document.getElementById('overlayText')
};

/** 这局用哪块板子、坐几号——首页选完就一直用它（重开也用它）。 */
const PRESET_NAMES = {
    '9-standard': '9 人标准 · 屠城',
    '12-standard': '12 人标准 · 屠边'
};
const PRESET_SEATS = {'9-standard': 9, '12-standard': 12};
let config = {preset: '12-standard', seat: 1};

const BASE_STEP = 620;     // 每推进一步之间的停顿
const BASE_LOG = 240;      // 每条日志之间的停顿
const CHARS_PER_SEC = 26;  // 发言打字速度

let sessionId = null;
let busy = false;
let timer = null;
let prev = null;
let seenLog = 0;
let seenSpeeches = 0;
let runId = 0;              // 换局时自增，用来打断正在播的动画
let seatNodes = new Map();
let veilTimer = null;
let onTable = false;        // 是否正在牌桌上（首页/选局时不许 tick）
let dealing = false;        // 发牌动画播完之前不许 tick
let layoutRaf = 0;          // requestAnimationFrame 的句柄
let flowSig = '';           // 圆桌中央流程信息的指纹，没变就不重绘

/* ---------------- 工具 ---------------- */

async function api(path, options = {}) {
    const res = await fetch(path, {
        method: options.method || 'GET',
        headers: options.body ? {'content-type': 'application/json'} : undefined,
        body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

const roleName = id => ROLE_NAMES[id] || id || '未知';

/** 把一个意图选项渲染成一句人话。 */
function describeOption(o) {
    const who = o.target == null ? '' : ` ${o.target} 号`;
    switch (o.type) {
        case 'none': return '放弃';
        case 'run': return '参选警长';
        case 'destroy': return '撕警徽';
        case 'pass': return `传警徽给${who}`;
        case 'check': return `查验${who}`;
        case 'kill': return `刀${who}`;
        case 'save': return '使用解药';
        case 'poison': return `毒杀${who}`;
        case 'guard': return `守护${who}`;
        case 'shoot': return `开枪带走${who}`;
        case 'selfDestruct': return o.target == null ? '自爆' : `自爆并带走${who}`;
        case 'claim': {
            if (o.roleId === 'seer' && o.target != null) {
                return `起跳预言家，验 ${o.target} 号是${o.result}`;
            }
            return `起跳${roleName(o.roleId)}`;
        }
        default:
            return o.target == null ? '弃票' : `投 ${o.target} 号`;
    }
}

/* ---------------- 渲染 ---------------- */

function renderStatus(state) {
    els.round.textContent = state.over ? '本局结束' : `第 ${state.round} 轮`;
    const stage = state.stageLabel || (state.phase === 'night' ? '夜晚' : '白天');
    els.stage.textContent = state.over ? '—' : stage;
    els.sheriff.textContent = state.sheriff == null ? '' : `警长 ${state.sheriff} 号`;
    const alive = state.players.filter(p => p.alive).length;
    els.alive.textContent = `存活 ${alive}/${state.players.length}`;
    els.deck.textContent = (state.events || []).some(e => e.type === 'campaign' || e.type === 'withdraw')
        ? ''
        : '未上警';
    // 让玩家一眼看到「这局的发言是大模型写的还是模板兜底」
    els.speaker.textContent = state.speaker ? `发言：${state.speaker}` : '';
}

/**
 * 还在上警名单里的人：参选过、且没退警。
 * 只认公开事件，不碰任何私有信息。
 */
function candidatesOf(state) {
    const run = new Set();
    (state.events || []).forEach(e => {
        if (e.type === 'campaign' && e.run) {
            run.add(e.seat);
        } else if (e.type === 'withdraw') {
            run.delete(e.seat);
        }
    });
    return run;
}

/** 退警（放手）的人：参选过又退掉，不能投警长。 */
function withdrawnOf(state) {
    const set = new Set();
    (state.events || []).forEach(e => {
        if (e.type === 'withdraw') {
            set.add(e.seat);
        }
    });
    return set;
}

/** 会「说话」的事件：正式发言 + 退警（退警也是一次发言）。 */
function spokenOf(state) {
    return (state.events || []).filter(
        e => (e.type === 'speech' || e.type === 'withdraw') && e.text
    );
}

/** 座位围圆桌一圈：12 点方向是自己，顺时针按座位号排下去。 */
function seatAngle(index, total) {
    return -Math.PI / 2 + (index / total) * Math.PI * 2;
}

/** 圆桌尺寸：跟着可用空间走，别把座位挤出屏幕。 */
function layoutSeats() {
    if (!seatNodes.size || !els.arena) {
        return;
    }
    const box = els.seats.getBoundingClientRect();
    const total = seatNodes.size;
    const seatW = total > 9 ? 78 : 92;
    // 座位牌是「号码 + 一排标签」两行，留出整块高度才不会被裁掉
    const seatH = 56;
    // 半径 = min(宽/2 - 座位半宽, 高/2 - 座位半高) 再留一点边
    const radius = Math.max(70, Math.min(
        box.width / 2 - seatW / 2 - 6,
        box.height / 2 - seatH / 2 - 8
    ));
    els.arena.style.setProperty('--table-w', `${Math.round(radius * 1.72)}px`);
    const cx = box.width / 2;
    const cy = box.height / 2;
    let i = 0;
    seatNodes.forEach(node => {
        const a = seatAngle(i, total);
        i += 1;
        node.style.left = `${cx + Math.cos(a) * radius}px`;
        node.style.top = `${cy + Math.sin(a) * radius}px`;
    });
}

function scheduleLayout() {
    if (layoutRaf) {
        return;
    }
    layoutRaf = requestAnimationFrame(() => {
        layoutRaf = 0;
        layoutSeats();
    });
}

function renderSeats(state, dying = [], speaking = null) {
    els.seats.innerHTML = '';
    seatNodes = new Map();
    // 只有狼人拿得到这份名单（见 RULES.md 第 7 节），好人这里永远是空的
    const mates = new Map(
        (state.me.wolfTeam || []).map(m => [m.seat, m.roleName])
    );
    const candidates = candidatesOf(state);
    const withdrawn = withdrawnOf(state);
    state.players.forEach(p => {
        const div = document.createElement('div');
        div.className = 'seat';
        if (!p.alive) div.classList.add('dead');
        if (p.seat === state.me.seat) div.classList.add('me');
        if (mates.has(p.seat)) div.classList.add('mate');
        if (dying.includes(p.seat)) div.classList.add('dying');
        if (p.seat === speaking) div.classList.add('speaking');

        const num = document.createElement('span');
        num.className = 'num';
        num.textContent = `${p.seat} 号`;
        div.appendChild(num);

        const tags = document.createElement('div');
        tags.className = 'tags';
        const addTag = (cls, text) => {
            const tag = document.createElement('span');
            tag.className = `tag ${cls}`;
            tag.textContent = text;
            tags.appendChild(tag);
        };
        if (p.seat === state.sheriff) addTag('badge', '警');
        if (candidates.has(p.seat) && p.seat !== state.sheriff) {
            div.classList.add('cand');
            addTag('tag-cand', '上警');
        }
        if (withdrawn.has(p.seat)) {
            div.classList.add('quit');
            addTag('tag-quit', '退警');
        }
        if (p.seat === state.me.seat) addTag('you', '你');
        if (mates.has(p.seat)) addTag('tag-mate', mates.get(p.seat));
        div.appendChild(tags);

        els.seats.appendChild(div);
        seatNodes.set(p.seat, div);
    });
    layoutSeats();
}

/**
 * 警长竞选那一串放右栏（参选、退警、警长投票、当选、警徽流）。
 * 桌子中心留给能点的按钮，不摆记录。
 */
const CAMPAIGN_KINDS = new Set(['campaign', 'badge']);

function isCampaignFlow(entry) {
    if (CAMPAIGN_KINDS.has(entry.kind)) {
        return true;
    }
    // 警长投票和放逐投票都是 'vote'，只认警长那场
    return entry.kind === 'vote' && String(entry.text || '').startsWith('警长投票');
}

function renderCampaign(state) {
    const flow = (state.log || []).filter(isCampaignFlow).slice(-8);
    const sig = flow.map(e => `${e.kind}|${e.text}`).join('~');
    if (sig === flowSig) {
        return;
    }
    flowSig = sig;
    els.campaign.innerHTML = '';
    if (!flow.length) {
        els.campaign.innerHTML = '<div class="empty">还没有人参选</div>';
        return;
    }
    flow.forEach(e => {
        const div = document.createElement('div');
        div.className = `entry ${e.kind || 'info'}`;
        div.textContent = e.text;
        els.campaign.appendChild(div);
    });
    els.campaign.scrollTop = els.campaign.scrollHeight;
}

function renderRoleCard(state) {
    const me = state.me;
    const lines = [`身份：${me.roleName}`];
    if (me.camp === 'wolf' && me.wolfTeam) {
        const mates = me.wolfTeam.filter(m => m.seat !== me.seat);
        const text = mates.length
            ? mates.map(m => `${m.seat} 号${m.roleName}${m.alive ? '' : '（已死）'}`).join('、')
            : '无';
        lines.push(`队友：${text}`);
    } else if (me.camp === 'wolf' && me.wolves) {
        lines.push(`队友：${me.wolves.filter(s => s !== me.seat).join('、') || '无'} 号`);
    }
    const priv = me.private || {};
    if (Array.isArray(priv.checks) && priv.checks.length) {
        lines.push('验人链：' + priv.checks.map(c => `${c.seat} 号是${c.result}`).join('、'));
    }
    if (priv.potions && (priv.potions.save || priv.potions.poison)) {
        const left = [];
        if (priv.potions.save) left.push('解药');
        if (priv.potions.poison) left.push('毒药');
        lines.push(`剩余道具：${left.join('、')}`);
    }
    if (priv.tonightVictim != null) {
        lines.push(`今晚被刀：${priv.tonightVictim} 号`);
    }
    if (priv.lastGuard != null) {
        lines.push(`上一晚守护：${priv.lastGuard} 号`);
    }
    if (!me.alive) {
        lines.push('你已出局，只能旁观。');
    }

    els.roleCard.className = `role-card ${me.camp}`;
    els.roleCard.innerHTML = `
        <div class="role">
            ${me.roleName}
            <span class="camp ${me.camp}">${me.camp === 'wolf' ? '狼人阵营' : '好人阵营'}</span>
        </div>
        <div class="private">${lines.slice(1).join('\n') || '无额外信息'}</div>`;
    els.meSeat.innerHTML = `你是 <b>${me.seat} 号</b>${me.alive ? '' : ' · 已出局'}`;
}

/** 追加一条发言到右侧记录；流程类信息归中间圆桌，这里不重复。 */
function appendOne(entry) {
    if (entry.kind !== 'speech') {
        return;
    }
    const div = document.createElement('div');
    div.className = 'entry speech';
    const placeholder = els.log.querySelector('.empty');
    if (placeholder) {
        placeholder.remove();
    }
    // 引擎写的是「3 号（上警）：内容」，拆成头部 + 正文更好读
    const m = /^(\d+) 号(（上警）)?：([\s\S]*)$/.exec(entry.text || '');
    if (!m) {
        const r = document.createElement('span');
        r.className = 'r';
        r.textContent = `R${entry.round}`;
        div.appendChild(r);
        div.appendChild(document.createTextNode(entry.text));
    } else {
        const head = document.createElement('div');
        head.className = 'sp-head';
        const who = document.createElement('span');
        who.className = 'sp-who';
        who.textContent = `${m[1]} 号`;
        head.appendChild(who);
        if (m[2]) {
            const tag = document.createElement('span');
            tag.className = 'sp-tag';
            tag.textContent = '上警';
            head.appendChild(tag);
        }
        const rd = document.createElement('span');
        rd.className = 'sp-round';
        rd.textContent = `第 ${entry.round} 天`;
        head.appendChild(rd);
        div.appendChild(head);
        const body = document.createElement('div');
        body.className = 'sp-text';
        body.textContent = m[3];
        div.appendChild(body);
    }
    els.log.appendChild(div);
    els.log.scrollTop = els.log.scrollHeight;
}

/** 只追加「还没播过」的日志，返回追加了几条。 */
function appendLog(state) {
    const fresh = state.log.slice(seenLog);
    seenLog = state.log.length;
    fresh.forEach(appendOne);
    return fresh.length;
}

function renderAction(state) {
    els.action.innerHTML = '';
    // 不管走哪条分支，操作区高度都可能变，圆桌都要重新让位
    scheduleLayout();
    if (!state) {
        return;
    }
    if (state.over) {
        els.action.innerHTML = '<div class="hint">本局已结束。</div>';
        return;
    }

    const pending = state.pending;
    // 先看有没有待决策：猎人出局时仍然要开枪，不能因为「已出局」把按钮藏掉
    if (!pending) {
        if (!state.me.alive) {
            const box = document.createElement('div');
            box.className = 'spectate';
            box.textContent = `你（${state.me.seat} 号 · ${state.me.roleName}）已出局，正在旁观剩下的对局…`;
            els.action.appendChild(box);
            return;
        }
        els.action.innerHTML = '<div class="hint">AI 思考中…</div>';
        return;
    }

    const prompt = document.createElement('div');
    prompt.className = 'prompt';
    prompt.textContent = pending.kindLabel;
    els.action.appendChild(prompt);

    if (pending.kind === 'speech') {
        renderSpeechInput(state);
        return;
    }

    const box = document.createElement('div');
    box.className = 'options';
    pending.options.forEach(o => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = describeOption(o);
        btn.disabled = busy;
        btn.onclick = () => submit(o);
        box.appendChild(btn);
    });
    els.action.appendChild(box);
}

function renderSpeechInput(state) {
    const area = document.createElement('textarea');
    area.placeholder = '说点什么…（例如：我是村民，上一轮投了 3 号，我觉得 5 号发言在划水，这轮我投 5 号）';

    const row = document.createElement('div');
    row.className = 'row';

    const select = document.createElement('select');
    select.innerHTML = '<option value="">踩谁（可选）</option>';
    state.aliveSeats
        .filter(s => s !== state.me.seat)
        .forEach(s => {
            const opt = document.createElement('option');
            opt.value = String(s);
            opt.textContent = `${s} 号`;
            select.appendChild(opt);
        });

    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = '发言会公开，其他玩家会据此调整判断——说之前先想清楚要不要暴露信息。';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary';
    btn.textContent = '发言';
    btn.disabled = busy;
    btn.onclick = () => {
        const text = area.value.trim();
        if (!text) {
            hint.textContent = '发言内容不能为空。';
            return;
        }
        const stepsOn = select.value ? [Number(select.value)] : [];
        // 只给「踩谁」这个显式提示，身份/投票目标由引擎从发言原文里解析——
        // 之前前端硬编码 self:'none'，导致人类永远「没报身份」，AI 全当他不存在。
        submit({speech: text, stance: {steps_on: stepsOn}});
    };

    row.appendChild(select);
    row.appendChild(btn);

    // 上警发言可以退警：听完前面的，把警徽让出去
    if (state.stage === 'campaign') {
        const drop = document.createElement('button');
        drop.type = 'button';
        drop.className = 'ghost';
        drop.textContent = '退警';
        drop.disabled = busy;
        drop.onclick = () => submit({type: 'withdraw', speech: '我退警。'});
        row.appendChild(drop);
    }

    els.action.appendChild(area);
    els.action.appendChild(row);
    els.action.appendChild(hint);
}

/**
 * 自爆条：白天任意时刻都在，不依赖「现在轮到你」。
 * 白狼王自爆必须带走一人，所以多一个目标选择框，队友不出现。
 */
function renderSelfDestruct(state) {
    const on = state && !state.over && state.me.alive && state.me.canSelfDestruct;
    els.selfDestruct.classList.toggle('hidden', !on);
    if (!on) {
        return;
    }

    const mates = new Set((state.me.wolfTeam || []).map(m => m.seat));
    const takesTarget = state.me.selfDestructTakesTarget === true;
    const targets = state.aliveSeats.filter(s => s !== state.me.seat && !mates.has(s));

    els.sdTarget.classList.toggle('hidden', !takesTarget);
    if (takesTarget) {
        // 重绘很频繁，别把玩家刚选的目标冲掉
        const keep = els.sdTarget.value;
        els.sdTarget.innerHTML = '';
        targets.forEach(s => {
            const opt = document.createElement('option');
            opt.value = String(s);
            opt.textContent = `${s} 号`;
            els.sdTarget.appendChild(opt);
        });
        if (targets.map(String).includes(keep)) {
            els.sdTarget.value = keep;
        }
    }

    updateSdLabel(takesTarget, takesTarget ? els.sdTarget.value : null);
    els.sdBtn.disabled = busy || (takesTarget && !targets.length);
    els.sdHint.textContent = takesTarget
        ? '白狼王自爆必须带走一人，不能带走队友。自爆后本白天立刻结束，不投票、无遗言。'
        : '自爆后本白天立刻结束，不投票、无遗言。';
}

/** 白狼王的目标一改，按钮上的字要跟着改。 */
function updateSdLabel(takesTarget, target) {
    if (!takesTarget) {
        els.sdBtn.textContent = '自爆';
        return;
    }
    const picked = target == null ? els.sdTarget.value : String(target);
    els.sdBtn.textContent = picked ? `自爆并带走 ${picked} 号` : '自爆（没有可带走的人）';
}

function renderOverlay(state) {
    if (!state.over) {
        els.overlay.classList.add('hidden');
        return;
    }
    const win = state.winner === 'good';
    els.overlayTitle.textContent = win ? '好人阵营胜' : '狼人阵营胜';
    els.overlayText.textContent = `你（${state.me.seat} 号 · ${state.me.roleName}）${win ? '赢了' : '输了'}。`;
    els.overlay.classList.remove('hidden');
}

function render(state, dying = [], speaking = null) {
    window.__state = state;
    renderStatus(state);
    renderSeats(state, dying, speaking);
    renderCampaign(state);
    renderRoleCard(state);
    appendLog(state);
    renderAction(state);
    renderSelfDestruct(state);
    renderOverlay(state);
}

/* ---------------- 动画 ---------------- */

/** 把气泡摆到发言的人头顶上；顶上放不下就翻到下面去。 */
function positionBubble(seat) {
    const node = seatNodes.get(seat);
    els.bubble.classList.remove('hidden');   // 先显示出来才量得到真实高度
    if (!node || !els.arena) {
        return;
    }
    const rect = node.getBoundingClientRect();
    const arena = els.arena.getBoundingClientRect();
    const halfW = Math.min(380, window.innerWidth * 0.6) / 2;
    const left = Math.min(
        Math.max(rect.left + rect.width / 2, halfW + 8),
        window.innerWidth - halfW - 8
    );
    els.bubble.classList.remove('below');
    let top = rect.top - 12;
    // 顶上塞不下（或会压到顶栏）就翻到座位下面
    if (top - els.bubble.offsetHeight < arena.top + 4) {
        els.bubble.classList.add('below');
        top = rect.bottom + 12;
    }
    els.bubble.style.left = `${left}px`;
    els.bubble.style.top = `${Math.max(top, arena.top)}px`;
}

/** 打字机：把一段发言一个字一个字地吐出来。 */
async function playSpeech(event, token) {
    els.bubble.classList.remove('done');
    els.bubbleWho.textContent = event.stage === 'campaignSpeech'
        ? `${event.seat} 号（上警发言）`
        : `${event.seat} 号`;
    els.bubbleText.textContent = '';
    positionBubble(event.seat);

    const chars = [...event.text];
    for (let i = 1; i <= chars.length; i++) {
        if (token !== runId) {
            return;
        }
        els.bubbleText.textContent = chars.slice(0, i).join('');
        await wait(1000 / CHARS_PER_SEC);
    }
    if (token === runId) {
        els.bubble.classList.add('done');
    }
}

/**
 * 天黑过场：亮一下「第 N 夜」就自己淡下去。
 * 以前它会在整夜里一直盖着，玩家看不见中间要点的按钮，看起来就像卡死了。
 */
function showVeil(round) {
    els.veilText.textContent = `第 ${round} 夜`;
    els.veil.classList.remove('hidden');
    clearTimeout(veilTimer);
    veilTimer = setTimeout(hideVeil, 1600);
}

function hideVeil() {
    clearTimeout(veilTimer);
    els.veil.classList.add('hidden');
}

/**
 * 把「上一帧 → 这一帧」的差异演出来。
 * @returns {{dying:number[], speaking:number|null}}
 */
async function animate(state) {
    const token = runId;
    const prevPlayers = prev ? prev.players : [];
    const dying = state.players
        .filter(p => !p.alive && (prevPlayers.find(q => q.seat === p.seat) || {}).alive)
        .map(p => p.seat);

    // 夜色只是一次「天黑」的过场，不能一直盖着——否则玩家看不见要点的按钮
    const nightStart = state.phase === 'night' && (!prev || prev.phase !== 'night') && !state.over;
    if (nightStart) {
        showVeil(state.round);
    }
    if (state.phase !== 'night' || state.over || state.pending) {
        hideVeil();
    }

    const fresh = state.log.slice(seenLog);
    seenLog = state.log.length;
    for (const entry of fresh) {
        if (token !== runId) {
            return {dying, speaking: null};
        }
        appendOne(entry);
        await wait(BASE_LOG);
    }

    const spoken = spokenOf(state);
    const freshSpeeches = spoken.slice(seenSpeeches);
    seenSpeeches = spoken.length;
    const last = freshSpeeches[freshSpeeches.length - 1];

    if (last) {
        const node = seatNodes.get(last.seat);
        if (node) {
            node.classList.add('speaking');
        }
        await playSpeech(last, token);
        return {dying, speaking: last.seat};
    }
    return {dying, speaking: null};
}

/* ---------------- 主循环 ---------------- */

function schedule() {
    clearTimeout(timer);
    if (!onTable || dealing || !prev || prev.over || prev.pending) {
        return;
    }
    timer = setTimeout(tick, BASE_STEP);
}

/** 推进一步：一个 AI 决策，然后把它演出来。 */
async function tick() {
    if (busy || !sessionId || !onTable || dealing) {
        return;
    }
    if (prev && (prev.over || prev.pending)) {
        return;
    }
    busy = true;
    try {
        const next = await api(`/api/next?id=${encodeURIComponent(sessionId)}`, {method: 'POST'});
        const {dying, speaking} = await animate(next);
        // 先解锁再渲染：否则按钮会带着 disabled 画出来，之后再没人重绘
        busy = false;
        prev = next;
        render(next, dying, speaking);
    } catch (err) {
        els.action.innerHTML = `<div class="hint">推进失败：${err.message}</div>`;
    } finally {
        busy = false;
    }
    schedule();
}

/** 玩家提交意图：提交后继续按节奏往下演。 */
async function submit(intent) {
    if (busy || !prev || !prev.pending) {
        return;
    }
    busy = true;
    renderAction(prev);
    try {
        const next = await api(`/api/act?id=${encodeURIComponent(sessionId)}`, {
            method: 'POST',
            body: {intent}
        });
        const {dying, speaking} = await animate(next);
        busy = false;
        prev = next;
        render(next, dying, speaking);
    } catch (err) {
        alert(`提交失败：${err.message}`);
        renderAction(prev);
    } finally {
        busy = false;
    }
    schedule();
}

/**
 * 自爆：白天任意时刻都能点，所以不要求「现在轮到你」。
 * 只等当前这一步的动画播完，避免和新帧打架。
 */
async function selfDestruct() {
    if (!prev || !prev.me.canSelfDestruct || prev.over) {
        return;
    }
    while (busy) {
        await wait(60);
    }
    if (!prev.me.canSelfDestruct) {
        return;
    }
    busy = true;
    clearTimeout(timer);
    const target = prev.me.selfDestructTakesTarget
        ? (Number(els.sdTarget.value) || null)
        : null;
    try {
        const next = await api(`/api/selfDestruct?id=${encodeURIComponent(sessionId)}`, {
            method: 'POST',
            body: {target}
        });
        const {dying, speaking} = await animate(next);
        busy = false;
        prev = next;
        render(next, dying, speaking);
    } catch (err) {
        alert(`自爆失败：${err.message}`);
        busy = false;
        render(prev);
    } finally {
        busy = false;
    }
    schedule();
}

/* ---------------- 屏幕与选局 ---------------- */

/** 三个顶层屏幕（首页 / 选局 / 牌桌）之间切换。 */
function showScreen(name) {
    els.home.classList.toggle('hidden', name !== 'home');
    els.setup.classList.toggle('hidden', name !== 'setup');
    els.game.classList.toggle('hidden', name !== 'game');
}

/** 座位按钮：换板子时人数会变，整个重建。 */
function renderSeatList() {
    const total = PRESET_SEATS[config.preset] || 12;
    els.seatList.innerHTML = '';
    for (let seat = 1; seat <= total; seat++) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = `${seat} 号`;
        btn.classList.toggle('on', seat === config.seat);
        btn.onclick = () => {
            config.seat = seat;
            renderSeatList();
        };
        els.seatList.appendChild(btn);
    }
    if (config.seat > total) {
        config.seat = 1;
        renderSeatList();
    }
}

function renderPresetList() {
    [...els.presetList.children].forEach(node => {
        node.classList.toggle('on', node.dataset.preset === config.preset);
    });
}

/* ---------------- 发牌 ---------------- */

/** 发牌动画：先扣着，翻过来才是你的身份。 */
function playDeal(state) {
    dealing = true;
    return new Promise(resolve => {
        const me = state.me;
        const priv = me.private || {};

        els.dealCard.classList.remove('flipped');
        els.dealRole.textContent = '';
        els.dealCamp.textContent = '';
        els.dealCamp.className = 'deal-camp';
        els.dealPrivate.textContent = '';
        els.dealTip.textContent = '正在发牌…';
        els.dealCard.classList.remove('fly');
        els.dealStage.classList.remove('flying');
        els.dealCard.style.removeProperty('--fly-x');
        els.dealCard.style.removeProperty('--fly-y');
        els.dealCard.style.removeProperty('--fly-s');
        els.deal.classList.remove('hidden');

        const lines = [];
        if (me.camp === 'wolf' && me.wolfTeam) {
            const mates = me.wolfTeam.filter(m => m.seat !== me.seat);
            lines.push(mates.length
                ? `队友：${mates.map(m => `${m.seat} 号${m.roleName}`).join('、')}`
                : '队友：无');
        }
        if (Array.isArray(priv.checks) && priv.checks.length) {
            lines.push('验人链：' + priv.checks.map(c => `${c.seat} 号是${c.result}`).join('、'));
        }
        if (priv.potions && (priv.potions.save || priv.potions.poison)) {
            const left = [];
            if (priv.potions.save) left.push('解药');
            if (priv.potions.poison) left.push('毒药');
            lines.push(`道具：${left.join('、')}`);
        }
        if (priv.tonightVictim != null) {
            lines.push(`今晚被刀：${priv.tonightVictim} 号`);
        }

        // 翻牌前先把内容填好，翻过来就是完整的
        setTimeout(() => {
            els.dealRole.textContent = me.roleName;
            els.dealCamp.textContent = me.camp === 'wolf' ? '狼人阵营' : '好人阵营';
            els.dealCamp.classList.add(me.camp);
            els.dealPrivate.textContent = lines.join('\n') || '没有额外信息';
            els.dealCard.classList.add('flipped');
            els.dealTip.textContent = `你是 ${me.seat} 号`;
            // 看够了就自己飞进你的座位，不用点「记住了」
            setTimeout(() => flyCardToSeat(me.seat, resolve), 1500);
        }, 620);
    });
}

/**
 * 发牌收尾：停顿一下后，牌缩小飞进玩家的座位框，然后开局。
 * 落点就是座位牌的中心，所以「这张牌是你的」一眼就懂。
 */
function flyCardToSeat(seat, done) {
    const node = seatNodes.get(seat);
    els.dealTip.textContent = '身份已发给你';
    els.dealStage.classList.add('flying');
    if (!node) {
        setTimeout(() => {
            els.deal.classList.add('hidden');
            dealing = false;
            done();
        }, 500);
        return;
    }
    const card = els.dealCard.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const dx = (box.left + box.width / 2) - (card.left + card.width / 2);
    const dy = (box.top + box.height / 2) - (card.top + card.height / 2);
    const scale = Math.max(0.16, Math.min(box.width / card.width, box.height / card.height) * 0.92);

    els.dealCard.style.setProperty('--fly-x', `${dx}px`);
    els.dealCard.style.setProperty('--fly-y', `${dy}px`);
    els.dealCard.style.setProperty('--fly-s', String(scale));
    els.dealCard.classList.add('fly');

    setTimeout(() => {
        els.deal.classList.add('hidden');
        node.classList.add('dealt');     // 座位闪一下，表示牌落在这儿了
        setTimeout(() => node.classList.remove('dealt'), 900);
        dealing = false;
        done();
    }, 760);
}

/* ---------------- 开局 ---------------- */

async function newGame(preset = config.preset, humanSeat = config.seat) {
    runId += 1;                 // 打断上一局还在播的动画
    clearTimeout(timer);
    busy = false;               // 上一局可能正好卡在 busy 里，换局必须解开
    prev = null;
    seenLog = 0;
    seenSpeeches = 0;
    flowSig = '';
    els.log.innerHTML = '<div class="empty">还没有人发言</div>';
    els.campaign.innerHTML = '<div class="empty">还没有人参选</div>';
    els.bubble.classList.add('hidden');
    hideVeil();
    els.overlay.classList.add('hidden');
    els.selfDestruct.classList.add('hidden');

    const data = await api('/api/new', {method: 'POST', body: {preset, humanSeat}});
    sessionId = data.id;
    prev = data.state;
    seenSpeeches = spokenOf(data.state).length;
    config = {preset, seat: humanSeat};
    els.presetLabel.textContent = PRESET_NAMES[preset] || preset;

    onTable = true;
    showScreen('game');
    render(data.state);

    // 先看牌，再开打——发牌动画播完才开始 tick
    await playDeal(data.state);

    // 开局就是第一夜：手动亮一下夜色，不然要等第一次 tick 才出。
    // 已经轮到你时就不盖了——玩家得先看见要点的按钮。
    if (prev.phase === 'night' && !prev.over && !prev.pending) {
        showVeil(prev.round);
    }
    schedule();
}

/* ---------------- 启动 ---------------- */

els.sdBtn.onclick = selfDestruct;
els.sdTarget.addEventListener('change', () => {
    const takesTarget = prev && prev.me.selfDestructTakesTarget;
    updateSdLabel(takesTarget, takesTarget ? els.sdTarget.value : null);
});

/** 抽屉：身份永远钉在顶上，下面就是发言记录；还能整个收起来把牌桌让出来。 */
els.drawerToggle.onclick = () => {
    const closed = els.drawer.classList.toggle('drawer-closed');
    els.drawerToggle.textContent = closed ? '▸' : '▾';
    scheduleLayout();
};

// 窗口尺寸一变，圆桌和座位的坐标要重算
window.addEventListener('resize', scheduleLayout);

document.getElementById('startBtn').onclick = () => {
    renderPresetList();
    renderSeatList();
    els.setupHint.textContent = '';
    showScreen('setup');
};
/** 离开牌桌：掐掉动画和定时器，别在首页偷偷推进。 */
function leaveTable() {
    runId += 1;
    onTable = false;
    clearTimeout(timer);
    hideVeil();
    showScreen('home');
}

document.getElementById('backHomeBtn').onclick = () => showScreen('home');
document.getElementById('homeBtn').onclick = leaveTable;

els.presetList.addEventListener('click', e => {
    const btn = e.target.closest('.preset-option');
    if (!btn) {
        return;
    }
    config.preset = btn.dataset.preset;
    config.seat = 1;
    renderPresetList();
    renderSeatList();
});

document.getElementById('dealBtn').onclick = () => {
    els.setupHint.textContent = '正在准备这局…';
    newGame(config.preset, config.seat).catch(err => {
        els.setupHint.textContent = `开局失败：${err.message}`;
    });
};

document.getElementById('restartBtn').onclick = () => newGame(config.preset, config.seat);
document.getElementById('overlayRestart').onclick = () => newGame(config.preset, config.seat);
document.getElementById('overlayHome').onclick = () => {
    els.overlay.classList.add('hidden');
    leaveTable();
};

/* 规则：首页和牌桌都能看 */
const openRules = () => els.rules.classList.remove('hidden');
const closeRules = () => els.rules.classList.add('hidden');
document.getElementById('homeRulesBtn').onclick = openRules;
document.getElementById('rulesBtn').onclick = openRules;
document.getElementById('rulesCloseBtn').onclick = closeRules;
document.getElementById('rulesOkBtn').onclick = closeRules;
els.rules.addEventListener('click', e => {
    if (e.target === els.rules) {
        closeRules();
    }
});

showScreen('home');