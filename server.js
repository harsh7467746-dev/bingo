// Bingo 5x5 live multiplayer server (zero dependencies: `node server.js`)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'index.html');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PLAYERS = 12;
const DISCONNECT_GRACE_MS = 15000;
const POLL_TIMEOUT_MS = 30000;
const LOBBY_PLAYER_TTL_MS = 60000;
const ROOM_TTL_MS = 6 * 3600 * 1000;

const rooms = new Map();

const LINES = (() => {
  const list = [];
  for (let r = 0; r < 5; r++) {
    list.push([0, 1, 2, 3, 4].map(c => r * 5 + c));
    list.push([0, 1, 2, 3, 4].map(c => c * 5 + r));
  }
  list.push([0, 6, 12, 18, 24], [4, 8, 12, 16, 20]);
  return list;
})();

const countLines = (board, called) => {
  if (!Array.isArray(board)) return 0;
  const set = new Set(called);
  return LINES.filter(line => line.every(i => set.has(board[i]))).length;
};

const validBoard = b =>
  Array.isArray(b) &&
  b.length === 25 &&
  new Set(b).size === 25 &&
  b.every(n => Number.isInteger(n) && n >= 1 && n <= 25);

const cleanName = s =>
  String(s || 'Player')
    .replace(/[\x00-\x1f\x7f<>&"']/g, '')
    .trim()
    .slice(0, 16) || 'Player';

const normCode = s => String(s || '').trim().toUpperCase();

const shuffle = a => {
  const copy = [...a];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

const newPlayer = name => ({
  name: cleanName(name),
  ready: false,
  board: null,
  lines: 0,
  online: true,
  res: null,
  dropTimer: null,
  leftAt: 0,
  left: false,
  lastSeen: Date.now()
});

function clearDropTimer(p) {
  if (p && p.dropTimer) {
    clearTimeout(p.dropTimer);
    p.dropTimer = null;
  }
}

function safeWrite(p, chunk) {
  if (!p.res || p.res.writableEnded || p.res.destroyed) {
    p.res = null;
    return false;
  }
  try {
    p.res.write(chunk);
    p.lastSeen = Date.now();
    return true;
  } catch (e) {
    p.res = null;
    return false;
  }
}

function closeStream(p, payload) {
  if (!p || !p.res) return;
  const stream = p.res;
  p.res = null;
  try {
    if (payload && !stream.writableEnded && !stream.destroyed) {
      stream.write('data: ' + JSON.stringify(payload) + '\n\n');
    }
    if (!stream.writableEnded && !stream.destroyed) stream.end();
  } catch (e) {}
}

function state(r) {
  return {
    code: r.code,
    roomId: r.roomId,
    completedRounds: r.completedRounds,
    scores: [...r.scores].map(([id, score]) => ({ id, ...score })),
    revision: r.revision,
    host: r.host,
    status: r.status,
    order: r.order,
    turn: r.turn,
    called: r.called,
    round: r.round,
    winners: r.winners,
    players: Object.fromEntries(
      [...r.players].map(([id, p]) => [
        id,
        { name: p.name, ready: p.ready, lines: p.lines, online: p.online }
      ])
    )
  };
}

function playerState(r, id) {
  const p = r.players.get(id);
  return { ...state(r), myBoard: p ? p.board : null };
}

function broadcast(r) {
  r.revision++;
  const base = state(r);
  for (const p of r.players.values()) {
    if (!p.res) continue;
    safeWrite(p, 'data: ' + JSON.stringify({ ...base, myBoard: p.board }) + '\n\n');
  }
}

function pickHost(r, preferOnlineOnly = false) {
  const online = [...r.players].find(([, p]) => p.online);
  if (online) return online[0];
  if (preferOnlineOnly) return r.host;
  const first = r.players.keys().next();
  return first.done ? null : first.value;
}

// Only remove expired players in the lobby; active cards remain available for reconnects.
function pruneLobby(r, now = Date.now(), keepId = null) {
  if (r.status !== 'lobby') return false;
  let changed = false;
  for (const [id, p] of r.players) {
    if (id !== keepId && !p.online && p.leftAt && now - p.leftAt >= LOBBY_PLAYER_TTL_MS) {
      clearDropTimer(p);
      r.players.delete(id);
      changed = true;
    }
  }
  if (!r.players.has(r.host)) r.host = pickHost(r);
  return changed;
}

function advance(r) {
  if (!r.order.length) return;
  r.turn++;
  for (let k = 0; k < r.order.length; k++) {
    const p = r.players.get(r.order[r.turn % r.order.length]);
    if (p && p.online) break;
    r.turn++;
  }
}

function syncOnlinePlayer(r, id, p) {
  clearDropTimer(p);
  const wasOffline = !p.online;
  p.online = true;
  p.leftAt = 0;
  p.lastSeen = Date.now();
  r.touched = Date.now();

  let changed = wasOffline;
  const hostP = r.players.get(r.host);
  if (!hostP || !hostP.online) {
    r.host = id;
    changed = true;
  }
  if (r.status === 'playing' && r.order.length) {
    const curId = r.order[r.turn % r.order.length];
    const curP = r.players.get(curId);
    if (!curP || (!curP.online && !curP.dropTimer)) {
      advance(r);
      changed = true;
    }
  }
  return changed;
}

function act(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Bad request' };
  const { action, id } = b;
  if (!id || typeof id !== 'string' || id.length > 40) return { error: 'Bad player id' };

  if (action === 'create') {
    let code;
    do {
      code = Array.from({ length: 4 }, () => CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]).join('');
    } while (rooms.has(code));
    const r = {
      code,
      roomId: randomUUID(),
      scores: new Map(),
      completedRounds: 0,
      revision: 0,
      host: id,
      status: 'lobby',
      order: [],
      turn: 0,
      called: [],
      round: 1,
      winners: [],
      players: new Map(),
      touched: Date.now()
    };
    r.players.set(id, newPlayer(b.name));
    rooms.set(code, r);
    return { code, state: playerState(r, id) };
  }

  const code = normCode(b.room);
  const r = rooms.get(code);
  if (!r) return { error: 'Room not found' };
  r.touched = Date.now();
  let me = r.players.get(id);

  if (action === 'join') {
    if (pruneLobby(r, Date.now(), id)) broadcast(r);
    if (!me) {
      if (r.players.size >= MAX_PLAYERS) return { error: 'Room is full' };
      me = newPlayer(b.name);
      r.players.set(id, me);
    } else {
      me.name = cleanName(b.name);
    }
    if (r.scores.has(id)) r.scores.get(id).name = me.name;
    me.left = false;
    syncOnlinePlayer(r, id, me);
    broadcast(r);
    return { code: r.code, state: playerState(r, id) };
  }

  if (!me || me.left) return { error: 'You are not in this room' };
  me.lastSeen = Date.now();

  if (action === 'leave') {
    clearDropTimer(me);
    closeStream(me);
    me.online = false;
    me.left = true;
    me.leftAt = Date.now();
    if (r.status === 'lobby') {
      r.players.delete(id);
      if (r.players.size === 0) {
        rooms.delete(r.code);
        return { ok: true };
      }
      if (r.host === id) r.host = pickHost(r);
    } else {
      if (r.host === id) r.host = pickHost(r, true);
      if (r.status === 'playing' && r.order[r.turn % r.order.length] === id) advance(r);
    }
    broadcast(r);
    return { ok: true };
  }

  if (action === 'ready') {
    if (r.status !== 'lobby') return { error: 'Game already started' };
    if (b.ready) {
      if (!validBoard(b.board)) return { error: 'Card must contain each number 1 to 25 once' };
      me.board = [...b.board];
      me.ready = true;
    } else {
      me.ready = false;
      me.board = null;
    }
  } else if (action === 'start') {
    if (r.host !== id || r.status !== 'lobby') return { error: 'Only the host can start' };
    const ids = [...r.players].filter(([, p]) => p.ready && p.online).map(([pid]) => pid);
    if (ids.length < 2) return { error: 'Need at least 2 ready players' };
    r.order = shuffle(ids);
    r.turn = 0;
    r.called = [];
    r.winners = [];
    r.status = 'playing';
    for (const p of r.players.values()) p.lines = 0;
  } else if (action === 'call') {
    const n = b.n;
    if (r.status !== 'playing' || r.order[r.turn % r.order.length] !== id) return { error: 'Not your turn' };
    if (!Number.isInteger(n) || n < 1 || n > 25 || r.called.includes(n)) return { error: 'Invalid number' };
    r.called.push(n);
    for (const pid of r.order) {
      const p = r.players.get(pid);
      if (p) p.lines = countLines(p.board, r.called);
    }
    r.winners = r.order.filter(pid => {
      const p = r.players.get(pid);
      return p && p.lines >= 5;
    });
    if (r.winners.length || r.called.length >= 25) {
      r.status = 'done';
      r.completedRounds++;
      for (const pid of r.order) {
        const p = r.players.get(pid);
        if (!p) continue;
        const score = r.scores.get(pid) || { name: p.name, played: 0, wins: 0 };
        score.name = p.name;
        score.played++;
        if (r.winners.includes(pid)) score.wins++;
        r.scores.set(pid, score);
      }
    } else advance(r);
  } else if (action === 'skip') {
    if (r.host !== id || r.status !== 'playing') return { error: 'Only the host can skip' };
    advance(r);
  } else if (action === 'again') {
    if (r.host !== id || r.status !== 'done') return { error: 'Only the host can restart' };
    r.status = 'lobby';
    r.order = [];
    r.turn = 0;
    r.called = [];
    r.winners = [];
    r.round++;
    const now = Date.now();
    for (const [pid, p] of r.players) {
      if (!p.online && p.leftAt && now - p.leftAt > 30000) {
        clearDropTimer(p);
        r.players.delete(pid);
      } else {
        p.ready = false;
        p.board = null;
        p.lines = 0;
      }
    }
    if (!r.players.has(r.host)) r.host = pickHost(r);
  } else {
    return { error: 'Unknown action' };
  }

  broadcast(r);
  return { ok: true, state: playerState(r, id) };
}

function handleEvents(req, res, url) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const code = normCode(url.searchParams.get('room'));
  const id = url.searchParams.get('id');
  const r = rooms.get(code);
  const p = r && id ? r.players.get(id) : null;
  if (!p || p.left) {
    res.write('data: {"gone":true}\n\n');
    return res.end();
  }

  if (p.res && p.res !== res) {
    closeStream(p, { replaced: true });
  }

  p.res = res;
  syncOnlinePlayer(r, id, p);

  if (typeof res.setTimeout === 'function') res.setTimeout(0);
  res.on('error', () => {});
  req.on('error', () => {});

  res.on('close', () => {
    if (p.res !== res) return;
    p.res = null;
    clearDropTimer(p);
    p.dropTimer = setTimeout(() => {
      p.dropTimer = null;
      if (p.res || rooms.get(r.code) !== r || r.players.get(id) !== p) return;
      p.online = false;
      p.leftAt = Date.now();
      if (r.host === id) {
        const next = pickHost(r, true);
        if (next !== r.host) r.host = next;
      }
      if (r.status === 'playing' && r.order[r.turn % r.order.length] === id) {
        advance(r);
      }
      broadcast(r);
    }, DISCONNECT_GRACE_MS);
  });

  // Pad first chunk so buffering proxies and HTTP scanners flush immediately
  safeWrite(p, ': ' + ' '.repeat(2048) + '\n\n');
  broadcast(r);
}

function handleState(res, url) {
  const code = normCode(url.searchParams.get('room'));
  const id = url.searchParams.get('id');
  const r = rooms.get(code);
  const p = r && id ? r.players.get(id) : null;
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  });
  if (!p || p.left) return res.end(JSON.stringify({ gone: true }));

  const changed = syncOnlinePlayer(r, id, p);
  if (changed) broadcast(r);
  res.end(JSON.stringify({ state: playerState(r, id) }));
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch (e) {
    res.writeHead(400);
    return res.end('Bad request');
  }

  if (req.method === 'POST' && url.pathname === '/api') {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > 10000) {
        settled = true;
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'Request too large' }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request' }));
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      let out;
      try {
        out = act(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        out = { error: 'Bad request' };
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    });
  } else if (req.method === 'GET' && url.pathname === '/events') {
    handleEvents(req, res, url);
  } else if (req.method === 'GET' && url.pathname === '/state') {
    handleState(res, url);
  } else if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(INDEX, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Failed to load index.html');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } else if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Stop the other server or set PORT=3001.`);
  } else {
    console.error('Server error:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  console.log('Bingo running on http://localhost:' + PORT);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        console.log('LAN address: http://' + info.address + ':' + PORT);
      }
    }
  }
});

setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    let changed = false;
    for (const [id, p] of r.players) {
      if (!p.res && !p.dropTimer && p.online && now - p.lastSeen > POLL_TIMEOUT_MS) {
        p.online = false;
        p.leftAt = now;
        changed = true;
        if (r.host === id) r.host = pickHost(r, true);
        if (r.status === 'playing' && r.order[r.turn % r.order.length] === id) advance(r);
      }
    }
    if (pruneLobby(r, now)) changed = true;
    if (changed) broadcast(r);
  }
}, 2000).unref();

setInterval(() => {
  for (const r of rooms.values()) {
    for (const p of r.players.values()) {
      if (p.res) safeWrite(p, ': ping\n\n');
    }
  }
}, 20000).unref();

setInterval(() => {
  const cut = Date.now() - ROOM_TTL_MS;
  for (const [code, r] of rooms) {
    const anyOnline = [...r.players.values()].some(p => p.online);
    if (!anyOnline && r.touched < cut) {
      for (const p of r.players.values()) {
        clearDropTimer(p);
        closeStream(p, { gone: true });
      }
      rooms.delete(code);
    }
  }
}, 600000).unref();
