/**
 * 零依赖 HTTP 服务：静态文件 + 一局狼人杀的 JSON API。
 *
 * 只监听 127.0.0.1，不做鉴权——这是本地单人游戏，不要暴露到公网。
 *
 *   node server.js            # 默认 http://127.0.0.1:7788
 *   PORT=9000 node server.js
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {GameSession} from './session.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, '..', 'public');
const PORT = Number(process.env.PORT || 7788);
const HOST = '127.0.0.1';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

/** 一局一个 session；单人是常态，留 Map 是为了以后能开多桌。 */
const sessions = new Map();

function sendJson(res, code, body) {
    const text = JSON.stringify(body);
    res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store'
    });
    res.end(text);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch (err) {
                reject(new Error(`请求体不是合法 JSON: ${err.message}`));
            }
        });
        req.on('error', reject);
    });
}

/** 静态文件：只允许 public/ 下的路径，防目录穿越。 */
function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const target = path.resolve(PUBLIC, rel);
    if (!target.startsWith(PUBLIC + path.sep) && target !== PUBLIC) {
        sendJson(res, 403, {error: '越界访问'});
        return;
    }
    fs.readFile(target, (err, data) => {
        if (err) {
            sendJson(res, 404, {error: '未找到'});
            return;
        }
        res.writeHead(200, {
            'content-type': MIME[path.extname(target)] || 'application/octet-stream',
            'content-length': data.length,
            'cache-control': 'no-store'
        });
        res.end(data);
    });
}

/** 返回状态；本局结束时顺手把过程记录落盘（开发期复盘用）。 */
function sendState(res, session, state) {
    if (state.over) {
        try {
            session.saveTranscript();
        } catch {
            // 落盘失败不能影响游戏
        }
    }
    sendJson(res, 200, state);
}

async function handleApi(req, res, pathname) {
    if (pathname === '/api/new' && req.method === 'POST') {
        const body = await readBody(req);
        const session = await GameSession.create({
            preset: body.preset || '9-standard',
            humanSeat: body.humanSeat || 1
        });
        const id = `g${sessions.size + 1}_${Date.now().toString(36)}`;
        session.id = id;
        sessions.set(id, session);
        console.log(`[局 ${id}] 发言：${session.speakerLabel}`);
        // 不在这里 advance：开局停在第一个待决策上，由前端一帧一帧往前推
        sendJson(res, 200, {id, state: session.state()});
        return;
    }

    const id = new URL(req.url, `http://${HOST}`).searchParams.get('id');
    const session = id ? sessions.get(id) : null;
    if (!session) {
        sendJson(res, 404, {error: '没有这局游戏'});
        return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
        sendJson(res, 200, session.state());
        return;
    }

    // 本局的公开过程记录（谁参选、谁投了谁、谁说了什么）
    if (pathname === '/api/log' && req.method === 'GET') {
        sendJson(res, 200, {log: session.transcript()});
        return;
    }

    // 推进一步：做一个 AI 决策就返回，节奏由前端控制
    if (pathname === '/api/next' && req.method === 'POST') {
        sendState(res, session, await session.step());
        return;
    }

    if (pathname === '/api/act' && req.method === 'POST') {
        const body = await readBody(req);
        try {
            // 只提交人类自己的意图——下一步由 /api/next 推
            sendState(res, session, await session.submitOnce(body.intent));
        } catch (err) {
            sendJson(res, 400, {error: err.message, state: session.state()});
        }
        return;
    }

    // 自爆：白天任意时刻都能发动，不要求「现在轮到你」
    if (pathname === '/api/selfDestruct' && req.method === 'POST') {
        const body = await readBody(req);
        try {
            sendState(res, session, session.selfDestruct(body.target ?? null));
        } catch (err) {
            sendJson(res, 400, {error: err.message, state: session.state()});
        }
        return;
    }

    sendJson(res, 404, {error: '未知接口'});
}

const server = http.createServer((req, res) => {
    const pathname = req.url.split('?')[0];
    if (pathname.startsWith('/api/')) {
        handleApi(req, res, pathname).catch(err => sendJson(res, 500, {error: err.message}));
        return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, {error: '只接受 GET'});
        return;
    }
    serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
    console.log(`狼人杀已启动: http://${HOST}:${PORT}`);
    console.log('发言默认走本机大模型（ducc -p）；设置 WW_LLM_PROVIDER=none 可强制模板');
});