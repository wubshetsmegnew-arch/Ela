// CRASH GUARD + DIAGNOSTICS: an unexpected error is written to the log instead of killing the
// server (which wipes the running round). Look for [CRASH-GUARD], [BOOT] and [MEM] in Render Logs.
process.on('unhandledRejection', (reason) => {
  console.error('[CRASH-GUARD] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[CRASH-GUARD] uncaughtException:', err && err.stack ? err.stack : err);
});
console.log('[BOOT] server process starting', new Date().toISOString(), 'node', process.version);

const express = require('express');
const http = require('http');
const https = require('https');
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');
const cors = require('cors');
const crypto = require('crypto');
const { initStorage } = require('./storage');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const STORAGE_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
if (!fs.existsSync(STORAGE_DIR)) {
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
}

const UPLOADS_DIR = path.join(STORAGE_DIR, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
app.use('/uploads', express.static(UPLOADS_DIR));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingInterval: 15000,
  pingTimeout: 25000
});

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = (process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '').trim();
const ADMIN_ID = Number(process.env.ADMIN_ID || 7379955498);
const ADMIN_PIN = String(process.env.ADMIN_PIN || '1219').trim();
const CHANNEL_USERNAME = process.env.CHANNEL_USERNAME || '@zinabingo';
const CHANNEL_URL = process.env.CHANNEL_URL || 'https://t.me/zinabingo';
const WEBAPP_URL = process.env.WEBAPP_URL || 'https://ela-jbix.onrender.com';
const SUPPORT_USER_ID = String(process.env.SUPPORT_USER_ID || ADMIN_ID).trim();
const SUPPORT_USERNAME = String(process.env.SUPPORT_USERNAME || SUPPORT_USER_ID).trim();

const HOUSE_COMMISSION = 0.20;
const LOBBY_SECONDS = 30;
const CALL_INTERVAL_MS = 2500;
const TOTAL_BOARDS = 600;
const MAX_BOARDS_PER_PLAYER = 2;

const storage = initStorage({
  storageDir: STORAGE_DIR,
  defaultStore: {
    settings: {
      telebirr: '09XXXXXXXX (ስም ያስገቡ)',
      cbe: '1000XXXXXXXXX (ስም ያስገቡ)',
      welcomeBonus: 10,
      minDeposit: 20,
      minWithdraw: 50
    },
    users: {},
    requests: {},
    claimedBonusUsers: {}
  },
  onAfterLoad: (st, backup) => {
    st.claimedBonusUsers = {
      ...(st.claimedBonusUsers || {}),
      ...(backup && backup.claimedBonusUsers ? backup.claimedBonusUsers : {})
    };

    for (const [uid, u] of Object.entries(st.users || {})) {
      if (
        u &&
        (u.bonusClaimed ||
          u.welcomeBonusGiven ||
          (Array.isArray(u.history) && u.history.some((h) => h && h.type === 'welcome_bonus')))
      ) {
        u.bonusClaimed = true;
        u.welcomeBonusGiven = true;
        if (!st.claimedBonusUsers[uid]) {
          st.claimedBonusUsers[uid] = {
            claimedAt: u.createdAt || new Date().toISOString(),
            amount: Number(u.bonus || (st.settings && st.settings.welcomeBonus) || 0)
          };
        }
      }
    }
  },
  onAfterSave: () => {
    emitAdminStatsToAdmins();
  }
});

const store = storage.store;
const saveStore = storage.saveStore;

const onlineUsersMap = new Map();

function markUserOnline(userId, info = {}, socketId = null) {
  if (!userId) return;
  const uid = String(userId).trim();
  if (!uid || uid.startsWith('guest-')) return;
  const existingUser = store.users[uid];
  const prev = onlineUsersMap.get(uid) || { sockets: new Set() };
  if (socketId) prev.sockets.add(socketId);
  const name =
    (info.firstName && info.firstName !== 'Player' && info.firstName !== 'Guest' ? info.firstName : null) ||
    (existingUser && existingUser.firstName) ||
    prev.name ||
    'Player';
  const username = info.username || (existingUser && existingUser.username) || prev.username || '';
  onlineUsersMap.set(uid, {
    id: uid,
    name,
    username,
    lastSeen: new Date().toISOString(),
    lastSeenMs: Date.now(),
    sockets: prev.sockets
  });
}

function markSocketOffline(socketId, userId = null) {
  if (userId) {
    const uid = String(userId);
    const entry = onlineUsersMap.get(uid);
    if (entry && entry.sockets) {
      entry.sockets.delete(socketId);
      if (entry.sockets.size === 0) {
        onlineUsersMap.delete(uid);
      }
    }
  }
  for (const [uid, entry] of onlineUsersMap.entries()) {
    if (entry.sockets && entry.sockets.has(socketId)) {
      entry.sockets.delete(socketId);
      if (entry.sockets.size === 0) {
        onlineUsersMap.delete(uid);
      }
    }
  }
}

function getAdminStatsPayload() {
  const now = Date.now();
  const allUsers = Object.values(store.users || {});
  const onlineList = [];
  for (const [, entry] of onlineUsersMap.entries()) {
    if (entry.sockets && entry.sockets.size > 0 && now - (entry.lastSeenMs || 0) < 120000) {
      onlineList.push({
        id: entry.id,
        name: entry.name,
        username: entry.username || ''
      });
    }
  }
  const totalMain = allUsers.reduce((sum, u) => sum + (Number(u && u.main) || 0), 0);
  const totalBonus = allUsers.reduce((sum, u) => sum + (Number(u && u.bonus) || 0), 0);
  return {
    ok: true,
    registeredUsers: allUsers.length,
    onlineUsers: onlineList,
    totalMain: Number(totalMain.toFixed(2)),
    totalBonus: Number(totalBonus.toFixed(2)),
    totalMoney: Number((totalMain + totalBonus).toFixed(2))
  };
}

function emitAdminStatsToAdmins() {
  const payload = getAdminStatsPayload();
  for (const [, sock] of io.sockets.sockets) {
    if (String(sock.data.userId || '') === String(ADMIN_ID)) {
      sock.emit('admin:stats', payload);
    }
  }
}

const adminSessions = new Map();

function addHistory(user, entry) {
  if (!Array.isArray(user.history)) user.history = [];
  user.history.unshift({
    ...entry,
    time: new Date().toISOString()
  });
  if (user.history.length > 200) {
    user.history = user.history.slice(0, 200);
  }
}

function normalizeUserRecord(u, key, info = {}) {
  if (!u || typeof u !== 'object') return null;
  const k = String(key);
  u.id = k;
  if (info.firstName && info.firstName !== 'Guest') u.firstName = info.firstName;
  if (!u.firstName) u.firstName = 'Player';
  if (info.username) u.username = info.username;
  if (typeof u.username !== 'string') u.username = '';
  if (!u.status) u.status = 'active';
  if (!Array.isArray(u.history)) u.history = [];
  if (u.main == null || !Number.isFinite(Number(u.main))) u.main = 0;
  if (u.bonus == null || !Number.isFinite(Number(u.bonus))) u.bonus = 0;
  if (u.dep == null || !Number.isFinite(Number(u.dep))) u.dep = 0;
  if (u.withd == null || !Number.isFinite(Number(u.withd))) u.withd = 0;
  if (u.winsCount == null || !Number.isFinite(Number(u.winsCount))) u.winsCount = 0;
  if (u.totalWon == null || !Number.isFinite(Number(u.totalWon))) u.totalWon = 0;

  const hadWelcomeInHistory = u.history.some((h) => h && h.type === 'welcome_bonus');
  const alreadyClaimed = Boolean(u.bonusClaimed || u.welcomeBonusGiven || store.claimedBonusUsers[k] || hadWelcomeInHistory);
  u.bonusClaimed = alreadyClaimed;
  u.welcomeBonusGiven = alreadyClaimed;

  if (!u.createdAt) u.createdAt = new Date().toISOString();
  return u;
}

function getOrCreateUser(userId, info = {}) {
  const key = String(userId).trim();
  const defaultBonus = Number(store.settings.welcomeBonus) || 0;
  let changed = false;

  if (!store.users[key]) {
    const alreadyClaimedBefore = Boolean(store.claimedBonusUsers[key]);
    const grantBonus = !alreadyClaimedBefore && defaultBonus > 0;
    const initialBonus = grantBonus ? Number(defaultBonus.toFixed(2)) : 0;

    store.users[key] = normalizeUserRecord({
      id: key,
      firstName: info.firstName || 'Player',
      username: info.username || '',
      main: 0,
      bonus: initialBonus,
      dep: 0,
      withd: 0,
      winsCount: 0,
      totalWon: 0,
      status: 'active',
      bonusClaimed: true,
      welcomeBonusGiven: true,
      createdAt: new Date().toISOString(),
      history: []
    }, key, info);

    store.claimedBonusUsers[key] = {
      claimedAt: new Date().toISOString(),
      amount: initialBonus
    };

    if (grantBonus) {
      addHistory(store.users[key], {
        type: 'welcome_bonus',
        amount: initialBonus,
        note: 'የጀማሪ ቦነስ (አንድ ጊዜ ብቻ)'
      });
    }
    changed = true;
  } else {
    const prevFirst = store.users[key].firstName;
    const prevUser = store.users[key].username;
    const prevClaimed = store.users[key].bonusClaimed;
    normalizeUserRecord(store.users[key], key, info);

    if (!store.claimedBonusUsers[key]) {
      store.claimedBonusUsers[key] = {
        claimedAt: store.users[key].createdAt || new Date().toISOString(),
        amount: Number(store.users[key].bonus || defaultBonus || 0)
      };
      changed = true;
    }
    if (prevFirst !== store.users[key].firstName || prevUser !== store.users[key].username || prevClaimed !== store.users[key].bonusClaimed) {
      changed = true;
    }
  }

  if (changed) {
    saveStore();
  }
  return store.users[key];
}

function getUserRequests(userId) {
  const uid = String(userId);
  return Object.values(store.requests || {})
    .filter((r) => String(r.userId) === uid)
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

function buildUserSummary(u) {
  const rec = normalizeUserRecord(u, u.id);
  const hist = Array.isArray(rec.history) ? rec.history : [];
  const winEntries = hist.filter((h) => h.type === 'win');
  const winsCount = Math.max(Number(rec.winsCount || 0), winEntries.length);
  const totalWonFromHist = winEntries.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
  const totalWon = Number(Math.max(Number(rec.totalWon || 0), totalWonFromHist).toFixed(2));

  return {
    id: rec.id,
    name: rec.firstName || 'Player',
    username: rec.username ? (rec.username.startsWith('@') ? rec.username : '@' + rec.username) : '@player',
    main: Number(Number(rec.main || 0).toFixed(2)),
    bonus: Number(Number(rec.bonus || 0).toFixed(2)),
    balance: Number(Number(rec.main || 0).toFixed(2)),
    totalDeposits: Number(Number(rec.dep || 0).toFixed(2)),
    totalWithdrawals: Number(Number(rec.withd || 0).toFixed(2)),
    winsCount,
    totalWon,
    bonusClaimed: true,
    status: rec.status || 'active',
    createdAt: rec.createdAt || '',
    history: hist,
    requests: getUserRequests(rec.id)
  };
}

function walletPayload(u) {
  const summary = buildUserSummary(u);
  const combinedTotal = Number((summary.main + summary.bonus).toFixed(2));
  return {
    userId: summary.id,
    main: summary.main,
    bonus: summary.bonus,
    balance: summary.main,
    totalBalance: combinedTotal,
    dep: summary.totalDeposits,
    withd: summary.totalWithdrawals,
    winsCount: summary.winsCount,
    totalWon: summary.totalWon,
    bonusClaimed: summary.bonusClaimed,
    settings: {
      telebirr: store.settings.telebirr,
      cbe: store.settings.cbe,
      welcomeBonus: Number(store.settings.welcomeBonus || 0),
      minDeposit: Number(store.settings.minDeposit || 20),
      minWithdraw: Number(store.settings.minWithdraw || 50)
    },
    history: summary.history,
    requests: summary.requests
  };
}

function emitWalletToUser(userId, targetSocket = null) {
  const uid = String(userId);
  const u = store.users[uid] || getOrCreateUser(uid);
  const payload = walletPayload(u);

  if (targetSocket) {
    targetSocket.emit('wallet:update', payload);
    targetSocket.emit('wallet:data', payload);
  }

  for (const [, sock] of io.sockets.sockets) {
    if (String(sock.data.userId || '') === uid) {
      sock.emit('wallet:update', payload);
      sock.emit('wallet:data', payload);
    }
  }
}

function deductStake(user, amount) {
  const amt = Number(amount || 0);
  const total = Number(((user.main || 0) + (user.bonus || 0)).toFixed(2));
  if (total < amt) return null;
  let usedMain = 0;
  let usedBonus = 0;
  if (user.main >= amt) {
    usedMain = amt;
    user.main = Number((user.main - amt).toFixed(2));
  } else {
    usedMain = Number((user.main || 0).toFixed(2));
    usedBonus = Number((amt - usedMain).toFixed(2));
    user.main = 0;
    user.bonus = Number(Math.max(0, (user.bonus || 0) - usedBonus).toFixed(2));
  }
  return { usedMain, usedBonus };
}

function refundStake(user, paidInfo) {
  if (!paidInfo) return;
  user.main = Number(((user.main || 0) + (paidInfo.usedMain || 0)).toFixed(2));
  user.bonus = Number(((user.bonus || 0) + (paidInfo.usedBonus || 0)).toFixed(2));
}

function getWallet(key) {
  return getOrCreateUser(key);
}

function getSocketKey(socket) {
  return socket.data.userId || socket.id;
}

function isSamePlayer(entry, socket, userId) {
  if (!entry) return false;
  if (userId && entry.userId && String(entry.userId) === String(userId)) return true;
  if (socket && entry.socketId === socket.id) return true;
  return false;
}

function generateRoundCode(roundNumber) {
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${roundNumber}_${suffix}`;
}

function generateBoard(boardId) {
  const ranges = [
    [1, 15],
    [16, 30],
    [31, 45],
    [46, 60],
    [61, 75]
  ];
  const grid = Array.from({ length: 5 }, () => Array(5).fill(null));

  for (let col = 0; col < 5; col++) {
    const [min, max] = ranges[col];
    const pool = [];
    for (let n = min; n <= max; n++) pool.push(n);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    for (let row = 0; row < 5; row++) {
      grid[row][col] = (row === 2 && col === 2) ? 'FREE' : pool[row];
    }
  }

  return { boardId, grid };
}

const boardTemplates = new Map();
for (let i = 1; i <= TOTAL_BOARDS; i++) {
  boardTemplates.set(i, generateBoard(i));
}

let gameState = {
  phase: 'LOBBY',
  countdown: LOBBY_SECONDS,
  stake: 10,
  roundNumber: 1,
  gameId: 1,
  gameCode: generateRoundCode(1),
  takenBoards: new Map(),
  calledNumbers: [],
  availableNumbers: [],
  winners: [],
  prizePool: 0,
  playerAuto: {},
  playerMarks: {}
};

let lobbyTimer = null;
let drawTimer = null;
let nextRoundTimer = null;
let roundToken = 0;
let isFinalizingWinner = false;
let lastCallAt = 0;
let finishedAt = 0;

function clearAllGameTimers() {
  roundToken += 1;
  if (lobbyTimer) {
    clearInterval(lobbyTimer);
    lobbyTimer = null;
  }
  if (drawTimer) {
    clearTimeout(drawTimer);
    clearInterval(drawTimer);
    drawTimer = null;
  }
  if (nextRoundTimer) {
    clearTimeout(nextRoundTimer);
    nextRoundTimer = null;
  }
  return roundToken;
}

function mapPhaseForClient(phase) {
  if (phase === 'LOBBY') return 'lobby';
  if (phase === 'PLAYING') return 'play';
  return 'win';
}

function resetPool() {
  const nums = [];
  for (let i = 1; i <= 75; i++) nums.push(i);
  for (let i = nums.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [nums[i], nums[j]] = [nums[j], nums[i]];
  }
  gameState.availableNumbers = nums;
  gameState.calledNumbers = [];
}

function getBookedMap() {
  const booked = {};
  for (const [boardId, info] of gameState.takenBoards.entries()) {
    booked[boardId] = info.username;
  }
  return booked;
}

function getCardsMap() {
  const cards = {};
  for (const [boardId, info] of gameState.takenBoards.entries()) {
    if (info && info.board && Array.isArray(info.board.grid)) {
      cards[boardId] = info.board.grid;
    }
  }
  return cards;
}

function calculatePrizePool() {
  const totalPot = gameState.takenBoards.size * Number(gameState.stake || 10);
  return Number((totalPot * (1 - HOUSE_COMMISSION)).toFixed(2));
}

function syncPrizePool() {
  const currentPool = calculatePrizePool();
  gameState.prizePool = currentPool;
  return currentPool;
}

// Strict Bingo check: every cell in a winning line (5 row/col/diagonal cells or 4 corners)
// must be 'FREE' / 0 or a number already drawn in calledSet.
function getWinningCells(grid, calledSet) {
  if (!Array.isArray(grid) || grid.length !== 5 || !calledSet || calledSet.size === 0) {
    return null;
  }

  const isCellCalled = (r, c) => {
    const rowArr = grid[r];
    if (!Array.isArray(rowArr)) return false;
    const val = rowArr[c];
    if (val === 'FREE' || val === 0 || String(val).toUpperCase() === 'FREE') {
      return true;
    }
    const numVal = Number(val);
    return Number.isFinite(numVal) && numVal > 0 && calledSet.has(numVal);
  };

  for (let r = 0; r < 5; r++) {
    if ([0, 1, 2, 3, 4].every((c) => isCellCalled(r, c))) {
      return {
        pattern: `Horizontal (Row ${r + 1})`,
        line: [0, 1, 2, 3, 4].map((c) => [r, c])
      };
    }
  }

  for (let c = 0; c < 5; c++) {
    if ([0, 1, 2, 3, 4].every((r) => isCellCalled(r, c))) {
      return {
        pattern: `Vertical (Col ${c + 1})`,
        line: [0, 1, 2, 3, 4].map((r) => [r, c])
      };
    }
  }

  if ([0, 1, 2, 3, 4].every((i) => isCellCalled(i, i))) {
    return {
      pattern: 'Diagonal (Top-Left to Bottom-Right)',
      line: [0, 1, 2, 3, 4].map((i) => [i, i])
    };
  }

  if ([0, 1, 2, 3, 4].every((i) => isCellCalled(i, 4 - i))) {
    return {
      pattern: 'Diagonal (Top-Right to Bottom-Left)',
      line: [0, 1, 2, 3, 4].map((i) => [i, 4 - i])
    };
  }

  if (isCellCalled(0, 0) && isCellCalled(0, 4) && isCellCalled(4, 0) && isCellCalled(4, 4)) {
    return {
      pattern: '4-Corners',
      line: [[0, 0], [0, 4], [4, 0], [4, 4]]
    };
  }

  return null;
}

function emitRoomStateToSocket(socket) {
  const key = getSocketKey(socket);
  const mine = [];
  for (const [boardId, info] of gameState.takenBoards.entries()) {
    if (isSamePlayer(info, socket, key)) {
      mine.push(boardId);
    }
  }
  getWallet(key);
  const pool = syncPrizePool();

  socket.emit('room:state', {
    phase: mapPhaseForClient(gameState.phase),
    t: gameState.countdown,
    stake: gameState.stake,
    rn: gameState.roundNumber,
    booked: getBookedMap(),
    mine,
    cards: getCardsMap(),
    called: [...gameState.calledNumbers],
    lastNumber: gameState.calledNumbers.length > 0 ? gameState.calledNumbers[gameState.calledNumbers.length - 1] : null,
    gid: gameState.gameId,
    gcode: gameState.gameCode,
    pool,
    derash: pool,
    players: new Set([...gameState.takenBoards.values()].map((b) => b.userId || b.socketId)).size
  });
  emitWalletToUser(key, socket);
}

// FIX: announce the winner to everybody FIRST, schedule the next round for exactly
// winSeconds later, and only then save to disk in the background. A slow or failing
// save can no longer freeze the game or delay the winner screen.
async function finalizeWinners(foundWinners) {
  if (gameState.phase !== 'PLAYING' || isFinalizingWinner || !Array.isArray(foundWinners) || foundWinners.length === 0) {
    return;
  }

  isFinalizingWinner = true;
  const activeToken = clearAllGameTimers();
  gameState.phase = 'FINISHED';
  finishedAt = Date.now();

  const totalPrize = syncPrizePool();
  const splitAmount = Number((totalPrize / foundWinners.length).toFixed(2));
  const winSeconds = 7;
  gameState.countdown = winSeconds;

  const winnersPayload = foundWinners.map((w) => ({
    board: w.board,
    grid: w.grid,
    rows: w.grid,
    name: w.name,
    userId: w.userId,
    pattern: w.pattern,
    line: w.line,
    prize: splitAmount
  }));
  gameState.winners = winnersPayload;
  console.log(
    '[GAME] WIN',
    gameState.gameCode,
    'boards:',
    foundWinners.map((w) => w.board).join(','),
    'called:',
    gameState.calledNumbers.length
  );

  for (const w of foundWinners) {
    const wKey = String(w.userId || w.socketId);
    const user = getOrCreateUser(wKey, { firstName: w.name });
    user.main = Number(((user.main || 0) + splitAmount).toFixed(2));
    user.winsCount = Number(user.winsCount || 0) + 1;
    user.totalWon = Number(((user.totalWon || 0) + splitAmount).toFixed(2));
    addHistory(user, {
      type: 'win',
      amount: splitAmount,
      gameCode: gameState.gameCode,
      board: w.board,
      pattern: w.pattern
    });
    emitWalletToUser(wKey);
  }

  // 1) tell everyone right now
  io.emit('game:win', {
    gid: gameState.gameId,
    gcode: gameState.gameCode,
    winners: winnersPayload,
    cards: getCardsMap(),
    prize: splitAmount,
    pool: totalPrize,
    derash: totalPrize,
    called: [...gameState.calledNumbers],
    t: winSeconds
  });

  // 2) next round starts exactly winSeconds later
  nextRoundTimer = setTimeout(() => {
    if (activeToken === roundToken && gameState.phase === 'FINISHED') {
      startLobby();
    }
  }, winSeconds * 1000);

  isFinalizingWinner = false;

  // 3) save in the background (a failure here never stops the game)
  try {
    await saveStore();
  } catch (err) {
    console.error('finalizeWinners save error:', err);
  }
}

function evaluateWinners() {
  if (gameState.phase !== 'PLAYING' || isFinalizingWinner) return;
  if (!Array.isArray(gameState.calledNumbers) || gameState.calledNumbers.length < 4) return;
  const calledSet = new Set(gameState.calledNumbers.map(Number));
  const foundWinners = [];

  for (const [boardId, player] of gameState.takenBoards.entries()) {
    const uid = String(player.userId || player.socketId);
    const isAuto = gameState.playerAuto[uid] !== false;
    if (!isAuto) continue;

    const winInfo = getWinningCells(player.board.grid, calledSet);
    if (winInfo) {
      foundWinners.push({
        socketId: player.socketId,
        userId: player.userId,
        name: player.username,
        board: boardId,
        grid: player.board.grid,
        pattern: winInfo.pattern,
        line: winInfo.line
      });
    }
  }

  if (foundWinners.length > 0) {
    finalizeWinners(foundWinners).catch((err) => {
      console.error('finalizeWinners error:', err);
      isFinalizingWinner = false;
    });
  }
}

function scheduleNextCall(activeToken) {
  if (activeToken !== roundToken || gameState.phase !== 'PLAYING' || isFinalizingWinner) return;
  if (drawTimer) {
    clearTimeout(drawTimer);
    drawTimer = null;
  }
  drawTimer = setTimeout(() => {
    drawTimer = null;
    if (activeToken !== roundToken || gameState.phase !== 'PLAYING' || isFinalizingWinner) return;
    drawNextBall(activeToken);
  }, CALL_INTERVAL_MS);
}

function drawNextBall(activeToken = roundToken) {
  if (activeToken !== roundToken || gameState.phase !== 'PLAYING' || isFinalizingWinner) {
    return;
  }

  try {
    const pool = syncPrizePool();

    if (gameState.availableNumbers.length === 0) {
      const nextTok = clearAllGameTimers();
      gameState.phase = 'FINISHED';
      finishedAt = Date.now();
      io.emit('game:win', {
        gid: gameState.gameId,
        gcode: gameState.gameCode,
        winners: [],
        prize: 0,
        pool,
        derash: pool,
        called: [...gameState.calledNumbers],
        t: 5,
        message: 'All 75 numbers called with no winner.'
      });
      nextRoundTimer = setTimeout(() => {
        if (nextTok === roundToken && gameState.phase === 'FINISHED') startLobby();
      }, 5000);
      return;
    }

    const nextNumber = Number(gameState.availableNumbers.shift());
    gameState.calledNumbers.push(nextNumber);
    lastCallAt = Date.now();

    for (const [uid, boardMap] of Object.entries(gameState.playerMarks)) {
      if (gameState.playerAuto[uid] !== false && boardMap && typeof boardMap === 'object') {
        for (const mSet of Object.values(boardMap)) {
          if (mSet && typeof mSet.add === 'function') {
            mSet.add(nextNumber);
          }
        }
      }
    }

    io.emit('game:call', {
      n: nextNumber,
      called: [...gameState.calledNumbers],
      gid: gameState.gameId,
      gcode: gameState.gameCode,
      pool,
      derash: pool
    });

    evaluateWinners();

    if (activeToken === roundToken && gameState.phase === 'PLAYING' && !isFinalizingWinner) {
      scheduleNextCall(activeToken);
    }
  } catch (err) {
    console.error('drawNextBall error:', err);
    if (activeToken === roundToken && gameState.phase === 'PLAYING' && !isFinalizingWinner) {
      scheduleNextCall(activeToken);
    }
  }
}

function startDrawing() {
  try {
    const activeToken = clearAllGameTimers();
    isFinalizingWinner = false;

    gameState.phase = 'PLAYING';
    lastCallAt = Date.now();
    gameState.countdown = 0;
    gameState.winners = [];
    const pool = syncPrizePool();
    gameState.playerMarks = {};
    resetPool();

    for (const [boardId, info] of gameState.takenBoards.entries()) {
      const uid = String(info.userId || info.socketId);
      if (gameState.playerAuto[uid] === undefined) {
        gameState.playerAuto[uid] = true;
      }
      if (!gameState.playerMarks[uid]) gameState.playerMarks[uid] = {};
      gameState.playerMarks[uid][boardId] = new Set([0]);
    }

    const startPayload = {
      phase: 'play',
      gid: gameState.gameId,
      gcode: gameState.gameCode,
      pool,
      derash: pool,
      cards: getCardsMap(),
      booked: getBookedMap(),
      called: [],
      players: new Set([...gameState.takenBoards.values()].map((b) => b.userId || b.socketId)).size
    };

    io.emit('game:start', startPayload);
    io.emit('room:state', startPayload);

    drawNextBall(activeToken);
  } catch (err) {
    console.error('startDrawing error:', err);
    startLobby();
  }
}

function startLobby() {
  console.log('[GAME] startLobby from:', (new Error().stack.split('\n')[2] || '').trim());
  const activeToken = clearAllGameTimers();
  isFinalizingWinner = false;

  gameState.phase = 'LOBBY';
  gameState.countdown = LOBBY_SECONDS;
  gameState.gameId += 1;
  gameState.roundNumber = gameState.gameId;
  gameState.gameCode = generateRoundCode(gameState.gameId);
  gameState.takenBoards.clear();
  gameState.calledNumbers = [];
  gameState.availableNumbers = [];
  gameState.winners = [];
  gameState.prizePool = 0;
  gameState.playerMarks = {};

  for (const [, sock] of io.sockets.sockets) {
    emitRoomStateToSocket(sock);
  }

  lobbyTimer = setInterval(() => {
    if (activeToken !== roundToken || gameState.phase !== 'LOBBY') {
      clearAllGameTimers();
      return;
    }

    gameState.countdown -= 1;
    if (gameState.countdown <= 0) {
      if (gameState.takenBoards.size === 0) {
        // nobody picked a board: do not start an empty game, restart the countdown instead
        gameState.countdown = LOBBY_SECONDS;
      } else {
        gameState.countdown = 0;
        console.log('[GAME] startDrawing', gameState.gameCode, 'boards:', gameState.takenBoards.size);
        startDrawing();
        return;
      }
    }

    const pool = syncPrizePool();
    io.emit('room:state', {
      phase: 'lobby',
      t: gameState.countdown,
      stake: gameState.stake,
      rn: gameState.roundNumber,
      booked: getBookedMap(),
      called: [],
      gid: gameState.gameId,
      gcode: gameState.gameCode,
      pool,
      derash: pool,
      players: new Set([...gameState.takenBoards.values()].map((b) => b.userId || b.socketId)).size
    });
  }, 1000);
}

function tgApi(method, body = {}, timeoutMs = 12000) {
  return new Promise((resolve) => {
    if (!BOT_TOKEN) return resolve(null);
    const payload = JSON.stringify(body);
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${BOT_TOKEN}/${method}`,
        method: 'POST',
        port: 443,
        family: 4,
        lookup: (hostname, opts, cb) => dns.lookup(hostname, { family: 4 }, cb),
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', (err) => {
      console.error(`tgApi [${method}] error:`, err.message);
      resolve(null);
    });
    req.write(payload);
    req.end();
  });
}

function downloadTelegramFile(filePath, destFullPath) {
  return new Promise((resolve, reject) => {
    if (!BOT_TOKEN || !filePath) return reject(new Error('Missing BOT_TOKEN or filePath'));
    const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
    https.get(
      url,
      {
        family: 4,
        lookup: (hostname, opts, cb) => dns.lookup(hostname, { family: 4 }, cb)
      },
      (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Download failed with status ${res.statusCode}`));
        }
        const out = fs.createWriteStream(destFullPath);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(true)));
        out.on('error', reject);
      }
    ).on('error', reject);
  });
}

async function isChannelMember(userId) {
  if (!BOT_TOKEN || !CHANNEL_USERNAME || !userId) return true;
  try {
    const data = await tgApi('getChatMember', {
      chat_id: CHANNEL_USERNAME,
      user_id: userId
    });
    const status = data?.result?.status;
    return ['member', 'administrator', 'creator'].includes(status);
  } catch (err) {
    console.error('getChatMember error:', err);
    return false;
  }
}

function isAdmin(userId) {
  return Number(userId) === ADMIN_ID;
}

function getSupportContactInfo() {
  const clean = SUPPORT_USERNAME.trim();
  if (clean.startsWith('@')) {
    return {
      label: clean,
      url: `https://t.me/${clean.slice(1)}`
    };
  }
  const numericId = /^\d+$/.test(clean) ? clean : SUPPORT_USER_ID;
  return {
    label: `ID: ${numericId}`,
    url: `tg://user?id=${numericId}`
  };
}

function getMainMenuKeyboard(userId) {
  const rows = [
    [{ text: '🎮 Play Game', web_app: { url: WEBAPP_URL } }],
    [{ text: '💰 Deposit' }, { text: '💸 Withdraw' }],
    [{ text: '💳 Balance' }, { text: '📜 History' }],
    [{ text: '📞 Support' }, { text: '📊 Instructions' }],
    [{ text: '🎁 Invite Friends' }]
  ];
  if (isAdmin(userId)) {
    rows.push([{ text: '🛡️ Admin Panel' }]);
  }
  return {
    keyboard: rows,
    resize_keyboard: true,
    is_persistent: true
  };
}

function getAdminKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📱 ቴሌብር ቀይር', callback_data: 'adm_set_telebirr' },
        { text: '🏦 ሲቢኢ ቀይር', callback_data: 'adm_set_cbe' }
      ],
      [
        { text: '🎁 የጀማሪ ቦነስ ቀይር', callback_data: 'adm_set_bonus' },
        { text: '🎁 ቦነስ ጨምር (User)', callback_data: 'adm_add_bonus' }
      ],
      [
        { text: '➕ Main ሂሳብ ጨምር/ቀንስ', callback_data: 'adm_add_balance' },
        { text: '📊 ቅንብሮችን ተመልከት', callback_data: 'adm_view_settings' }
      ]
    ]
  };
}

async function sendAdminPanel(chatId) {
  const stats = getAdminStatsPayload();
  const msg =
    `🛡️ *Zina Bingo Admin Panel*\n\n` +
    `• *የተመዘገቡ ሰዎች:* *${stats.registeredUsers}*\n` +
    `• *Online ያሉ:* *${stats.onlineUsers.length}*\n` +
    `• *ጠቅላላ ብር:* *${stats.totalMoney.toFixed(2)} ብር*\n` +
    `• *Telebirr:* \`${store.settings.telebirr}\`\n` +
    `• *CBE:* \`${store.settings.cbe}\`\n` +
    `• *Welcome Bonus (አንድ ጊዜ):* *${store.settings.welcomeBonus} ብር*\n` +
    `• *Min Deposit:* *${store.settings.minDeposit} ብር*\n` +
    `• *Min Withdraw:* *${store.settings.minWithdraw} ብር*\n` +
    `• *Web Studio:* ${WEBAPP_URL}/studio?pin=${ADMIN_PIN}`;

  await tgApi('sendMessage', {
    chat_id: chatId,
    text: msg,
    parse_mode: 'Markdown',
    reply_markup: getAdminKeyboard()
  });
}

async function sendPersistentKeyboardOnly(chatId, userId, text = '🎮 Zina Bingo Menu') {
  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'Markdown',
    reply_markup: getMainMenuKeyboard(userId)
  });
}

async function sendJoinPrompt(chatId, userId, textPrefix = '') {
  const text =
    `${textPrefix ? textPrefix + '\n\n' : ''}` +
    `📢 *Zina Bingo*\n\n` +
    `አዳዲስ መልዕክቶች፣ ማስታወቂያዎች እና ዜናዎች ለማግኘት ቴሌግራም ቻናላችንን (*${CHANNEL_USERNAME}*) ይቀላቀሉ።\n` +
    `ከተቀላቀሉ በኋላ *"✅ ተቀላቅያለሁ"* የሚለውን ቁልፍ ይንኩ።`;

  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '📢 ቻናል ይክፈቱ', url: CHANNEL_URL }],
        [{ text: '✅ ተቀላቅያለሁ', callback_data: 'verify_channel' }]
      ]
    }
  });

  await sendPersistentKeyboardOnly(chatId, userId, '👇 ከታች ያሉት ቁልፎች ሁሌም ይገኛሉ፦');
}

async function sendMainMenu(chatId, userId, firstName = 'Player') {
  getOrCreateUser(userId, { firstName });

  await tgApi('sendMessage', {
    chat_id: chatId,
    text: `Wellcome 👋 *${firstName}*`,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🎮 Play Game', web_app: { url: WEBAPP_URL } }]
      ]
    }
  });

  await tgApi('sendMessage', {
    chat_id: chatId,
    text:
      `📢 *Zina Bingo*\n\n` +
      `አዳዲስ መልዕክቶች፣ ማስታወቂያዎች እና ዜናዎች ለማግኘት ቴሌግራም ቻናላችንን ይቀላቀሉ።\n` +
      `👉 ቻናሉን አሁን ይክፈቱ (${CHANNEL_USERNAME})`,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '📢 ቻናል ይክፈቱ', url: CHANNEL_URL }]
      ]
    }
  });

  await sendPersistentKeyboardOnly(chatId, userId, 'ከታች ካሉት ቁልፎች አንዱን ይምረጡ፦');
}

function formatHistoryText(user) {
  const summary = buildUserSummary(user);
  if (!Array.isArray(summary.history) || summary.history.length === 0) {
    return '📜 *የእርስዎ ታሪክ (History)*\n\nእስካሁን ምንም የተመዘገበ ታሪክ የለም።';
  }
  const lines = summary.history.slice(0, 15).map((h) => {
    const d = h.time ? h.time.slice(0, 16).replace('T', ' ') : '';
    if (h.type === 'welcome_bonus') return `• 🎁 የጀማሪ ቦነስ: +${h.amount} ብር (${d})`;
    if (h.type === 'deposit_request') return `• ⏳ Deposit Req: +${h.amount} ብር (${d})`;
    if (h.type === 'deposit_approved') return `• 💰 Deposit (Approved): +${h.amount} ብር (${d})`;
    if (h.type === 'deposit_rejected') return `• ❌ Deposit (Rejected): ${h.amount} ብር (${d})`;
    if (h.type === 'withdraw_approved') return `• 💸 Withdraw (Approved): -${h.amount} ብር (${d})`;
    if (h.type === 'withdraw_request') return `• 💸 Withdraw Req: -${h.amount} ብር (${d})`;
    if (h.type === 'withdraw_rejected') return `• ❌ Withdraw (Rejected): +${h.amount} ብር (${d})`;
    if (h.type === 'win') return `• 🏆 ድል (${h.pattern}): +${h.amount} ብር (${d})`;
    if (h.type === 'admin_add') return `• 🛡️ Admin Main Adjust: ${h.amount >= 0 ? '+' : ''}${h.amount} ብር (${d})`;
    if (h.type === 'admin_bonus') return `• 🎁 Admin Bonus Added: +${h.amount} ብር (${d})`;
    return `• ℹ️ ${h.note || h.type}: ${h.amount ?? ''} (${d})`;
  });
  return (
    `📜 *የእርስዎ ሙሉ ማጠቃለያ እና ታሪክ*\n` +
    `• ጠቅላላ Deposit: *${summary.totalDeposits.toFixed(2)} ብር*\n` +
    `• ጠቅላላ Withdraw: *${summary.totalWithdrawals.toFixed(2)} ብር*\n` +
    `• ያሸነፉት ድል: *${summary.winsCount} ጊዜ (${summary.totalWon.toFixed(2)} ብር)*\n` +
    `• ቦነስ ሁኔታ: *ተወስዷል ✅ (አንድ ጊዜ ብቻ)*\n\n` +
    lines.join('\n')
  );
}

async function approveRequestById(reqId) {
  const reqObj = store.requests[reqId];
  if (!reqObj) return { ok: false, error: 'ጥያቄው አልተገኘም።' };
  if (reqObj.status !== 'pending') {
    return { ok: false, error: `ይህ ጥያቄ ቀድሞውኑ ${reqObj.status.toUpperCase()} ተደርጓል።` };
  }

  const uid = String(reqObj.userId);
  const targetUser = getOrCreateUser(uid, { firstName: reqObj.userName });

  if (reqObj.type === 'deposit') {
    const addAmt = Number(reqObj.amount || 0);
    targetUser.main = Number(((Number(targetUser.main) || 0) + addAmt).toFixed(2));
    targetUser.dep = Number(((Number(targetUser.dep) || 0) + addAmt).toFixed(2));
    store.users[uid] = targetUser;
    reqObj.status = 'approved';
    addHistory(targetUser, {
      type: 'deposit_approved',
      amount: addAmt,
      txNumber: reqObj.txNumber || '',
      reqId
    });
    await saveStore();
    emitWalletToUser(uid);

    tgApi('sendMessage', {
      chat_id: uid,
      text:
        `✅ *ገንዘብዎ ገብቷል!* *${addAmt.toFixed(2)} ብር* በMain Balance ላይ ተጨምሯል።\n` +
        (reqObj.txNumber ? `🧾 Tx No: \`${reqObj.txNumber}\`\n` : '') +
        `💳 አዲስ Main Balance: *${targetUser.main.toFixed(2)} ብር*`,
      parse_mode: 'Markdown'
    });

    return { ok: true, request: reqObj, user: targetUser };
  }

  if (reqObj.type === 'withdraw') {
    const wAmt = Number(reqObj.amount || 0);
    const deductAlreadyHeld = Boolean(reqObj.amountHeld);
    if (!deductAlreadyHeld && targetUser.main < wAmt) {
      return { ok: false, error: 'በቂ Main Balance የለውም!' };
    }
    if (!deductAlreadyHeld) {
      targetUser.main = Number((targetUser.main - wAmt).toFixed(2));
    }
    targetUser.withd = Number(((Number(targetUser.withd) || 0) + wAmt).toFixed(2));
    store.users[uid] = targetUser;
    reqObj.status = 'approved';
    addHistory(targetUser, {
      type: 'withdraw_approved',
      amount: wAmt,
      reqId,
      accountInfo: reqObj.accountInfo
    });
    await saveStore();
    emitWalletToUser(uid);

    tgApi('sendMessage', {
      chat_id: uid,
      text:
        `✅ የ *${wAmt.toFixed(2)} ብር* Withdraw ጥያቄዎ ተፈጽሟል።\n` +
        `💳 ቀሪ Main Balance: *${targetUser.main.toFixed(2)} ብር*`,
      parse_mode: 'Markdown'
    });

    return { ok: true, request: reqObj, user: targetUser };
  }

  return { ok: false, error: 'ያልታወቀ የጥያቄ ዓይነት።' };
}

async function rejectRequestById(reqId) {
  const reqObj = store.requests[reqId];
  if (!reqObj) return { ok: false, error: 'ጥያቄው አልተገኘም።' };
  if (reqObj.status !== 'pending') {
    return { ok: false, error: `ይህ ጥያቄ ቀድሞውኑ ${reqObj.status.toUpperCase()} ተደርጓል።` };
  }

  const uid = String(reqObj.userId);
  const targetUser = getOrCreateUser(uid, { firstName: reqObj.userName });
  if (reqObj.type === 'withdraw' && reqObj.amountHeld) {
    targetUser.main = Number(((Number(targetUser.main) || 0) + Number(reqObj.amount || 0)).toFixed(2));
    targetUser.withd = Number(Math.max(0, (Number(targetUser.withd) || 0) - Number(reqObj.amount || 0)).toFixed(2));
  }
  store.users[uid] = targetUser;
  reqObj.status = 'rejected';
  addHistory(targetUser, {
    type: `${reqObj.type}_rejected`,
    amount: reqObj.amount,
    note: `${reqObj.type} rejected`
  });
  await saveStore();
  emitWalletToUser(uid);

  const supportInfo = getSupportContactInfo();
  tgApi('sendMessage', {
    chat_id: uid,
    text: `❌ የእርስዎ የ *${reqObj.type.toUpperCase()}* (\`${reqId}\`፣ *${reqObj.amount} ብር*) ጥያቄ ተቀባይነት አላገኘም። ዝርዝር ካስፈለገዎት ${supportInfo.label} ያነጋግሩ።`,
    parse_mode: 'Markdown'
  });

  return { ok: true, request: reqObj, user: targetUser };
}

const MENU_BUTTONS = new Set([
  '💰 Deposit',
  '💸 Withdraw',
  '💳 Balance',
  '📜 History',
  '📞 Support',
  '📊 Instructions',
  '🎁 Invite Friends',
  '🛡️ Admin Panel'
]);

async function handleBotMessage(msg) {
  const chatId = msg.chat?.id;
  const user = msg.from;
  const text = (msg.text || msg.caption || '').trim();
  const photos = Array.isArray(msg.photo) ? msg.photo : [];
  if (!chatId || !user || (!text && photos.length === 0)) return;

  const u = getOrCreateUser(user.id, {
    firstName: user.first_name || 'Player',
    username: user.username || ''
  });

  const member = await isChannelMember(user.id);
  if (!member) {
    await sendJoinPrompt(chatId, user.id);
    return;
  }

  if (text === '/start' || text.startsWith('/start ')) {
    adminSessions.delete(user.id);
    await sendMainMenu(chatId, user.id, user.first_name || 'Player');
    return;
  }

  if (MENU_BUTTONS.has(text)) {
    adminSessions.delete(user.id);
  }

  const session = adminSessions.get(user.id);
  if (session && !text.startsWith('/') && !MENU_BUTTONS.has(text)) {
    if (session.mode === 'await_deposit_amount') {
      const amt = Number(text);
      if (!Number.isFinite(amt) || amt < Number(store.settings.minDeposit)) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ እባክዎ ትክክለኛ የገንዘብ መጠን (ቢያንስ *${store.settings.minDeposit} ብር*) በቁጥር ያስገቡ።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        return;
      }

      adminSessions.set(user.id, {
        mode: 'await_deposit_tx',
        tempAmount: Number(amt.toFixed(2))
      });

      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `✅ መጠን: *${amt.toFixed(2)} ብር* ተመዝግቧል።\n\n` +
          `አሁን የክፍያውን **Transaction No** (የግብይት መለያ ቁጥር) ይጻፉ፦`,
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (session.mode === 'await_deposit_tx') {
      const txNumber = text.trim();
      if (txNumber.length < 4) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '❌ እባክዎ ትክክለኛ **Transaction No** ይጻፉ።',
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        return;
      }

      adminSessions.set(user.id, {
        mode: 'await_deposit_photo',
        tempAmount: session.tempAmount,
        txNumber
      });

      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `✅ Transaction No: \`${txNumber}\` ተመዝግቧል።\n\n` +
          `አሁን የክፍያውን **Screenshot (ፎቶ)** ወደዚህ ይላኩ፦`,
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (session.mode === 'await_deposit_photo') {
      if (photos.length === 0) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '❌ እባክዎ የክፍያውን **Screenshot (ፎቶ)** ብቻ ይላኩ።',
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        return;
      }

      const bestPhoto = photos[photos.length - 1];
      const fileInfo = await tgApi('getFile', { file_id: bestPhoto.file_id });
      const tgFilePath = fileInfo?.result?.file_path;

      const reqId = `DEP_${Date.now()}_${user.id}`;
      let photoUrl = '';

      if (tgFilePath) {
        const ext = path.extname(tgFilePath) || '.jpg';
        const fileName = `${reqId}${ext}`;
        const fullPath = path.join(UPLOADS_DIR, fileName);
        try {
          await downloadTelegramFile(tgFilePath, fullPath);
          photoUrl = `/uploads/${fileName}`;
        } catch (err) {
          console.error('Photo save error:', err.message);
        }
      }

      const freshUser = getOrCreateUser(user.id, {
        firstName: user.first_name || 'Player',
        username: user.username || ''
      });

      store.requests[reqId] = {
        id: reqId,
        type: 'deposit',
        userId: String(user.id),
        userName: user.first_name || 'Player',
        amount: Number(session.tempAmount),
        txNumber: session.txNumber,
        photoUrl,
        status: 'pending',
        createdAt: new Date().toISOString()
      };
      addHistory(freshUser, {
        type: 'deposit_request',
        amount: Number(session.tempAmount),
        txNumber: session.txNumber,
        reqId
      });
      await saveStore();
      emitWalletToUser(user.id);
      adminSessions.delete(user.id);

      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `✅ *የDeposit ጥያቄዎ ከScreenshot እና Transaction No ጋር ተልኳል!*\n\n` +
          `• መለያ: \`${reqId}\`\n` +
          `• መጠን: *${Number(session.tempAmount).toFixed(2)} ብር*\n` +
          `• Transaction No: \`${session.txNumber}\`\n` +
          `• ሁኔታ: *Pending (በመጠባበቅ ላይ)*`,
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });

      await tgApi('sendMessage', {
        chat_id: ADMIN_ID,
        text:
          `💰 *አዲስ የDeposit ጥያቄ!*\n\n` +
          `• Request ID: \`${reqId}\`\n` +
          `• ተጫዋች: *${user.first_name || 'Player'}* (\`${user.id}\`)\n` +
          `• መጠን: *${Number(session.tempAmount).toFixed(2)} ብር*\n` +
          `• Transaction No: \`${session.txNumber}\`\n` +
          `• Studio: ${WEBAPP_URL}/studio?pin=${ADMIN_PIN}`,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Approve Deposit', callback_data: `req_app_${reqId}` },
              { text: '❌ Reject', callback_data: `req_rej_${reqId}` }
            ]
          ]
        }
      });
      return;
    }

    if (session.mode === 'await_withdraw_request') {
      const parts = text.split(/\s+/);
      const amt = Number(parts[0]);
      const accountInfo = parts.slice(1).join(' ').trim();
      const freshUser = getOrCreateUser(user.id, {
        firstName: user.first_name || 'Player',
        username: user.username || ''
      });

      if (!Number.isFinite(amt) || amt < Number(store.settings.minWithdraw)) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ ዝቅተኛው የማውጫ መጠን *${store.settings.minWithdraw} ብር* ነው። እባክዎ መጠን እና አካውንት ያስገቡ (ለምሳሌ፡ \`100 0911223344\`)።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        return;
      }
      if (!accountInfo) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ እባክዎ የገንዘብ መቀበያ ስልክ ቁጥር ወይም አካውንት አብረው ያስገቡ (ለምሳሌ፡ \`100 0911223344\`)።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        return;
      }
      if (freshUser.main < amt) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ በቂ *Main Balance* የለዎትም! ያለዎት Main Balance: *${freshUser.main.toFixed(2)} ብር* ነው (Bonus Balance በቀጥታ ወጪ አይሆንም)።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        return;
      }

      freshUser.main = Number((freshUser.main - amt).toFixed(2));
      const reqId = `WDR_${Date.now()}_${user.id}`;
      store.requests[reqId] = {
        id: reqId,
        type: 'withdraw',
        userId: String(user.id),
        userName: user.first_name || 'Player',
        amount: Number(amt.toFixed(2)),
        accountInfo,
        amountHeld: true,
        status: 'pending',
        createdAt: new Date().toISOString()
      };
      addHistory(freshUser, {
        type: 'withdraw_request',
        amount: Number(amt.toFixed(2)),
        reqId,
        accountInfo
      });
      await saveStore();
      emitWalletToUser(user.id);
      adminSessions.delete(user.id);

      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `✅ *የWithdraw ጥያቄዎ ተልኳል!*\n\n` +
          `• Request ID: \`${reqId}\`\n` +
          `• መጠን: *${amt.toFixed(2)} ብር*\n` +
          `• አካውንት: \`${accountInfo}\`\n` +
          `• ቀሪ Main Balance: *${freshUser.main.toFixed(2)} ብር*\n` +
          `• ሁኔታ: *Pending (በመጠባበቅ ላይ)*`,
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });

      await tgApi('sendMessage', {
        chat_id: ADMIN_ID,
        text:
          `💸 *አዲስ የWithdraw ጥያቄ!*\n\n` +
          `• Request ID: \`${reqId}\`\n` +
          `• ተጫዋች: *${user.first_name || 'Player'}* (\`${user.id}\`)\n` +
          `• ቀሪ Main Balance: *${freshUser.main.toFixed(2)} ብር*\n` +
          `• የሚወጣ መጠን: *${amt.toFixed(2)} ብር*\n` +
          `• መቀበያ አካውንት: \`${accountInfo}\`\n` +
          `• Studio: ${WEBAPP_URL}/studio?pin=${ADMIN_PIN}`,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Approve Withdraw', callback_data: `req_app_${reqId}` },
              { text: '❌ Reject', callback_data: `req_rej_${reqId}` }
            ]
          ]
        }
      });
      return;
    }

    if (isAdmin(user.id)) {
      if (session.mode === 'set_telebirr') {
        store.settings.telebirr = text;
        await saveStore();
        adminSessions.delete(user.id);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ ቴሌብር አካውንት ተቀይሯል፦ \`${text}\``,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        await sendAdminPanel(chatId);
        return;
      }

      if (session.mode === 'set_cbe') {
        store.settings.cbe = text;
        await saveStore();
        adminSessions.delete(user.id);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ ሲቢኢ አካውንት ተቀይሯል፦ \`${text}\``,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        await sendAdminPanel(chatId);
        return;
      }

      if (session.mode === 'set_bonus') {
        const bonusVal = Number(text);
        if (!Number.isFinite(bonusVal) || bonusVal < 0) {
          await tgApi('sendMessage', {
            chat_id: chatId,
            text: '❌ እባክዎ ትክክለኛ ቁጥር ያስገቡ (ለምሳሌ፡ `10`)።',
            parse_mode: 'Markdown',
            reply_markup: getMainMenuKeyboard(user.id)
          });
          return;
        }
        store.settings.welcomeBonus = bonusVal;
        await saveStore();
        adminSessions.delete(user.id);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ የጀማሪ ቦነስ (አንድ ጊዜ ብቻ) ወደ *${bonusVal} ብር* ተቀይሯል።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });
        await sendAdminPanel(chatId);
        return;
      }

      if (session.mode === 'add_bonus') {
        const parts = text.split(/\s+/);
        const targetId = String(parts[0] || '').trim();
        const bonusDelta = Number(parts[1]);

        if (!targetId || !Number.isFinite(bonusDelta) || bonusDelta <= 0) {
          await tgApi('sendMessage', {
            chat_id: chatId,
            text: '❌ ቅርጸት፡ `<UserID> <BonusAmount>` (ለምሳሌ፡ `123456789 20`)።',
            parse_mode: 'Markdown',
            reply_markup: getMainMenuKeyboard(user.id)
          });
          return;
        }

        const targetUser = getOrCreateUser(targetId);
        targetUser.bonus = Number(((Number(targetUser.bonus) || 0) + bonusDelta).toFixed(2));
        targetUser.bonusClaimed = true;
        targetUser.welcomeBonusGiven = true;
        store.claimedBonusUsers[targetId] = store.claimedBonusUsers[targetId] || {
          claimedAt: new Date().toISOString(),
          amount: bonusDelta
        };
        addHistory(targetUser, {
          type: 'admin_bonus',
          amount: bonusDelta,
          note: 'Admin bonus added'
        });
        await saveStore();
        emitWalletToUser(targetId);
        adminSessions.delete(user.id);

        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ ለተጠቃሚ \`${targetId}\` *+${bonusDelta.toFixed(2)} ብር* ቦነስ ተጨምሯል። አዲስ Bonus: *${targetUser.bonus.toFixed(2)} ብር*።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });

        await tgApi('sendMessage', {
          chat_id: targetId,
          text: `🎁 በአስተዳዳሪ በኩል *+${bonusDelta.toFixed(2)} ብር* ቦነስ ተጨምሮልዎታል። አዲስ Bonus: *${targetUser.bonus.toFixed(2)} ብር*።`,
          parse_mode: 'Markdown'
        });
        await sendAdminPanel(chatId);
        return;
      }

      if (session.mode === 'add_balance') {
        const parts = text.split(/\s+/);
        const targetId = String(parts[0] || '').trim();
        const delta = Number(parts[1]);

        if (!targetId || !Number.isFinite(delta)) {
          await tgApi('sendMessage', {
            chat_id: chatId,
            text: '❌ ቅርጸት፡ `<UserID> <Amount>` (ለምሳሌ፡ `123456789 50` ወይም `123456789 -20`)።',
            parse_mode: 'Markdown',
            reply_markup: getMainMenuKeyboard(user.id)
          });
          return;
        }

        const targetUser = getOrCreateUser(targetId);
        const nextMain = Number(((Number(targetUser.main) || 0) + delta).toFixed(2));
        if (nextMain < 0) {
          await tgApi('sendMessage', {
            chat_id: chatId,
            text: `❌ ከዜሮ በታች ሊሆን አይችልም! የተጫዋቹ Main Balance: *${Number(targetUser.main || 0).toFixed(2)} ብር* ነው።`,
            parse_mode: 'Markdown',
            reply_markup: getMainMenuKeyboard(user.id)
          });
          return;
        }

        targetUser.main = nextMain;
        addHistory(targetUser, {
          type: 'admin_add',
          amount: delta,
          note: 'Admin balance adjustment'
        });
        await saveStore();
        emitWalletToUser(targetId);
        adminSessions.delete(user.id);

        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ የተጠቃሚ \`${targetId}\` አዲስ Main Balance: *${targetUser.main.toFixed(2)} ብር*።`,
          parse_mode: 'Markdown',
          reply_markup: getMainMenuKeyboard(user.id)
        });

        await tgApi('sendMessage', {
          chat_id: targetId,
          text: `ℹ️ በአስተዳዳሪ በኩል በሂሳብዎ ላይ *${delta >= 0 ? '+' : ''}${delta.toFixed(2)} ብር* ለውጥ ተደርጓል። አዲስ Main Balance: *${targetUser.main.toFixed(2)} ብር*።`,
          parse_mode: 'Markdown'
        });
        await sendAdminPanel(chatId);
        return;
      }
    }
  }

  if (text === '/admin' || text === '🛡️ Admin Panel') {
    if (!isAdmin(user.id)) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⛔ ይህ ክፍል ለአስተዳዳሪ (Admin) ብቻ ነው።',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }
    await sendAdminPanel(chatId);
    return;
  }

  if (text === '💳 Balance') {
    const freshU = store.users[String(user.id)] || u;
    const summary = buildUserSummary(freshU);
    const totalBal = Number((summary.main + summary.bonus).toFixed(2));
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `💳 *የZina Bingo ቀሪ ሂሳብዎ*\n\n` +
        `👤 ስም: *${summary.name}*\n` +
        `🆔 ID: \`${user.id}\`\n` +
        `💰 Main Balance: *${summary.main.toFixed(2)} ብር*\n` +
        `🎁 Bonus: *${summary.bonus.toFixed(2)} ብር* (ቦነስ ተወስዷል ✅ — አንድ ጊዜ ብቻ)\n` +
        `🏆 ድል: *${summary.winsCount} ጊዜ (${summary.totalWon.toFixed(2)} ብር)*\n` +
        `📊 አጠቃላይ (Main + Bonus): *${totalBal.toFixed(2)} ብር*`,
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
    return;
  }

  if (text === '📜 History') {
    const freshU = store.users[String(user.id)] || u;
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: formatHistoryText(freshU),
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
    return;
  }

  if (text === '💰 Deposit') {
    adminSessions.set(user.id, { mode: 'await_deposit_amount' });
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `💰 *ገንዘብ ማስገቢያ (Deposit) — Zina Bingo*\n\n` +
        `• *Telebirr:* \`${store.settings.telebirr}\`\n` +
        `• *CBE:* \`${store.settings.cbe}\`\n` +
        `• *ዝቅተኛ መጠን:* *${store.settings.minDeposit} ብር*\n\n` +
        `1️⃣ መጀመሪያ የገንዘቡን መጠን በቁጥር ይጻፉ (ለምሳሌ፡ \`50\`)፦`,
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
    return;
  }

  if (text === '💸 Withdraw') {
    const freshU = store.users[String(user.id)] || u;
    adminSessions.set(user.id, { mode: 'await_withdraw_request' });
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `💸 *ገንዘብ ማውጫ (Withdraw) — Zina Bingo*\n\n` +
        `• *Main Balance:* *${Number(freshU.main || 0).toFixed(2)} ብር*\n` +
        `• *Bonus Balance:* *${Number(freshU.bonus || 0).toFixed(2)} ብር* (በቀጥታ ወጪ አይሆንም)\n` +
        `• *ዝቅተኛ ማውጫ:* *${store.settings.minWithdraw} ብር*\n\n` +
        `የሚያወጡትን መጠን እና የመቀበያ ስልክ/አካውንት በአንድ መስመር ይጻፉ\n` +
        `ምሳሌ፦ \`100 0911223344\``,
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
    return;
  }

  if (text === '📞 Support') {
    const supportInfo = getSupportContactInfo();
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `📞 *Zina Bingo Support*\n\n` +
        `🆔 የእርስዎ ID: \`${user.id}\`\n` +
        `ችግር ሲያጋጥምዎት ከታች ባለው ቁልፍ ወደ አስተዳዳሪው የግል መልዕክት ይላኩ፦\n` +
        `• የግል መለያ: \`${supportInfo.label}\``,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '💬 ወደ የግል መልዕክት ላክ (Direct PM)', url: supportInfo.url }]
        ]
      }
    });
    await sendPersistentKeyboardOnly(chatId, user.id, '👇 የሜኑ ቁልፎች፦');
    return;
  }

  if (text === '📊 Instructions') {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `📊 *የZina Bingo አጫዋወት መመሪያ*\n\n` +
        `1️⃣ *Play Game* ን በመንካት ጨዋታውን ይክፈቱ።\n` +
        `2️⃣ ከሚገኙት ካርቴላዎች (እስከ 2 ካርቴላ) ይምረጡ።\n` +
        `3️⃣ ቁጥሮች ሲጠሩ መስመር ወይም የካርዱን 4 የጫፍ ማዕዘኖች ሲሞሉ *BINGO* ያሸንፋሉ።`,
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
    return;
  }

  if (text === '🎁 Invite Friends') {
    const inviteLink = `https://t.me/ZinaBingoBot?start=ref_${user.id}`;
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `🎁 *ጓደኞችዎን ይጋብዙ (Zina Bingo)*\n\nየመጋበዣ ሊንክዎ፦\n${inviteLink}`,
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
    return;
  }

  await sendMainMenu(chatId, user.id, user.first_name || 'Player');
}

async function handleBotCallback(cb) {
  const user = cb.from;
  const chatId = cb.message?.chat?.id;
  const data = cb.data || '';
  if (!user || !chatId) return;

  getOrCreateUser(user.id, {
    firstName: user.first_name || 'Player',
    username: user.username || ''
  });

  if (data === 'verify_channel') {
    const member = await isChannelMember(user.id);
    if (member) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '✅ ቻናሉን ተቀላቅለዋል! እንኳን ደህና መጡ።'
      });
      await sendMainMenu(chatId, user.id, user.first_name || 'Player');
    } else {
      await tgApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '❌ አሁንም ቻናሉን አልተቀላቀሉም። እባክዎ መጀመሪያ ይቀላቀሉ።',
        show_alert: true
      });
      await sendJoinPrompt(chatId, user.id);
    }
    return;
  }

  if (data.startsWith('adm_')) {
    if (!isAdmin(user.id)) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '⛔ Admin ብቻ ነው።',
        show_alert: true
      });
      return;
    }

    if (data === 'adm_set_telebirr') {
      adminSessions.set(user.id, { mode: 'set_telebirr' });
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '📱 አዲሱን የTelebirr ቁጥር እና ስም ይጻፉ (ለምሳሌ፡ `0911000000 - Zina Bingo`)፦',
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (data === 'adm_set_cbe') {
      adminSessions.set(user.id, { mode: 'set_cbe' });
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🏦 አዲሱን የCBE አካውንት ቁጥር እና ስም ይጻፉ (ለምሳሌ፡ `1000123456789 - Zina Bingo`)፦',
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (data === 'adm_set_bonus') {
      adminSessions.set(user.id, { mode: 'set_bonus' });
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🎁 ለአዲስ ጀማሪ አንድ ጊዜ ብቻ የሚሰጠውን የቦነስ መጠን በቁጥር ይጻፉ (ለምሳሌ፡ `10`)፦',
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (data === 'adm_add_bonus') {
      adminSessions.set(user.id, { mode: 'add_bonus' });
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🎁 ቦነስ የምትጨምርለትን User ID እና የቦነስ ብር መጠን ይጻፉ\nምሳሌ፦ `123456789 20`፦',
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (data === 'adm_add_balance') {
      adminSessions.set(user.id, { mode: 'add_balance' });
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '➕ የተጫዋቹን User ID እና Main ብር መጠን ይጻፉ\nምሳሌ፦ `123456789 50` (ወይም ለመቀነስ `123456789 -20`)፦',
        parse_mode: 'Markdown',
        reply_markup: getMainMenuKeyboard(user.id)
      });
      return;
    }

    if (data === 'adm_view_settings') {
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
      await sendAdminPanel(chatId);
      return;
    }
  }

  if (data.startsWith('req_app_') || data.startsWith('req_rej_')) {
    if (!isAdmin(user.id)) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '⛔ Admin ብቻ ነው።',
        show_alert: true
      });
      return;
    }

    const isApprove = data.startsWith('req_app_');
    const reqId = data.replace(/^req_(app|rej)_/, '');
    const resObj = isApprove ? await approveRequestById(reqId) : await rejectRequestById(reqId);

    if (!resObj.ok) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: `⚠️ ${resObj.error}`,
        show_alert: true
      });
      return;
    }

    await tgApi('answerCallbackQuery', {
      callback_query_id: cb.id,
      text: isApprove ? '✅ Approved!' : '❌ Rejected!'
    });
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: isApprove
        ? `✅ ጥያቄ \`${reqId}\` Approved ተደርጓል። የተጫዋቹ Main Balance: *${Number(resObj.user.main || 0).toFixed(2)} ብር*።`
        : `❌ ጥያቄ \`${reqId}\` Rejected ተደርጓል።`,
      parse_mode: 'Markdown',
      reply_markup: getMainMenuKeyboard(user.id)
    });
  }
}

async function startBotPolling() {
  if (!BOT_TOKEN) {
    console.warn('BOT_TOKEN is not set; Telegram bot polling skipped.');
    return;
  }

  await tgApi('deleteWebhook', { drop_pending_updates: false });
  await tgApi('setMyCommands', {
    commands: [
      { command: 'start', description: 'ዋና ማውጫ / Main Menu' },
      { command: 'admin', description: 'Admin Panel' }
    ]
  });
  await tgApi('setChatMenuButton', {
    menu_button: {
      type: 'web_app',
      text: '🎮 Play Game',
      web_app: { url: WEBAPP_URL }
    }
  });
  console.log('Telegram bot polling started (IPv4).');

  let offset = 0;
  while (true) {
    try {
      const data = await tgApi('getUpdates', { timeout: 20, offset }, 30000);
      if (data?.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          offset = update.update_id + 1;
          const incomingUser =
            update.message?.from ||
            update.callback_query?.from ||
            update.my_chat_member?.from ||
            update.chat_member?.from;
          const incomingChatId =
            update.message?.chat?.id ||
            update.callback_query?.message?.chat?.id ||
            update.my_chat_member?.chat?.id ||
            update.chat_member?.chat?.id;

          if (incomingUser && incomingChatId) {
            getOrCreateUser(incomingUser.id, {
              firstName: incomingUser.first_name || 'Player',
              username: incomingUser.username || ''
            });
          }

          if (update.my_chat_member && incomingChatId && incomingUser) {
            const newSt = update.my_chat_member.new_chat_member?.status;
            if (['member', 'administrator'].includes(newSt)) {
              await sendMainMenu(incomingChatId, incomingUser.id, incomingUser.first_name || 'Player');
            }
          }

          if (update.message) {
            await handleBotMessage(update.message);
          } else if (update.callback_query) {
            await handleBotCallback(update.callback_query);
          }
        }
      } else {
        await new Promise((r) => setTimeout(r, 2000));
      }
    } catch (err) {
      console.error('Telegram polling error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function requireStudioPin(req, res, next) {
  const pin = String(req.headers['x-admin-pin'] || req.query.pin || '').trim();
  if (pin === ADMIN_PIN || pin === String(ADMIN_ID)) {
    return next();
  }
  return res.status(403).json({ ok: false, error: 'Admin access required.' });
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/studio', (req, res) => {
  res.sendFile(path.join(__dirname, 'studio.html'));
});

app.get('/status', (req, res) => {
  res.json({
    status: 'ok',
    service: '75-Ball Bingo Multiplayer Backend',
    phase: gameState.phase,
    countdown: gameState.countdown,
    gameId: gameState.gameId,
    gameCode: gameState.gameCode,
    takenBoardsCount: gameState.takenBoards.size,
    totalBoards: TOTAL_BOARDS
  });
});

app.get('/api/admin/stats', (req, res) => {
  res.json(getAdminStatsPayload());
});

app.get('/api/wallet/:userId', (req, res) => {
  const uid = String(req.params.userId || '').trim();
  if (!uid) return res.status(400).json({ ok: false, error: 'Missing userId' });
  const u = store.users[uid] || getOrCreateUser(uid);
  return res.json({ ok: true, wallet: walletPayload(u) });
});

app.get('/api/studio/data', requireStudioPin, (req, res) => {
  const requestsList = Object.values(store.requests).sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  const usersList = Object.values(store.users).map((u) => buildUserSummary(u));
  res.json({
    ok: true,
    live: {
      phase: gameState.phase,
      countdown: gameState.countdown,
      gameId: gameState.gameId,
      gameCode: gameState.gameCode,
      stake: gameState.stake,
      takenBoardsCount: gameState.takenBoards.size,
      totalBoards: TOTAL_BOARDS,
      prizePool: calculatePrizePool()
    },
    settings: store.settings,
    requests: requestsList,
    users: usersList,
    usersCount: usersList.length
  });
});

app.get('/api/studio/export', requireStudioPin, (req, res) => {
  res.json({
    ok: true,
    exportedAt: new Date().toISOString(),
    data: store
  });
});

app.post('/api/studio/import', requireStudioPin, async (req, res) => {
  const incoming = req.body?.data || req.body;
  if (!incoming || typeof incoming !== 'object' || !incoming.users || typeof incoming.users !== 'object') {
    return res.status(400).json({ ok: false, error: 'Invalid import payload.' });
  }
  store.settings = { ...store.settings, ...(incoming.settings || {}) };
  store.users = incoming.users;
  store.requests = incoming.requests || {};
  store.claimedBonusUsers = { ...(store.claimedBonusUsers || {}), ...(incoming.claimedBonusUsers || {}) };
  for (const [uid, rec] of Object.entries(store.users)) {
    normalizeUserRecord(rec, uid);
    if (rec.bonusClaimed) {
      store.claimedBonusUsers[uid] = store.claimedBonusUsers[uid] || {
        claimedAt: new Date().toISOString(),
        amount: Number(rec.bonus || store.settings.welcomeBonus || 0)
      };
    }
  }
  await saveStore();
  return res.json({ ok: true, usersCount: Object.keys(store.users).length });
});

app.post('/api/studio/settings', requireStudioPin, async (req, res) => {
  const { telebirr, cbe, welcomeBonus, minDeposit, minWithdraw } = req.body || {};
  if (typeof telebirr === 'string' && telebirr.trim()) store.settings.telebirr = telebirr.trim();
  if (typeof cbe === 'string' && cbe.trim()) store.settings.cbe = cbe.trim();
  if (Number.isFinite(Number(welcomeBonus)) && Number(welcomeBonus) >= 0) {
    store.settings.welcomeBonus = Number(welcomeBonus);
  }
  if (Number.isFinite(Number(minDeposit)) && Number(minDeposit) >= 1) {
    store.settings.minDeposit = Number(minDeposit);
  }
  if (Number.isFinite(Number(minWithdraw)) && Number(minWithdraw) >= 1) {
    store.settings.minWithdraw = Number(minWithdraw);
  }
  await saveStore();
  res.json({ ok: true, settings: store.settings });
});

app.post('/api/studio/balance', requireStudioPin, async (req, res) => {
  const targetId = String(req.body?.userId || '').trim();
  const delta = Number(req.body?.delta ?? req.body?.mainDelta ?? 0);
  const bonusDelta = Number(req.body?.bonusDelta || 0);
  if (!targetId || (!Number.isFinite(delta) && !Number.isFinite(bonusDelta))) {
    return res.status(400).json({ ok: false, error: 'User ID እና Amount ያስገቡ።' });
  }
  const targetUser = getOrCreateUser(targetId);
  const nextMain = Number(((Number(targetUser.main) || 0) + (Number.isFinite(delta) ? delta : 0)).toFixed(2));
  const nextBonus = Number(((Number(targetUser.bonus) || 0) + (Number.isFinite(bonusDelta) ? bonusDelta : 0)).toFixed(2));
  if (nextMain < 0 || nextBonus < 0) {
    return res.status(400).json({ ok: false, error: 'ሂሳብ ከዜሮ በታች ሊሆን አይችልም።' });
  }
  targetUser.main = nextMain;
  targetUser.bonus = nextBonus;
  targetUser.bonusClaimed = true;
  targetUser.welcomeBonusGiven = true;
  store.claimedBonusUsers[targetId] = store.claimedBonusUsers[targetId] || {
    claimedAt: new Date().toISOString(),
    amount: Number(targetUser.bonus || 0)
  };
  if (delta !== 0) {
    addHistory(targetUser, {
      type: 'admin_add',
      amount: delta,
      note: 'Studio main adjustment'
    });
  }
  if (bonusDelta !== 0) {
    addHistory(targetUser, {
      type: 'admin_bonus',
      amount: bonusDelta,
      note: 'Studio bonus adjustment'
    });
  }
  await saveStore();
  emitWalletToUser(targetId);

  tgApi('sendMessage', {
    chat_id: targetId,
    text:
      `ℹ️ በአስተዳዳሪ በኩል በሂሳብዎ ላይ ለውጥ ተደርጓል።\n` +
      (delta !== 0 ? `• Main: *${delta >= 0 ? '+' : ''}${delta.toFixed(2)} ብር* (አዲስ: *${targetUser.main.toFixed(2)} ብር*)\n` : '') +
      (bonusDelta !== 0 ? `• Bonus: *${bonusDelta >= 0 ? '+' : ''}${bonusDelta.toFixed(2)} ብር* (አዲስ: *${targetUser.bonus.toFixed(2)} ብር*)` : ''),
    parse_mode: 'Markdown'
  });

  res.json({ ok: true, user: buildUserSummary(targetUser) });
});

app.post('/api/studio/player-status', requireStudioPin, async (req, res) => {
  const targetId = String(req.body?.userId || '').trim();
  const status = String(req.body?.status || '').trim();
  if (!targetId || !['active', 'frozen', 'banned'].includes(status)) {
    return res.status(400).json({ ok: false, error: 'Invalid user or status.' });
  }
  const targetUser = getOrCreateUser(targetId);
  targetUser.status = status;
  await saveStore();
  res.json({ ok: true, user: buildUserSummary(targetUser) });
});

app.post('/api/studio/game-control', requireStudioPin, (req, res) => {
  const action = String(req.body?.action || '').trim();
  const stake = Number(req.body?.stake);
  if (Number.isFinite(stake) && stake >= 1) {
    gameState.stake = stake;
  }
  if (action === 'start' || action === 'restart') {
    startLobby();
  } else if (action === 'play_now') {
    startDrawing();
  } else if (action === 'pause') {
    clearAllGameTimers();
    gameState.phase = 'PAUSED';
  }
  res.json({
    ok: true,
    live: {
      phase: gameState.phase,
      countdown: gameState.countdown,
      gameId: gameState.gameId,
      gameCode: gameState.gameCode,
      stake: gameState.stake,
      takenBoardsCount: gameState.takenBoards.size,
      prizePool: calculatePrizePool()
    }
  });
});

app.post('/api/studio/requests/:id/approve', requireStudioPin, async (req, res) => {
  const result = await approveRequestById(req.params.id);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});

app.post('/api/studio/requests/:id/reject', requireStudioPin, async (req, res) => {
  const result = await rejectRequestById(req.params.id);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});

app.use(express.static(__dirname));

io.on('connection', (socket) => {
  const authUid = socket.handshake && socket.handshake.auth && socket.handshake.auth.userId;
  const authName = socket.handshake && socket.handshake.auth && socket.handshake.auth.name;
  if (authUid) {
    socket.data.userId = String(authUid);
    if (authName) socket.data.username = String(authName);
    getOrCreateUser(authUid, { firstName: authName || 'Player' });
    markUserOnline(authUid, { firstName: authName || 'Player' }, socket.id);
    emitAdminStatsToAdmins();
  }

  socket.on('admin:get_stats', (payload = {}) => {
    const uid = String((payload.user && payload.user.id) || socket.data.userId || '');
    if (uid) markUserOnline(uid, { firstName: (payload.user && payload.user.name) || socket.data.username || 'Player' }, socket.id);
    if (String(uid) === String(ADMIN_ID)) {
      socket.emit('admin:stats', getAdminStatsPayload());
    }
  });

  socket.on('wallet:get', (payload = {}) => {
    const uid = String((payload.user && payload.user.id) || payload.userId || getSocketKey(socket));
    const uname = (payload.user && payload.user.name) || socket.data.username || 'Player';
    if (payload.user && payload.user.id) {
      socket.data.userId = String(payload.user.id);
      if (payload.user.name) socket.data.username = payload.user.name;
    }
    getOrCreateUser(uid, { firstName: uname });
    markUserOnline(uid, { firstName: uname }, socket.id);
    emitWalletToUser(uid, socket);
    emitAdminStatsToAdmins();
  });

  socket.on('room:join', (payload = {}) => {
    if (payload.stake && gameState.phase === 'LOBBY' && gameState.takenBoards.size === 0) {
      gameState.stake = Number(payload.stake) || gameState.stake;
    }
    if (payload.user) {
      socket.data.userId = payload.user.id ? String(payload.user.id) : socket.id;
      socket.data.username = payload.user.name || 'Player';
      getOrCreateUser(socket.data.userId, { firstName: socket.data.username });
      markUserOnline(socket.data.userId, { firstName: socket.data.username }, socket.id);
    }
    emitRoomStateToSocket(socket);
    emitAdminStatsToAdmins();
  });

  socket.on('room:leave', async () => {
    const key = getSocketKey(socket);
    const user = getOrCreateUser(key, { firstName: socket.data.username || 'Player' });
    let changed = false;
    let refunded = false;

    for (const [boardId, info] of gameState.takenBoards.entries()) {
      if (isSamePlayer(info, socket, key) && gameState.phase === 'LOBBY') {
        if (info.paidInfo) {
          refundStake(user, info.paidInfo);
          refunded = true;
        }
        gameState.takenBoards.delete(boardId);
        io.emit('board:released', { board: boardId, booked: getBookedMap() });
        changed = true;
      }
    }

    if (refunded) {
      await saveStore();
      emitWalletToUser(key, socket);
    }

    if (changed) {
      const pool = syncPrizePool();
      io.emit('room:state', {
        phase: mapPhaseForClient(gameState.phase),
        t: gameState.countdown,
        stake: gameState.stake,
        rn: gameState.roundNumber,
        booked: getBookedMap(),
        called: [...gameState.calledNumbers],
        gid: gameState.gameId,
        gcode: gameState.gameCode,
        pool,
        derash: pool,
        players: new Set([...gameState.takenBoards.values()].map((b) => b.userId || b.socketId)).size
      });
    }
  });

  socket.on('board:pick', async (payload = {}) => {
    const boardId = Number(payload.board);
    if (payload.user) {
      socket.data.userId = payload.user.id ? String(payload.user.id) : socket.data.userId || socket.id;
      socket.data.username = payload.user.name || socket.data.username || 'Player';
    }
    const username = socket.data.username || 'Player';
    const userId = getSocketKey(socket);
    const user = getOrCreateUser(userId, { firstName: username });
    markUserOnline(userId, { firstName: username }, socket.id);

    if (user.status && user.status !== 'active') {
      socket.emit('board:rejected', { board: boardId, reason: 'restricted' });
      return;
    }

    if (gameState.phase !== 'LOBBY') {
      socket.emit('board:rejected', { board: boardId, reason: 'in_progress' });
      return;
    }

    const alreadyPickedByUser = [...gameState.takenBoards.entries()].some(
      ([bId, b]) => Number(bId) === boardId && isSamePlayer(b, socket, userId)
    );
    if (alreadyPickedByUser) {
      return;
    }

    const myBoardsCount = [...gameState.takenBoards.values()].filter(
      (b) => isSamePlayer(b, socket, userId)
    ).length;

    if (myBoardsCount >= MAX_BOARDS_PER_PLAYER) {
      socket.emit('board:rejected', { board: boardId, reason: 'max_boards' });
      return;
    }

    if (!boardTemplates.has(boardId) || gameState.takenBoards.has(boardId)) {
      socket.emit('board:rejected', { board: boardId, reason: 'taken' });
      return;
    }

    const paidInfo = deductStake(user, gameState.stake);
    if (!paidInfo) {
      socket.emit('board:rejected', { board: boardId, reason: 'insufficient', need: gameState.stake });
      emitWalletToUser(userId, socket);
      return;
    }

    const boardObj = boardTemplates.get(boardId);
    gameState.takenBoards.set(boardId, {
      boardId,
      board: boardObj,
      socketId: socket.id,
      userId,
      username,
      paidInfo
    });
    syncPrizePool();
    saveStore().catch((err) => console.error('board:pick saveStore error:', err));

    io.emit('board:taken', {
      board: boardId,
      userId,
      username,
      booked: getBookedMap(),
      pool: gameState.prizePool,
      derash: gameState.prizePool
    });

    socket.emit('board:picked', {
      board: boardId,
      grid: boardObj
    });
    socket.emit('board:card', {
      board: boardId,
      rows: boardObj.grid
    });
    emitWalletToUser(userId, socket);
  });

  const releaseBoardHandler = async (payload = {}) => {
    const boardId = Number(payload.board);
    if (gameState.phase !== 'LOBBY') return;

    const uid = getSocketKey(socket);
    const entry = gameState.takenBoards.get(boardId);
    if (entry && isSamePlayer(entry, socket, uid)) {
      const ownerId = entry.userId || uid;
      const user = getOrCreateUser(ownerId, { firstName: entry.username });
      refundStake(user, entry.paidInfo);
      gameState.takenBoards.delete(boardId);
      syncPrizePool();
      saveStore().catch((err) => console.error('board:release saveStore error:', err));

      io.emit('board:released', {
        board: boardId,
        booked: getBookedMap(),
        pool: gameState.prizePool,
        derash: gameState.prizePool
      });
      emitWalletToUser(ownerId, socket);
    }
  };

  socket.on('board:release', releaseBoardHandler);
  socket.on('board:unpick', releaseBoardHandler);

  socket.on('game:auto', (payload = {}) => {
    const uid = String((payload.user && payload.user.id) || getSocketKey(socket));
    const isAuto = Boolean(payload.auto);
    gameState.playerAuto[uid] = isAuto;

    if (isAuto && gameState.phase === 'PLAYING') {
      if (!gameState.playerMarks[uid]) gameState.playerMarks[uid] = {};
      for (const [boardId, info] of gameState.takenBoards.entries()) {
        if (String(info.userId || info.socketId) === uid) {
          if (!gameState.playerMarks[uid][boardId]) {
            gameState.playerMarks[uid][boardId] = new Set([0]);
          }
          gameState.calledNumbers.forEach((n) => gameState.playerMarks[uid][boardId].add(Number(n)));
        }
      }
      evaluateWinners();
    }
  });

  socket.on('game:mark', (payload = {}) => {
    if (gameState.phase !== 'PLAYING') return;
    const uid = String((payload.user && payload.user.id) || getSocketKey(socket));
    const boardId = Number(payload.board);
    const num = Number(payload.n);
    const info = gameState.takenBoards.get(boardId);
    if (!info || !isSamePlayer(info, socket, uid)) return;
    if (!gameState.calledNumbers.map(Number).includes(num)) return;

    if (!gameState.playerMarks[uid]) gameState.playerMarks[uid] = {};
    if (!gameState.playerMarks[uid][boardId]) gameState.playerMarks[uid][boardId] = new Set([0]);
    gameState.playerMarks[uid][boardId].add(num);
  });

  socket.on('game:claim', (payload = {}) => {
    if (gameState.phase !== 'PLAYING') return;
    const uid = String((payload.user && payload.user.id) || getSocketKey(socket));
    const boardId = Number(payload.board);
    const info = gameState.takenBoards.get(boardId);
    if (!info || !isSamePlayer(info, socket, uid)) return;

    const calledSet = new Set(gameState.calledNumbers.map(Number));
    const winInfo = getWinningCells(info.board.grid, calledSet);

    if (winInfo) {
      finalizeWinners([
        {
          socketId: info.socketId,
          userId: info.userId,
          name: info.username,
          board: boardId,
          grid: info.board.grid,
          pattern: winInfo.pattern,
          line: winInfo.line
        }
      ]).catch((err) => {
        console.error('finalizeWinners claim error:', err);
      });
    }
  });

  socket.on('wallet:deposit_req', async (payload = {}) => {
    const uInfo = payload.user || {};
    const userId = String(uInfo.id || payload.userId || getSocketKey(socket));
    const userName = uInfo.name || socket.data.username || 'Player';
    const amount = Number(payload.amount);
    const txNumber = String(payload.txNumber || '').trim();
    const photoData = String(payload.photoData || '').trim();

    const user = getOrCreateUser(userId, { firstName: userName });

    if (!Number.isFinite(amount) || amount < Number(store.settings.minDeposit) || txNumber.length < 3) {
      socket.emit('wallet:req_error', {
        type: 'deposit',
        message: `ቢያንስ ${store.settings.minDeposit} ብር እና ትክክለኛ Transaction No ያስገቡ።`
      });
      emitWalletToUser(userId, socket);
      return;
    }

    const reqId = `DEP_${Date.now()}_${userId}`;
    let photoUrl = '';

    const match = photoData.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
    if (match) {
      const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
      const buf = Buffer.from(match[2], 'base64');
      if (buf.length > 0 && buf.length <= 5 * 1024 * 1024) {
        const fileName = `${reqId}.${ext}`;
        const fullPath = path.join(UPLOADS_DIR, fileName);
        try {
          fs.writeFileSync(fullPath, buf);
          photoUrl = `/uploads/${fileName}`;
        } catch (err) {
          console.error('MiniApp screenshot save error:', err.message);
        }
      }
    }

    store.requests[reqId] = {
      id: reqId,
      type: 'deposit',
      userId,
      userName,
      amount: Number(amount.toFixed(2)),
      txNumber,
      photoUrl,
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    addHistory(user, {
      type: 'deposit_request',
      amount: Number(amount.toFixed(2)),
      txNumber,
      reqId
    });
    await saveStore();
    emitWalletToUser(userId, socket);

    socket.emit('wallet:req_submitted', {
      type: 'deposit',
      reqId,
      amount: Number(amount.toFixed(2)),
      txNumber
    });

    tgApi('sendMessage', {
      chat_id: ADMIN_ID,
      text:
        `💰 *ከMini App የDeposit ጥያቄ!*\n\n` +
        `• Request ID: \`${reqId}\`\n` +
        `• ተጫዋች: *${userName}* (\`${userId}\`)\n` +
        `• መጠን: *${amount.toFixed(2)} ብር*\n` +
        `• Transaction No: \`${txNumber}\`\n` +
        `• Screenshot: ${photoUrl ? 'ተልኳል ✅' : 'የለም'}\n` +
        `• Studio: ${WEBAPP_URL}/studio?pin=${ADMIN_PIN}`,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Approve Deposit', callback_data: `req_app_${reqId}` },
            { text: '❌ Reject', callback_data: `req_rej_${reqId}` }
          ]
        ]
      }
    });
  });

  socket.on('wallet:withdraw_req', async (payload = {}) => {
    const uInfo = payload.user || {};
    const userId = String(uInfo.id || payload.userId || getSocketKey(socket));
    const userName = uInfo.name || socket.data.username || 'Player';
    const amount = Number(payload.amount);
    const accountInfo = String(payload.accountInfo || '').trim();

    const user = getOrCreateUser(userId, { firstName: userName });

    if (!Number.isFinite(amount) || amount < Number(store.settings.minWithdraw) || !accountInfo) {
      socket.emit('wallet:req_error', {
        type: 'withdraw',
        message: `ዝቅተኛው ማውጫ ${store.settings.minWithdraw} ብር ነው። መጠን እና አካውንት ያስገቡ።`
      });
      emitWalletToUser(userId, socket);
      return;
    }

    if (user.main < amount) {
      socket.emit('wallet:req_error', {
        type: 'withdraw',
        message: `በቂ Main Balance የለዎትም! ያለዎት Main Balance: ${user.main.toFixed(2)} ብር ነው።`
      });
      emitWalletToUser(userId, socket);
      return;
    }

    user.main = Number((user.main - amount).toFixed(2));
    const reqId = `WDR_${Date.now()}_${userId}`;
    store.requests[reqId] = {
      id: reqId,
      type: 'withdraw',
      userId,
      userName,
      amount: Number(amount.toFixed(2)),
      accountInfo,
      amountHeld: true,
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    addHistory(user, {
      type: 'withdraw_request',
      amount: Number(amount.toFixed(2)),
      reqId,
      accountInfo
    });
    await saveStore();
    emitWalletToUser(userId, socket);

    socket.emit('wallet:req_submitted', {
      type: 'withdraw',
      reqId,
      amount: Number(amount.toFixed(2)),
      accountInfo
    });

    tgApi('sendMessage', {
      chat_id: ADMIN_ID,
      text:
        `💸 *ከMini App የWithdraw ጥያቄ!*\n\n` +
        `• Request ID: \`${reqId}\`\n` +
        `• ተጫዋች: *${userName}* (\`${userId}\`)\n` +
        `• ቀሪ Main Balance: *${user.main.toFixed(2)} ብር*\n` +
        `• የሚወጣ መጠን: *${amount.toFixed(2)} ብር*\n` +
        `• መቀበያ አካውንት: \`${accountInfo}\`\n` +
        `• Studio: ${WEBAPP_URL}/studio?pin=${ADMIN_PIN}`,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Approve Withdraw', callback_data: `req_app_${reqId}` },
            { text: '❌ Reject', callback_data: `req_rej_${reqId}` }
          ]
        ]
      }
    });
  });

  socket.on('disconnect', async () => {
    markSocketOffline(socket.id, socket.data.userId);
    emitAdminStatsToAdmins();
    let changed = false;
    // FIX: only release boards while still in the lobby. During a running game a player who
    // briefly disconnects (phone sleep, Telegram minimised) keeps the board they paid for, so
    // the board can still win and the prize pool / player count do not change mid-game.
    for (const [boardId, entry] of gameState.takenBoards.entries()) {
      if (entry.socketId === socket.id && gameState.phase === 'LOBBY') {
        if (entry.paidInfo) {
          const user = getOrCreateUser(entry.userId || getSocketKey(socket), { firstName: entry.username });
          refundStake(user, entry.paidInfo);
        }
        gameState.takenBoards.delete(boardId);
        changed = true;
      }
    }
    if (changed) {
      const pool = syncPrizePool();
      saveStore().catch((err) => console.error('disconnect saveStore error:', err));
      if (gameState.phase === 'LOBBY') {
        io.emit('room:state', {
          phase: 'lobby',
          t: gameState.countdown,
          stake: gameState.stake,
          rn: gameState.roundNumber,
          booked: getBookedMap(),
          called: [],
          gid: gameState.gameId,
          gcode: gameState.gameCode,
          pool,
          derash: pool,
          players: new Set([...gameState.takenBoards.values()].map((b) => b.userId || b.socketId)).size
        });
      }
    }
  });
});

setInterval(() => {
  const m = process.memoryUsage();
  console.log('[MEM] rss', Math.round(m.rss / 1048576) + 'MB', 'heap', Math.round(m.heapUsed / 1048576) + 'MB',
    'phase', gameState.phase, 'code', gameState.gameCode, 'called', gameState.calledNumbers.length,
    'sockets', io.sockets.sockets.size);
}, 30000);

// WATCHDOG: runs every 5s and fixes a round that got stuck for any reason.
//  - PLAYING but no number is scheduled      -> resume calling numbers
//  - FINISHED but no next round is scheduled -> start the lobby
//  - LOBBY but the countdown is not running  -> restart the lobby
// During a running game it also re-sends the current state (called numbers) to every
// player, so a phone that missed a number catches up automatically.
setInterval(() => {
  try {
    if (gameState.phase === 'PLAYING' && !isFinalizingWinner &&
        (!drawTimer || Date.now() - lastCallAt > CALL_INTERVAL_MS * 3)) {
      console.warn('[WATCHDOG] number calling stalled - resuming', gameState.gameCode, 'called:', gameState.calledNumbers.length);
      if (drawTimer) { clearTimeout(drawTimer); drawTimer = null; }
      drawNextBall(roundToken);
    } else if (gameState.phase === 'FINISHED' && !isFinalizingWinner &&
               (!nextRoundTimer || Date.now() - finishedAt > 15000)) {
      console.warn('[WATCHDOG] round stuck in FINISHED - starting lobby');
      startLobby();
    } else if (gameState.phase === 'LOBBY' && !lobbyTimer) {
      console.warn('[WATCHDOG] lobby countdown was not running - restarting lobby');
      startLobby();
    }

    if (gameState.phase === 'PLAYING') {
      const pool = syncPrizePool();
      io.emit('room:state', {
        phase: 'play',
        t: 0,
        stake: gameState.stake,
        gid: gameState.gameId,
        gcode: gameState.gameCode,
        called: [...gameState.calledNumbers],
        pool,
        derash: pool,
        players: new Set([...gameState.takenBoards.values()].map((b) => b.userId || b.socketId)).size
      });
    }
  } catch (err) {
    console.error('[WATCHDOG] error:', err);
  }
}, 5000);

server.listen(PORT, '0.0.0.0', async () => {
  await storage.loadAll();
  console.log(`Bingo server running on port ${PORT}`);
  startLobby();
  startBotPolling();
});
