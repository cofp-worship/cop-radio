// church of philippi 라디오
// 방송실 화면이 보내는 MP3 조각을 받아, 듣는 사람들에게 인터넷 라디오처럼 그대로 흘려보냅니다.
// 외부 패키지 없이 Node.js만으로 동작합니다.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CFG = {
  port: Number(process.env.PORT || 8090),
  password: process.env.RADIO_PASSWORD || 'change-me',
  dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
  // 방송은 통역 방송실 화면에서 합니다 (예전 /broadcast 화면은 그쪽으로 보냄)
  boothUrl: process.env.BOOTH_URL || 'https://live.churchofphilippi.org/operator',
};
fs.mkdirSync(CFG.dataDir, { recursive: true });
const SETTINGS_FILE = path.join(CFG.dataDir, 'settings.json');
const PUBLIC = path.join(__dirname, 'public');

// ---------------------------------------------------------------- 설정 (방송이 없을 때 보이는 안내 문구)
const DEFAULT_SETTINGS = { offAirKo: '주일과 주중 모든 예배 시간에 방송합니다.', offAirEn: 'We broadcast during Sunday and weekday services.' };
function readSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    // 예전 기본 문구("주일 예배 시간에…")가 저장돼 있으면 새 기본 문구로 보여 줍니다.
    return s.offAirKo === '주일 예배 시간에 방송합니다.' ? DEFAULT_SETTINGS : s;
  } catch { return DEFAULT_SETTINGS; }
}
function saveSettings(s) { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2)); }

// ---------------------------------------------------------------- 방송 상태
const listeners = new Set();     // 소리를 받는 연결 (GET /live.mp3)
const watchers = new Set();      // 상태만 받는 연결 (SSE)
const recent = [];               // 새로 들어온 사람에게 먼저 보내 줄 최근 조각 (약 2초)
const RECENT_MAX = 4;
let onAir = false;
let broadcaster = null;          // { id, since, lastChunkAt }
let lastSeq = -1;
const STALE_MS = 8000;           // 8초 동안 조각이 안 오면 방송이 끊긴 것으로 봄

function status() {
  return { onAir, listeners: listeners.size, since: broadcaster?.since || null, ...readSettings() };
}
function notify() {
  const msg = `event: status\ndata: ${JSON.stringify(status())}\n\n`;
  for (const res of watchers) res.write(msg);
}
function endAir(reason) {
  if (!onAir) return;
  onAir = false; broadcaster = null; recent.length = 0; lastSeq = -1;
  for (const res of listeners) { try { res.end(); } catch {} }
  listeners.clear();
  console.log('방송 종료:', reason);
  notify();
}
setInterval(() => {
  if (onAir && broadcaster && Date.now() - broadcaster.lastChunkAt > STALE_MS) endAir('조각이 끊김');
  // 연결 유지용 신호
  for (const res of watchers) res.write(': ping\n\n');
}, 4000);

// ---------------------------------------------------------------- 도우미
function authed(req) {
  const key = String(req.headers['x-radio-key'] || '');
  const a = Buffer.from(key), b = Buffer.from(CFG.password);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff', '.ico': 'image/x-icon' };

// ---------------------------------------------------------------- 서버
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/healthz') return json(res, 200, { ok: true });

    // 듣기: 끝없이 이어지는 MP3
    if (p === '/live.mp3') {
      if (!onAir) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store, no-transform',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*',
      });
      for (const c of recent) res.write(c);   // 바로 소리가 나도록 최근 2초를 먼저
      listeners.add(res); notify();
      req.on('close', () => { listeners.delete(res); notify(); });
      return;
    }

    // 상태 (방송 중인지, 듣는 사람 수, 안내 문구)
    if (p === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*' });  // 통역 앱(live.churchofphilippi.org)에서도 방송 상태를 볼 수 있게
      res.write(`event: status\ndata: ${JSON.stringify(status())}\n\n`);
      watchers.add(res);
      req.on('close', () => watchers.delete(res));
      return;
    }

    // ---- 방송실 (비밀번호 필요)
    if (p.startsWith('/api/b/')) {
      if (!authed(req)) return json(res, 401, { error: 'Wrong password' });
      if (p === '/api/b/check') return json(res, 200, { ok: true, ...status(), broadcasterId: broadcaster?.id || null });

      if (p === '/api/b/start' && req.method === 'POST') {
        const id = String(req.headers['x-client-id'] || '');
        if (onAir && broadcaster && broadcaster.id !== id && Date.now() - broadcaster.lastChunkAt < STALE_MS)
          return json(res, 409, { error: '다른 컴퓨터가 방송 중입니다.' });
        onAir = true; broadcaster = { id, since: new Date().toISOString(), lastChunkAt: Date.now() };
        recent.length = 0; lastSeq = -1;
        console.log('방송 시작');
        notify();
        return json(res, 200, { ok: true });
      }

      if (p === '/api/b/chunk' && req.method === 'POST') {
        const id = String(req.headers['x-client-id'] || '');
        if (!onAir || !broadcaster || broadcaster.id !== id) return json(res, 409, { error: 'not on air' });
        const seq = Number(req.headers['x-seq']);
        const buf = await readBody(req);
        if (Number.isFinite(seq) && seq <= lastSeq) return json(res, 200, { ok: true, dup: true });
        lastSeq = Number.isFinite(seq) ? seq : lastSeq + 1;
        broadcaster.lastChunkAt = Date.now();
        if (buf.length) {
          recent.push(buf); if (recent.length > RECENT_MAX) recent.shift();
          for (const l of listeners) l.write(buf);
        }
        return json(res, 200, { ok: true, listeners: listeners.size });
      }

      if (p === '/api/b/stop' && req.method === 'POST') { endAir('방송실에서 멈춤'); return json(res, 200, { ok: true }); }

      if (p === '/api/b/settings' && req.method === 'POST') {
        const b = JSON.parse((await readBody(req)).toString() || '{}');
        const s = { offAirKo: String(b.offAirKo || '').slice(0, 200), offAirEn: String(b.offAirEn || '').slice(0, 200) };
        saveSettings(s); notify();
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    }

    // ---- 예전 라디오 방송실 화면 → 통역 방송실로
    if (p === '/broadcast' || p === '/broadcast.html') { res.writeHead(302, { Location: CFG.boothUrl, 'Cache-Control': 'no-store' }); return res.end(); }

    // ---- 화면 파일
    let file = p === '/' ? '/index.html' : p;
    const full = path.normalize(path.join(PUBLIC, file));
    if (!full.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      const ext = path.extname(full);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' || file === '/sw.js' ? 'no-cache' : 'public, max-age=86400' });
      res.end(data);
    });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: err.message });
  }
});
server.keepAliveTimeout = 120000;
server.requestTimeout = 0;   // 듣는 연결은 몇 시간씩 이어집니다
server.listen(CFG.port, () => {
  console.log(`church of philippi radio: http://localhost:${CFG.port}`);
  console.log(`  방송은 통역 방송실에서: ${CFG.boothUrl}`);
  if (CFG.password === 'change-me') console.log('  ※ RADIO_PASSWORD 환경변수를 설정하세요.');
});
