'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const MAX_PLAYERS = 8;

// ---------- static file server ----------
const server = http.createServer((req, res) => {
  let url = req.url.split('?')[0];
  if (url === '/') url = '/index.html';
  const file = path.join(PUBLIC, path.normalize(url));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server });

// ---------- game rules ----------
const COLORS = ['red', 'yellow', 'green', 'blue'];

function makeDeck() {
  const deck = [];
  let id = 0;
  const add = (color, value) => deck.push({ id: id++, color, value });
  for (const c of COLORS) {
    add(c, '0');
    for (let n = 1; n <= 9; n++) { add(c, String(n)); add(c, String(n)); }
    for (const v of ['skip', 'reverse', 'draw2']) { add(c, v); add(c, v); }
  }
  for (let i = 0; i < 4; i++) { add('wild', 'wild'); add('wild', 'wild4'); }
  return deck;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function canPlay(card, top, color) {
  return card.color === 'wild' || card.color === color || card.value === top.value;
}

// With "+2 on +2" on, a pending penalty can only be answered with another +2 (any color)
function playable(g, card) {
  if (g.pending > 0) return card.value === 'draw2';
  return canPlay(card, g.discard[g.discard.length - 1], g.color);
}

const rooms = new Map();
let nextPlayerId = 1;

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function log(room, msg) {
  room.game.log.push(msg);
  if (room.game.log.length > 30) room.game.log.shift();
}

// Events tell the clients what to animate: deal, play, draw, banner
function addEvent(game, evt) {
  game.events.push(Object.assign({ id: ++game.eventSeq }, evt));
  if (game.events.length > 24) game.events.shift();
}

// Move cards from the draw pile into a player's hand and tell clients to animate it
function giveCards(game, player, n) {
  const cards = drawFromPile(game, n);
  if (!cards.length) return [];
  player.hand.push(...cards);
  player.said = false;
  addEvent(game, { type: 'draw', pid: player.id, n: cards.length, ids: cards.map(c => c.id) });
  return cards;
}

function drawFromPile(game, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (game.draw.length === 0) {
      const top = game.discard.pop();
      game.draw = shuffle(game.discard);
      game.discard = [top];
    }
    if (game.draw.length === 0) break;
    out.push(game.draw.pop());
  }
  return out;
}

function advance(game, steps) {
  const n = game.order.length;
  game.turn = (((game.turn + game.dir * steps) % n) + n) % n;
  game.drew = false;
  game.drawnId = null;
}

function startGame(room) {
  const deck = shuffle(makeDeck());
  const players = room.players;
  for (const p of players) { p.hand = []; p.said = false; }
  const game = {
    draw: deck, discard: [], order: players.map(p => p.id), turn: Math.floor(Math.random() * players.length),
    dir: 1, color: null, drew: false, drawnId: null, vulnerable: null, winner: null, log: [],
    finished: [], events: [], eventSeq: 0, pending: 0, stack2: !!room.settings.stack2,
  };
  for (const p of players) p.rank = null;
  room.game = game;
  const per = Math.min(12, Math.max(7, room.settings.startCards | 0 || 7));
  for (let i = 0; i < per; i++) for (const p of players) p.hand.push(game.draw.pop());
  // first card must be a plain number card
  const idx = game.draw.findIndex(c => /^\d$/.test(c.value));
  const first = game.draw.splice(idx, 1)[0];
  game.discard.push(first);
  game.color = first.color;
  addEvent(game, { type: 'deal', first, n: per });
  room.phase = 'playing';
  log(room, 'Game started!');
  broadcast(room);
  scheduleBot(room);
}

function playerById(room, id) { return room.players.find(p => p.id === id); }
function currentPlayer(room) { return playerById(room, room.game.order[room.game.turn]); }
function nextPlayer(room) {
  const g = room.game;
  const n = g.order.length;
  return playerById(room, g.order[(((g.turn + g.dir) % n) + n) % n]);
}

function doPlay(room, p, cardId, chosenColor) {
  const g = room.game;
  if (room.phase !== 'playing' || currentPlayer(room) !== p) return 'Not your turn';
  const card = p.hand.find(c => c.id === cardId);
  if (!card) return 'Card not in hand';
  if (g.drew && g.drawnId !== cardId) return 'You can only play the card you just drew';
  const top = g.discard[g.discard.length - 1];
  if (g.pending > 0 && card.value !== 'draw2') return `Play a +2 or draw ${g.pending} cards`;
  if (!playable(g, card)) return 'That card cannot be played';
  if (card.color === 'wild' && !COLORS.includes(chosenColor)) return 'Choose a color';

  g.vulnerable = null;
  p.hand = p.hand.filter(c => c.id !== cardId);
  g.discard.push(card);
  g.color = card.color === 'wild' ? chosenColor : card.color;
  const label = card.color === 'wild' ? `${card.value === 'wild4' ? 'Wild +4' : 'Wild'} (${g.color})` : `${card.color} ${card.value}`;
  log(room, `${p.name} played ${label}`);
  addEvent(g, { type: 'play', pid: p.id, card });
  if (card.color === 'wild') addEvent(g, { type: 'banner', text: `Color changed to ${g.color.toUpperCase()}!`, color: g.color, by: p.name });

  const finishing = p.hand.length === 0;
  if (finishing) {
    g.finished.push(p.id);
    p.rank = g.finished.length;
    if (p.rank === 1) { g.winner = p.id; p.wins = (p.wins || 0) + 1; }
    log(room, `${p.name} finished in place #${p.rank}!`);
    addEvent(g, { type: 'banner', text: `${p.name} finished #${p.rank}!`, color: null, by: null });
    if (g.order.length - 1 === 1) {
      // only one player left: they are last. Round over.
      const lastId = g.order.find(id => id !== p.id);
      const last = playerById(room, lastId);
      g.finished.push(lastId);
      last.rank = g.finished.length;
      log(room, `${last.name} is last. Round over!`);
      room.phase = 'over';
      broadcast(room);
      return null;
    }
  } else if (p.hand.length === 1) {
    if (!p.said) { g.vulnerable = p.id; log(room, `${p.name} has one card left and didn't call it!`); }
    else log(room, `${p.name} calls LAST CARD!`);
  } else p.said = false;

  const n = g.order.length;
  switch (card.value) {
    case 'skip':
      log(room, `${nextPlayer(room).name} is skipped`);
      advance(g, 2);
      break;
    case 'reverse':
      g.dir *= -1;
      if (n === 2) { log(room, 'Reverse acts as skip'); advance(g, 2); }
      else { log(room, 'Direction reversed'); advance(g, 1); }
      break;
    case 'draw2': {
      const v = nextPlayer(room);
      if (g.stack2) {
        // "+2 on +2": the penalty grows until someone cannot (or will not) answer with another +2
        g.pending += 2;
        log(room, `${v.name} must play a +2 or draw ${g.pending}`);
        addEvent(g, { type: 'banner', text: `+${g.pending} for ${v.name}!`, color: null, by: null });
        advance(g, 1);
      } else {
        giveCards(g, v, 2);
        log(room, `${v.name} draws 2 and is skipped`);
        advance(g, 2);
      }
      break;
    }
    case 'wild4': {
      const v = nextPlayer(room);
      giveCards(g, v, 4);
      log(room, `${v.name} draws 4 and is skipped`);
      advance(g, 2);
      break;
    }
    default:
      advance(g, 1);
  }
  if (finishing) {
    // remove the finished player from the turn order; the next player stays on turn
    const nextId = g.order[g.turn];
    g.order.splice(g.order.indexOf(p.id), 1);
    g.turn = g.order.indexOf(nextId);
    g.drew = false; g.drawnId = null;
  }
  broadcast(room);
  scheduleBot(room);
  return null;
}

function doDraw(room, p) {
  const g = room.game;
  if (room.phase !== 'playing' || currentPlayer(room) !== p) return 'Not your turn';
  if (g.drew) return 'You already drew this turn';
  g.vulnerable = null;
  if (g.pending > 0) {
    // answering a +2 stack by taking the whole penalty; the turn is lost
    const n = g.pending;
    g.pending = 0;
    const got = giveCards(g, p, n);
    log(room, `${p.name} draws ${got.length} cards`);
    advance(g, 1);
    broadcast(room);
    scheduleBot(room);
    return null;
  }
  const [card] = giveCards(g, p, 1);
  if (!card) { advance(g, 1); broadcast(room); scheduleBot(room); return null; }
  const top = g.discard[g.discard.length - 1];
  if (canPlay(card, top, g.color)) {
    g.drew = true;
    g.drawnId = card.id;
    log(room, `${p.name} drew a card`);
  } else {
    log(room, `${p.name} drew a card and passed`);
    advance(g, 1);
  }
  broadcast(room);
  scheduleBot(room);
  return null;
}

function doPass(room, p) {
  const g = room.game;
  if (room.phase !== 'playing' || currentPlayer(room) !== p) return 'Not your turn';
  if (!g.drew) return 'Draw a card first';
  log(room, `${p.name} kept the card and passed`);
  advance(g, 1);
  broadcast(room);
  scheduleBot(room);
  return null;
}

function doLastCard(room, p) {
  const g = room.game;
  if (room.phase !== 'playing') return null;
  if (g.vulnerable === p.id) { g.vulnerable = null; p.said = true; log(room, `${p.name} calls LAST CARD just in time!`); }
  else if (p.hand.length <= 2) p.said = true;
  broadcast(room);
  return null;
}

function doCatch(room, p) {
  const g = room.game;
  if (room.phase !== 'playing' || !g.vulnerable || g.vulnerable === p.id || p.rank) return 'Nothing to catch';
  const v = playerById(room, g.vulnerable);
  g.vulnerable = null;
  if (v) {
    giveCards(g, v, 2);
    log(room, `${p.name} caught ${v.name}! ${v.name} draws 2`);
  }
  broadcast(room);
  return null;
}

// ---------- bots ----------
function scheduleBot(room) {
  clearTimeout(room.timer);
  if (room.phase !== 'playing') return;
  const p = currentPlayer(room);
  if (!p || !p.bot) return;
  const fast = !!process.env.BOT_FAST; // used by the automated tests
  room.timer = setTimeout(() => botMove(room), fast ? 15 : 900 + Math.random() * 700);
}

function botMove(room) {
  if (room.phase !== 'playing') return;
  const g = room.game;
  const p = currentPlayer(room);
  if (!p || !p.bot) return;
  const top = g.discard[g.discard.length - 1];
  let options = p.hand.filter(c => playable(g, c));
  if (g.drew) options = options.filter(c => c.id === g.drawnId);
  if (options.length === 0) {
    if (g.drew) doPass(room, p); else doDraw(room, p);
    return;
  }
  const score = c => (c.color === 'wild' ? (c.value === 'wild4' ? 1 : 2) : /^\d$/.test(c.value) ? 4 : 6) + Math.random() * 2;
  options.sort((a, b) => score(b) - score(a));
  const card = options[0];
  const counts = {};
  for (const c of p.hand) if (c.color !== 'wild') counts[c.color] = (counts[c.color] || 0) + 1;
  const best = COLORS.slice().sort((a, b) => (counts[b] || 0) - (counts[a] || 0))[0];
  if (p.hand.length === 2 && Math.random() < 0.8) p.said = true;
  doPlay(room, p, card.id, best);
}

// ---------- state broadcast ----------
function viewFor(room, p) {
  const base = {
    t: 'state', v: 4, settings: room.settings, code: room.code, phase: room.phase, youId: p.id, hostId: room.hostId,
    players: room.players.map(q => ({ id: q.id, name: q.name, bot: !!q.bot, wins: q.wins || 0, count: q.hand ? q.hand.length : 0, rank: q.rank || null })),
  };
  if (room.game) {
    const g = room.game;
    Object.assign(base, {
      hand: p.hand, top: g.discard[g.discard.length - 1], color: g.color, dir: g.dir,
      turnId: g.order[g.turn], drawnId: g.drawnId, drew: g.drew, vulnerable: g.vulnerable,
      winner: g.winner, drawCount: g.draw.length, log: g.log.slice(-8), order: g.order,
      // other players must not learn which card ids someone drew
      events: g.events.slice(-16).map(e => (e.type === 'draw' && e.pid !== p.id) ? Object.assign({}, e, { ids: [] }) : e),
      finished: g.finished, pending: g.pending, stack2: g.stack2,
    });
  }
  return base;
}

function broadcast(room) {
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(viewFor(room, p)));
  }
}

function sendErr(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', msg })); }

// ---------- connections ----------
function removePlayer(ws) {
  const room = ws.room;
  const p = ws.player;
  ws.room = null; ws.player = null;
  if (!room || !p) return;
  if (room.phase === 'lobby') {
    room.players = room.players.filter(q => q !== p);
  } else {
    p.bot = true; p.ws = null;
    if (!p.name.endsWith('(bot)')) p.name += ' (bot)';
    if (room.game) log(room, `${p.name} left - a bot takes over`);
  }
  const humans = room.players.filter(q => !q.bot);
  if (humans.length === 0) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  if (room.hostId === p.id) room.hostId = humans[0].id;
  broadcast(room);
  if (room.phase === 'playing') scheduleBot(room);
}

function cleanName(s) {
  s = String(s || '').replace(/[<>&"']/g, '').trim().slice(0, 14);
  return s || 'Player';
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const room = ws.room, p = ws.player;
    const reply = err => { if (err) sendErr(ws, err); };

    switch (m.t) {
      case 'create': {
        if (room) return;
        const code = makeCode();
        const pl = { id: nextPlayerId++, name: cleanName(m.name), ws, hand: [], wins: 0 };
        const r = { code, players: [pl], hostId: pl.id, phase: 'lobby', game: null, timer: null, settings: { stack2: false, startCards: 7 } };
        rooms.set(code, r);
        ws.room = r; ws.player = pl;
        broadcast(r);
        break;
      }
      case 'join': {
        if (room) return;
        const r = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!r) return sendErr(ws, 'Room not found');
        if (r.phase !== 'lobby') return sendErr(ws, 'Game already started');
        if (r.players.length >= MAX_PLAYERS) return sendErr(ws, 'Room is full');
        const pl = { id: nextPlayerId++, name: cleanName(m.name), ws, hand: [], wins: 0 };
        r.players.push(pl);
        ws.room = r; ws.player = pl;
        broadcast(r);
        break;
      }
      case 'addBot': {
        if (!room || room.hostId !== p.id || room.phase !== 'lobby') return;
        if (room.players.length >= MAX_PLAYERS) return sendErr(ws, 'Room is full');
        const names = ['Robo', 'Bolt', 'Pixel', 'Nova', 'Zed', 'Echo', 'Sparky', 'Byte'];
        const used = new Set(room.players.map(q => q.name));
        const nm = names.find(n => !used.has(n + ' (bot)')) || 'Bot';
        room.players.push({ id: nextPlayerId++, name: nm + ' (bot)', bot: true, ws: null, hand: [], wins: 0 });
        broadcast(room);
        break;
      }
      case 'removeBot': {
        if (!room || room.hostId !== p.id || room.phase !== 'lobby') return;
        const idx = room.players.map(q => q.bot).lastIndexOf(true);
        if (idx >= 0) room.players.splice(idx, 1);
        broadcast(room);
        break;
      }
      case 'start':
      case 'rematch': {
        if (!room || room.hostId !== p.id) return;
        if (m.t === 'start' && room.phase !== 'lobby') return;
        if (m.t === 'rematch' && room.phase !== 'over') return;
        if (room.players.length < 2) return sendErr(ws, 'Need at least 2 players (add a bot!)');
        startGame(room);
        break;
      }
      case 'setting': {
        if (!room || room.hostId !== p.id || room.phase === 'playing') return;
        if (m.key === 'stack2') { room.settings.stack2 = !!m.value; broadcast(room); }
        else if (m.key === 'startCards') {
          const v = Math.round(Number(m.value));
          if (Number.isFinite(v)) { room.settings.startCards = Math.min(12, Math.max(7, v)); broadcast(room); }
        }
        break;
      }
      case 'play': if (room) reply(doPlay(room, p, m.cardId, m.color)); break;
      case 'draw': if (room) reply(doDraw(room, p)); break;
      case 'pass': if (room) reply(doPass(room, p)); break;
      case 'lastcard': if (room) reply(doLastCard(room, p)); break;
      case 'catch': if (room) reply(doCatch(room, p)); break;
      case 'leave': removePlayer(ws); ws.send(JSON.stringify({ t: 'left' })); break;
    }
  });
  ws.on('close', () => removePlayer(ws));
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Younoo running on http://localhost:${PORT}`));
