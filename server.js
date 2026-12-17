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
// 듣는 연결 (GET /live.mp3, /dvr.mp3). { res, queue }: queue가 배열이면 아직 저장된 앞부분을 보내는 중이라
// 새로 들어온 조각은 거기에 모아 두었다가 이어서 보냅니다.
const listeners = new Set();
const watchers = new Set();      // 상태만 받는 연결 (SSE)
const recent = [];               // 새로 들어온 사람에게 먼저 보내 줄 최근 조각 (약 2초)
const RECENT_MAX = 4;
let onAir = false;
let broadcaster = null;          // { id, since, lastChunkAt }
let lastSeq = -1;
const STALE_MS = 8000;           // 8초 동안 조각이 안 오면 방송이 끊긴 것으로 봄

// ---------------------------------------------------------------- 되감기 (이번 방송 전체를 디스크에 저장)
// 유튜브 생방송처럼 앱에서 뒤로 감았다가 끝으로 가면 다시 생방송으로 듣게 합니다.
// 방송을 시작할 때마다 새로 씁니다. 3시간에 약 130MB.
const DVR_FILE = path.join(CFG.dataDir, 'dvr.mp3');
const DVR_MAX_BYTES = Number(process.env.DVR_MAX_MB || 400) * 1024 * 1024;
const dvr = { fd: null, bytes: 0, bps: 12000, index: [] };   // index: 조각마다 { sec, off } (조각은 MP3 프레임 단위로 끊겨 있음)

// MP3 첫 프레임 머리에서 비트레이트(바이트/초)를 읽습니다. 못 읽으면 96kbps로 봅니다.
function mp3BytesPerSec(buf) {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
    const ver = (buf[i + 1] >> 3) & 3, layer = (buf[i + 1] >> 1) & 3, bi = buf[i + 2] >> 4;
    if (layer !== 1 || bi === 0 || bi === 15 || ver === 1) continue;   // Layer III만
    const v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const v2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    return (ver === 3 ? v1 : v2)[bi] * 1000 / 8;
  }
  return 12000;
}
function dvrReset() {
  if (dvr.fd != null) { try { fs.closeSync(dvr.fd); } catch {} }
  dvr.fd = fs.openSync(DVR_FILE, 'w'); dvr.bytes = 0; dvr.bps = 12000; dvr.index = [];
}
function dvrAppend(buf) {
  if (dvr.fd == null) return;
  if (dvr.bytes + buf.length > DVR_MAX_BYTES) return;   // 너무 길어지면 그 뒤로는 되감기 없이 생방송만
  if (!dvr.index.length) dvr.bps = mp3BytesPerSec(buf);
  fs.writeSync(dvr.fd, buf, 0, buf.length, dvr.bytes);
  dvr.index.push({ sec: dvr.bytes / dvr.bps, off: dvr.bytes });
  dvr.bytes += buf.length;
}
const dvrSeconds = () => dvr.bytes / dvr.bps;
// sec초 지점(또는 그 바로 앞)에서 시작하는 조각의 위치
function dvrOffsetAt(sec) {
  const ix = dvr.index;
  let lo = 0, hi = ix.length - 1, best = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (ix[m].sec <= sec) { best = m; lo = m + 1; } else hi = m - 1; }
  return ix.length ? ix[best] : { sec: 0, off: 0 };
}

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
  // 뒤로 감아 듣던 사람은 저장된 부분 끝까지 마저 듣고 끝납니다.
  for (const l of listeners) { if (l.queue) l.endAfter = true; else { try { l.res.end(); } catch {} } }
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
    // /live.mp3 = 지금부터, /dvr.mp3?from=초 = 이번 방송의 그 지점부터 들려주고 생방송까지 그대로 이어감
    if (p === '/live.mp3' || p === '/dvr.mp3') {
      if (!onAir) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store, no-transform',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*',
      });
      const l = { res, queue: null, endAfter: false };
      const from = Number(url.searchParams.get('from'));
      if (p === '/dvr.mp3' && Number.isFinite(from) && dvr.index.length && from < dvrSeconds() - 2) {
        // 저장된 부분을 파일에서 보내는 동안 새 조각은 queue에 모았다가 이어 붙입니다.
        const start = dvrOffsetAt(Math.max(0, from)).off, end = dvr.bytes;
        l.queue = [];
        const rs = fs.createReadStream(DVR_FILE, { start, end: end - 1 });
        rs.on('error', () => { try { res.end(); } catch {} });
        rs.on('end', () => {
          for (const c of l.queue) res.write(c);
          l.queue = null;
          if (l.endAfter) res.end();
        });
        rs.pipe(res, { end: false });
        req.on('close', () => rs.destroy());
      } else {
        for (const c of recent) res.write(c);   // 바로 소리가 나도록 최근 2초를 먼저
      }
      listeners.add(l); notify();
      req.on('close', () => { listeners.delete(l); notify(); });
      return;
    }

    // 되감기 정보: 이번 방송이 지금까지 몇 초 저장됐는지
    if (p === '/api/dvr') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return json(res, 200, { onAir, since: broadcaster?.since || null, seconds: onAir ? dvrSeconds() : 0 });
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
        const wasSame = onAir && broadcaster && broadcaster.id === id && dvr.fd != null;
        onAir = true; broadcaster = { id, since: wasSame ? broadcaster.since : new Date().toISOString(), lastChunkAt: Date.now() };
        recent.length = 0; lastSeq = -1;
        // 같은 컴퓨터가 잠깐 끊겼다 다시 시작한 경우가 아니면 되감기 저장을 새로 시작
        if (!wasSame) dvrReset();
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
          try { dvrAppend(buf); } catch (e) { console.error('되감기 저장 실패:', e.message); }
          for (const l of listeners) { if (l.queue) l.queue.push(buf); else l.res.write(buf); }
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
