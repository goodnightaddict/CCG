const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { BattleEngine } = require('../engine/battleEngine');
const { BotAI } = require('../engine/botAI');
const clansMod = require('../services/clansAndBets');
const smartMod = require('../services/smartFeatures');

const MARKET_FEE_RATE = 0.05;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
};

function signToken(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const obj = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (obj.exp && Date.now() > obj.exp) return null;
    return obj;
  } catch {
    return null;
  }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 200_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': extraHeaders['Access-Control-Allow-Origin'] || '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...extraHeaders,
  });
  res.end(body);
}

function serializeCard(c) {
  if (!c) return null;
  return {
    id: c.id,
    name: c.name,
    rank: c.rank,
    type: c.type,
    cost: c.cost,
    atk: c.atk ?? null,
    hp: c.hp ?? null,
    family: c.family || '',
    familyLabel: c.familyLabel || c.family || '',
    description: c.description || '',
    limited: c.availability?.maxServerSupply != null,
    maxSupply: c.availability?.maxServerSupply ?? null,
    artUrl: c.art?.file ? `/${c.art.file.replace(/^\//, '')}` : `/assets/art/${c.id}.jpg`,
  };
}

function startApiServer({ rootDir, getLoader, db, getTitles, getServices, dailyCooldowns, port = 3000, bridge = {} }) {
  const resolveUser = (uid) => bridge.resolveUser ? bridge.resolveUser(uid) : { id: String(uid), username: `لاعب ${String(uid).slice(0, 6)}`, avatar: null };
  const appDir = path.join(rootDir, 'app');
  const assetsDir = path.join(rootDir, 'assets');
  const dataPacksDir = path.join(rootDir, 'data', 'packs');
  const secret = process.env.SESSION_SECRET || crypto.createHash('sha256').update(String(process.env.DISCORD_TOKEN || 'ccg-local-secret')).digest('hex');
  const clientId = String(process.env.DISCORD_CLIENT_ID || process.env.CLIENT_ID || '').trim();
  const clientSecret = String(process.env.DISCORD_CLIENT_SECRET || '').trim();
  const baseUrl = String(process.env.APP_BASE_URL || `http://localhost:${port}`).trim().replace(/\/+$/, '');
  const allowDemo = String(process.env.ALLOW_DEMO_LOGIN || '').toLowerCase() === 'true';

  // In-memory web matches & PvP lobbies (kept separate from Discord message threads)
  const webMatches = new Map(); // matchId -> { engine, rewarded, rewardByUser, lastUpdated }
  const userMatchMap = new Map(); // uid -> matchId
  const pvpLobbies = new Map(); // code -> { code, hostId, hostName, createdAt }
  const webMiniGames = new Map();
  const localChatBuffer = [];
  const localMatchChatBuffers = new Map();
  const cardImageCache = new Map();
  const pendingAppLogins = new Map(); // appCode -> { status, token, user, expiresAt } // cardId -> Buffer (LRU max 160)
  const sseClients = new Set();
  const isSecureCookie = baseUrl.startsWith('https://') || String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true';
  const secureAttr = isSecureCookie ? '; Secure' : '';
  const adminIds = new Set(
    String(process.env.ADMIN_USER_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const isAdminUser = (uid) => Boolean(uid && adminIds.has(String(uid)));

  function broadcastEvent(type, payload = {}) {
    if (!sseClients.size) return;
    const msg = `data: ${JSON.stringify({ type, ...payload, ts: Date.now() })}\n\n`;
    for (const res of [...sseClients]) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function findMatchObj(matchId) {
    if (!matchId) return null;
    if (webMatches.has(matchId)) return webMatches.get(matchId);
    const dm = bridge.activeMatches?.get(matchId);
    if (dm && dm.engine) return { engine: dm.engine, rewarded: false, rewardByUser: {}, isDiscordMirror: true };
    return null;
  }

  function findUserMatchObj(uid) {
    const wId = userMatchMap.get(uid);
    if (wId && webMatches.has(wId)) return webMatches.get(wId);
    const dId = bridge.playerMatchMap?.get(uid);
    if (dId && bridge.activeMatches?.has(dId)) {
      const dm = bridge.activeMatches.get(dId);
      if (dm && dm.engine) return { engine: dm.engine, rewarded: false, rewardByUser: {}, isDiscordMirror: true };
    }
    return null;
  }

  function serializeSpectatorMatch(matchObj, loader) {
    const { engine } = matchObj;
    const s = engine.state;
    const p1 = engine.getPlayer(s.order[0]);
    const p2 = engine.getPlayer(s.order[1]);
    if (!p1 || !p2) return null;
    const serSide = (pl) => {
      const u = resolveUser(pl.id);
      return {
        id: pl.id,
        name: pl.name || u.username,
        avatar: u.avatar || null,
        hp: pl.hp,
        maxHp: pl.maxHp || 25,
        energy: pl.energy,
        maxEnergy: pl.maxEnergy || 20,
        deckCount: (pl.deck || []).length,
        handCount: (pl.hand || []).length,
        board: (pl.board || []).map((m) => serializeBoardMonster(engine, loader, m)),
      };
    };
    const p1Data = serSide(p1);
    const p2Data = serSide(p2);
    const winnerPlayer = s.winnerId ? (String(s.winnerId) === String(p1Data.id) ? p1Data : (String(s.winnerId) === String(p2Data.id) ? p2Data : null)) : null;
    const activePlayer = String(s.activePlayerId) === String(p1Data.id) ? p1Data : p2Data;
    let bgUrl = null;
    try {
      if (getSelectedBgUrl) bgUrl = getSelectedBgUrl(p1.id, getServices ? getServices() : {});
    } catch {}
    return {
      matchId: s.matchId,
      status: s.status,
      source: matchObj.isDiscordMirror ? 'discord' : 'web',
      winnerId: s.winnerId || null,
      winnerName: winnerPlayer?.name || null,
      isPve: Boolean(s.isPve),
      towerFloor: s.towerFloor || null,
      round: s.round || 1,
      activePlayerId: s.activePlayerId,
      activePlayerName: activePlayer?.name || '',
      bgUrl,
      p1: p1Data,
      p2: p2Data,
      log: (s.logs || s.log || []).slice(-18),
    };
  }
  const webGuesses = new Map(); // uid -> { cardId, answer, options, reward, expiresAt } // mgId -> { mgId, matchId, userId, attackerUid, targetId, targetWord, winCount, timeSec, missStreak, expiresAt, items }
  const MG_SYMBOLS = ['سيف', 'درع', 'سهم', 'مخلب', 'نار'];

  function getBgUrl(bgObj) {
    if (!bgObj || !bgObj.file) return null;
    const clean = String(bgObj.file).replace(/^assets\/backgrounds\//, '').replace(/^backgrounds\//, '').replace(/^\//, '');
    return `/assets/backgrounds/${clean}`;
  }

  function getSelectedBgUrl(uid, svcs) {
    if (!svcs.backgrounds?.getSelectedBgId || !svcs.backgrounds?.getById) return null;
    const bgId = svcs.backgrounds.getSelectedBgId(uid);
    if (!bgId || bgId === 'default') return null;
    return getBgUrl(svcs.backgrounds.getById(bgId));
  }

  function createWebMiniGame(engine, loader, userId, attackerUid, targetId) {
    const player = engine.getPlayer(userId);
    const missStreak = player?.attackMissStreak || 0;
    const baseSec = loader.config?.match?.attackMiniGameSeconds || 4.5;
    const timeSec = baseSec + missStreak * 1.5;
    const winCount = Math.min(4, 1 + missStreak);
    const targetWord = MG_SYMBOLS[Math.floor(Math.random() * MG_SYMBOLS.length)];
    const decoys = MG_SYMBOLS.filter((s) => s !== targetWord);
    const items = [];
    for (let i = 0; i < winCount; i++) items.push({ word: targetWord, win: true });
    for (let i = winCount; i < 5; i++) items.push({ word: decoys[(i - winCount) % decoys.length], win: false });
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    const mgId = `wmg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const mg = {
      mgId,
      matchId: engine.state.matchId,
      userId: String(userId),
      attackerUid,
      targetId,
      targetWord,
      winCount,
      timeSec,
      missStreak,
      expiresAt: Date.now() + Math.round(timeSec * 1000),
      items,
    };
    webMiniGames.set(mgId, mg);
    return mg;
  }

  function getSession(req) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
      return verifyToken(auth.slice(7).trim(), secret);
    }
    const cookies = parseCookies(req.headers.cookie || '');
    return verifyToken(cookies.ccg_session, secret);
  }

  function safeStatic(baseDir, relPath, res) {
    const clean = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const full = path.join(baseDir, clean);
    if (!full.startsWith(baseDir)) return false;
    if (!fs.existsSync(full)) return false;
    const stat = fs.statSync(full);
    if (!stat.isFile()) return false;
    const ext = path.extname(full).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const noCache = ['.html', '.js', '.css', '.json'].includes(ext);
    const baseHeaders = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': noCache ? 'no-store, no-cache, must-revalidate' : 'public, max-age=86400',
    };
    const range = res.req?.headers?.range;
    if (range && ext === '.mp3') {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(stat.size - 1, parseInt(m[2], 10)) : stat.size - 1;
        if (start <= end && start < stat.size) {
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': (end - start) + 1,
          });
          fs.createReadStream(full, { start, end }).pipe(res);
          return true;
        }
      }
    }
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': stat.size,
    });
    fs.createReadStream(full).pipe(res);
    return true;
  }

  function buildArtUrl(loader, cardId) {
    const def = loader.cards.get(cardId);
    if (!def) return `/assets/art/${cardId}.jpg`;
    return def.art?.file ? `/${def.art.file.replace(/^\//, '')}` : `/assets/art/${def.id}.jpg`;
  }

  function serializeHandCard(loader, c) {
    const def = loader.cards.get(c.cardId) || {};
    return {
      uid: c.uid,
      cardId: c.cardId,
      name: c.name || def.name || c.cardId,
      rank: c.rank || def.rank || 'F',
      type: c.type || def.type || 'monster',
      cost: c.cost ?? def.cost ?? 0,
      atk: c.baseAtk ?? c.atk ?? def.atk ?? null,
      hp: c.baseHp ?? c.hp ?? def.hp ?? null,
      description: c.description || def.description || '',
      keywords: (c.keywords || []).map((k) => k.id || k),
      artUrl: buildArtUrl(loader, c.cardId),
    };
  }

  function serializeBoardMonster(engine, loader, m) {
    const stats = engine.getMonsterStats(m);
    const def = loader.cards.get(m.cardId) || {};
    const maxAtk = engine.getMaxAttacks(m);
    const usedAtk = m.attacksUsedThisTurn || 0;
    return {
      uid: m.uid,
      cardId: m.cardId,
      name: m.name || def.name || m.cardId,
      rank: m.rank || def.rank || 'F',
      row: m.row || 'front',
      atk: stats.atk,
      hp: stats.hp,
      maxHp: m.maxHp ?? stats.hp,
      cost: m.cost ?? def.cost ?? 0,
      canAttack: Boolean(m.canAttack) && usedAtk < maxAtk && (m.cantAttackTurns || 0) === 0,
      attacksLeft: Math.max(0, maxAtk - usedAtk),
      hasGuard: engine.hasKeyword(m, 'guard'),
      hasShield: Boolean(m.shield || engine.hasKeyword(m, 'shield')),
      isSilenced: engine.isSilenced(m),
      keywords: (m.keywords || []).map((k) => k.id || k),
      baseAtk: def.atk ?? stats.atk,
      baseHp: def.hp ?? m.maxHp ?? stats.hp,
      description: m.description || def.description || '',
      artUrl: buildArtUrl(loader, m.cardId),
    };
  }

  function serializeGraveInfo(pl, loader) {
    const g = Array.isArray(pl?.graveyard) ? pl.graveyard : [];
    const graveyard = g.map((c, idx) => {
      const cid = c.cardId || c.id;
      const def = loader.cards.get(cid) || {};
      return {
        order: idx + 1,
        cardId: cid,
        name: c.name || def.name || cid,
        rank: c.rank || def.rank || 'F',
        type: c.type || def.type || 'monster',
        cost: c.cost ?? def.cost ?? 0,
        artUrl: buildArtUrl(loader, cid),
      };
    });
    const lastId = pl?.lastPlayedCardId || (g.length ? (g[g.length - 1].cardId || g[g.length - 1].id) : null);
    const lastDef = lastId ? (loader.cards.get(lastId) || {}) : null;
    const lastPlayed = lastId ? {
      cardId: lastId,
      name: lastDef?.name || lastId,
      rank: lastDef?.rank || 'F',
      type: lastDef?.type || 'monster',
      cost: lastDef?.cost ?? 0,
      artUrl: buildArtUrl(loader, lastId),
    } : null;
    return { graveyard, graveyardCount: graveyard.length, lastPlayed };
  }

  function serializeMatchForPlayer(matchObj, viewerId, loader, svcs = {}) {
    const { engine, rewardByUser } = matchObj;
    const s = engine.state;
    const me = engine.getPlayer(viewerId);
    const oppId = engine.getOpponentId(viewerId);
    const opp = engine.getPlayer(oppId);
    if (!me || !opp) return { active: false };

    const validTargets = s.status === 'active' && s.activePlayerId === String(viewerId)
      ? engine.getValidTargets(viewerId)
      : { monsters: [], canHitPlayer: false };

    const avail = engine.getRowAvailability(viewerId);

    return {
      active: true,
      matchId: s.matchId,
      status: s.status,
      winnerId: s.winnerId || null,
      endReason: s.endReason || null,
      isPve: Boolean(s.isPve),
      towerFloor: s.towerFloor || null,
      round: s.round || 1,
      turn: s.turn || 1,
      activePlayerId: s.activePlayerId,
      isMyTurn: s.status === 'active' && String(s.activePlayerId) === String(viewerId),
      me: {
        id: me.id,
        name: me.name,
        hp: me.hp,
        maxHp: me.maxHp,
        energy: me.energy,
        maxEnergy: me.maxEnergy,
        deckCount: (me.deck || []).length,
        hand: (me.hand || []).map((c) => serializeHandCard(loader, c)),
        board: (me.board || []).map((m) => serializeBoardMonster(engine, loader, m)),
        frontFree: avail.frontFree,
        backFree: avail.backFree,
        ...serializeGraveInfo(me, loader),
      },
      opponent: {
        id: opp.id,
        name: opp.name,
        hp: opp.hp,
        maxHp: opp.maxHp,
        energy: opp.energy,
        maxEnergy: opp.maxEnergy,
        deckCount: (opp.deck || []).length,
        handCount: (opp.hand || []).length,
        board: (opp.board || []).map((m) => serializeBoardMonster(engine, loader, m)),
        ...serializeGraveInfo(opp, loader),
      },
      validTargets: {
        monsterUids: (validTargets.monsters || []).map((m) => m.uid),
        canHitPlayer: Boolean(validTargets.canHitPlayer),
      },
      log: (s.logs || s.log || []).slice(-14),
      selectedBgUrl: getSelectedBgUrl(viewerId, svcs),
      missStreak: me.attackMissStreak || 0,
      frontSlots: loader.config?.match?.frontlineSlots || 3,
      backSlots: loader.config?.match?.backlineSlots || 3,
      rewardSummary: rewardByUser?.[String(viewerId)] || null,
    };
  }

  function finalizeMatchIfEnded(matchObj, loader, svcs, titles, isForfeit = false) {
    const { engine } = matchObj;
    const s = engine.state;
    if (s.status !== 'finished' || matchObj.rewarded) return;
    matchObj.rewarded = true;
    matchObj.rewardByUser = matchObj.rewardByUser || {};

    const winnerId = s.winnerId;
    const humanIds = s.order.filter((id) => id && id !== 'BOT');
    const winnerIds = winnerId && winnerId !== 'BOT' ? [winnerId] : [];
    const loserIds = humanIds.filter((id) => id !== winnerId);

    // Record quests & progression
    if (svcs.quests?.recordProgress) {
      for (const pid of humanIds) {
        try {
          const pst = s.stats?.[pid] || {};
          svcs.quests.recordProgress(pid, {
            wins: winnerIds.includes(pid) ? 1 : 0,
            monstersPlayed: pst.monstersPlayed || 0,
            damageDealt: pst.damageDealtToPlayer || 0,
          });
        } catch {}
      }
    }

    if (svcs.progression?.recordMatchEnd) {
      try {
        svcs.progression.recordMatchEnd({ winnerIds, loserIds, isPve: Boolean(s.isPve), immunityUsers: new Set() });
      } catch {}
    }

    if (s.towerFloor && s.isPve) {
      const humanId = s.order[0];
      const won = winnerId === humanId;
      const fl = Number(s.towerFloor) || 1;
      if (won) {
        const baseC = 250 + fl * 150 + (fl % 5 === 0 ? 500 : 0);
        const wk = isWeekendEvent();
        const cGain = wk ? Math.round(baseC * 1.5) : baseC;
        const sGain = 20 + fl * 15 + (fl % 5 === 0 ? 100 : 0);
        const adv = db.advanceTower(humanId);
        db.addCookies(humanId, cGain, 'tower_win', { floor: fl, weekendBonus: wk });
        db.addShards(humanId, sGain, 'tower_win', { floor: fl });
        matchObj.rewardByUser[humanId] = `فزت في الطابق ${fl}! +${cGain} كوكيز${wk ? ' (بونص نهاية الأسبوع +50%)' : ''} و +${sGain} شظية. تقدمت إلى الطابق ${adv.floor} (أعلى طابق: ${adv.best}).`;
      } else {
        db.resetTower(humanId);
        matchObj.rewardByUser[humanId] = `خسرت في الطابق ${fl} — عدت إلى الطابق 1. حاول مجدداً!`;
      }
      recordMatchHistory({
        matchId: s.matchId,
        userId: humanId,
        opponentName: `حارس الطابق ${fl}`,
        mode: `البرج طابق ${fl}`,
        won,
        rounds: s.turn || 1,
      });
      db.syncPlayerFile(humanId);
      return;
    }

    for (const pid of humanIds) {
      const won = winnerId === pid;
      const oppId = engine.getOpponentId(pid);
      const perks = titles?.getPlayerPerks ? titles.getPlayerPerks(pid, db, svcs.progression) : {};
      try {
        if (svcs.economy?.awardMatchReward) {
          const res = svcs.economy.awardMatchReward(pid, {
            won,
            opponentId: oppId,
            turnsPlayed: s.turn || 1,
            isForfeit,
            perks,
          });
          matchObj.rewardByUser[pid] = won
            ? `فوز! حصلت على +${res.awarded || 0} كوكيز${res.note ? ` (${res.note})` : ''}.`
            : `هزيمة — حصلت على +${res.awarded || 0} كوكيز${res.note ? ` (${res.note})` : ''}.`;
        } else {
          matchObj.rewardByUser[pid] = won ? 'فزت بالمباراة!' : 'خسرت المباراة.';
        }
        const oppObj = s.players?.[oppId];
        recordMatchHistory({
          matchId: s.matchId,
          userId: pid,
          opponentName: oppObj?.name || oppObj?.username || 'خصم',
          mode: s.isPve ? 'PvE' : 'PvP',
          won,
          rounds: s.turn || 1,
        });
        db.syncPlayerFile(pid);
      } catch {}
    }
  }

  function ensurePlayableDeck(uid, svcs) {
    let myDeck = svcs.decks?.getActiveDeck ? svcs.decks.getActiveDeck(uid) : null;
    if (!myDeck && svcs.decks?.autoBuildStarterDeck) {
      try {
        svcs.decks.autoBuildStarterDeck(uid, 'مجموعة تلقائية');
        myDeck = svcs.decks.getActiveDeck(uid);
      } catch {}
    }
    return myDeck;
  }

  function getTitleEvaluation(titles, uid, svcs) {
    if (!titles) return { unlocked: [], locked: [], active: null, total: 0 };
    if (titles.evaluatePlayerTitles) {
      const res = titles.evaluatePlayerTitles(uid, db, svcs.progression || null);
      if (res && typeof res === 'object' && Array.isArray(res.unlocked)) return res;
    }
    const all = titles.getAllTitles ? titles.getAllTitles() : [];
    return { unlocked: [], locked: all, active: null, total: all.length };
  }

  const matchHistoryMem = [];
  function ensureMatchHistoryTable() {
    if (db.db?.exec) {
      try {
        db.db.exec(`CREATE TABLE IF NOT EXISTS match_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          match_id TEXT,
          user_id TEXT NOT NULL,
          opponent_name TEXT,
          mode TEXT,
          won INTEGER DEFAULT 0,
          rounds INTEGER DEFAULT 1,
          created_at INTEGER NOT NULL
        );`);
      } catch {}
    }
  }
  ensureMatchHistoryTable();

  function isWeekendEvent() {
    const ov = String(process.env.WEEKEND_EVENT || '').trim();
    if (ov === '1' || ov.toLowerCase() === 'true') return true;
    if (ov === '0' || ov.toLowerCase() === 'false') return false;
    const d = new Date().getUTCDay(); // 5=Fri, 6=Sat, 0=Sun
    return d === 5 || d === 6 || d === 0;
  }

  function recordMatchHistory({ matchId, userId, opponentName, mode, won, rounds }) {
    const entry = {
      matchId: String(matchId || ''),
      userId: String(userId || ''),
      opponentName: String(opponentName || 'خصم'),
      mode: String(mode || 'PvP'),
      won: won ? 1 : 0,
      rounds: Math.max(1, Number(rounds) || 1),
      createdAt: Date.now(),
    };
    if (db.db?.prepare) {
      try {
        db.db.prepare(
          'INSERT INTO match_history (match_id, user_id, opponent_name, mode, won, rounds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(entry.matchId, entry.userId, entry.opponentName, entry.mode, entry.won, entry.rounds, entry.createdAt);
        return;
      } catch {}
    }
    matchHistoryMem.unshift(entry);
    if (matchHistoryMem.length > 200) matchHistoryMem.length = 200;
  }

  function getMatchHistory(userId, limit = 20) {
    const uid = String(userId || '');
    if (db.db?.prepare) {
      try {
        const rows = db.db.prepare(
          'SELECT match_id AS matchId, opponent_name AS opponentName, mode, won, rounds, created_at AS createdAt FROM match_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'
        ).all(uid, limit);
        if (Array.isArray(rows)) return rows;
      } catch {}
    }
    return matchHistoryMem.filter((r) => r.userId === uid).slice(0, limit);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        return res.end();
      }

      const url = new URL(req.url || '/', `http://localhost:${port}`);
      const pathname = decodeURIComponent(url.pathname);
      const loader = getLoader();
      const titles = getTitles ? getTitles() : null;
      const svcs = getServices ? getServices() : {};

      // --- Health ---
      if (pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          oauthConfigured: Boolean(clientId && clientSecret),
          demoEnabled: allowDemo,
        });
      }

      // --- Live Matches & Spectate (Discord + Web) ---
      if (pathname === '/api/matches/live' && req.method === 'GET') {
        const seen = new Set();
        const list = [];
        const addEntry = (matchObj, source) => {
          const s = matchObj?.engine?.state;
          if (!s || s.status !== 'active' || seen.has(s.matchId)) return;
          seen.add(s.matchId);
          const p1 = matchObj.engine.getPlayer(s.order[0]);
          const p2 = matchObj.engine.getPlayer(s.order[1]);
          const u1 = resolveUser(s.order[0]);
          const u2 = resolveUser(s.order[1]);
          list.push({
            matchId: s.matchId,
            source,
            isPve: Boolean(s.isPve),
            towerFloor: s.towerFloor || null,
            round: s.round || 1,
            p1Name: p1?.name || u1.username,
            p1Avatar: u1.avatar || null,
            p1Hp: p1?.hp ?? 0,
            p1MaxHp: p1?.maxHp ?? 25,
            p2Name: p2?.name || u2.username,
            p2Avatar: u2.avatar || null,
            p2Hp: p2?.hp ?? 0,
            p2MaxHp: p2?.maxHp ?? 25,
          });
        };
        for (const m of webMatches.values()) addEntry(m, 'web');
        if (bridge.activeMatches) {
          for (const dm of bridge.activeMatches.values()) addEntry(dm, dm.isWebMirror ? 'web' : 'discord');
        }
        return sendJson(res, 200, { matches: list });
      }

      if (pathname === '/api/matches/spectate' && req.method === 'GET') {
        const mid = String(url.searchParams.get('id') || '').trim();
        const mObj = findMatchObj(mid);
        if (!mObj) return sendJson(res, 404, { error: 'المباراة غير موجودة أو انتهت.' });
        return sendJson(res, 200, { match: serializeSpectatorMatch(mObj, loader) });
      }

      // --- Exact Discord Rendered Card & Board Images ---
      if (pathname === '/api/card-image' && req.method === 'GET') {
        const cardId = String(url.searchParams.get('id') || '').trim();
        const card = loader?.cards?.get(cardId);
        if (!card) return sendJson(res, 404, { error: 'البطاقة غير موجودة.' });
        const atkQ = url.searchParams.get('atk');
        const hpQ = url.searchParams.get('hp');
        const hasAtk = atkQ !== null && atkQ !== '' && Number.isFinite(Number(atkQ));
        const hasHp = hpQ !== null && hpQ !== '' && Number.isFinite(Number(hpQ));
        const renderCard = (hasAtk || hasHp)
          ? { ...card, ...(hasAtk ? { atk: Number(atkQ) } : {}), ...(hasHp ? { hp: Number(hpQ) } : {}) }
          : card;
        const cacheKey = `${cardId}|${hasAtk ? Number(atkQ) : ''}|${hasHp ? Number(hpQ) : ''}`;
        const renderer = bridge.getRenderer ? bridge.getRenderer() : null;
        if (renderer?.renderCardImage) {
          try {
            let buf = cardImageCache.get(cacheKey);
            if (!buf) {
              buf = await renderer.renderCardImage(renderCard);
              if (cardImageCache.size >= 160) {
                const firstKey = cardImageCache.keys().next().value;
                cardImageCache.delete(firstKey);
              }
              cardImageCache.set(cacheKey, buf);
            }
            res.writeHead(200, {
              'Content-Type': 'image/png',
              'Cache-Control': 'public, max-age=604800, immutable',
              'Access-Control-Allow-Origin': '*',
            });
            return res.end(buf);
          } catch (e) {
            console.error('[CARD IMG ERROR]', e.message);
          }
        }
        // Fallback to raw card art
        const artPath = card.imagePath || card.artPath;
        if (artPath && fs.existsSync(artPath)) {
          const ext = path.extname(artPath).toLowerCase();
          const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png');
          res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=604800, immutable', 'Access-Control-Allow-Origin': '*' });
          return fs.createReadStream(artPath).pipe(res);
        }
        return sendJson(res, 404, { error: 'صورة البطاقة غير متوفرة.' });
      }

      if (pathname === '/api/matches/board-image' && req.method === 'GET') {
        const mid = String(url.searchParams.get('id') || '').trim();
        const mObj = findMatchObj(mid);
        if (!mObj) return sendJson(res, 404, { error: 'المباراة غير موجودة.' });
        const renderer = bridge.getRenderer ? bridge.getRenderer() : null;
        if (!renderer?.renderBoardMedia) return sendJson(res, 503, { error: 'عارض الحلبة غير متاح.' });
        try {
          const s = mObj.engine.state;
          const viewerId = String(url.searchParams.get('viewer') || '').trim() || s.activePlayerId || s.order[0];
          const media = await renderer.renderBoardMedia(mObj.engine, viewerId, loader);
          const mime = media.ext === 'gif' ? 'image/gif' : (media.ext === 'jpg' || media.ext === 'jpeg' ? 'image/jpeg' : 'image/png');
          res.writeHead(200, {
            'Content-Type': mime,
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          return res.end(media.buffer);
        } catch (e) {
          console.error('[BOARD IMG ERROR]', e.message);
          return sendJson(res, 500, { error: 'تعذر رسم الحلبة.' });
        }
      }

      // --- Live Server-Sent Events (instant chat, battle, trades) ---
      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
        sseClients.add(res);
        const ping = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { clearInterval(ping); sseClients.delete(res); }
        }, 25000);
        req.on('close', () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

            // --- Two-Way Discord <-> Web Chat (General + In-Match) ---
      if (pathname === '/api/chat' && req.method === 'GET') {
        const matchId = String(url.searchParams.get('matchId') || '').trim();
        const refresh = url.searchParams.get('refresh') === '1';
        if (!matchId && refresh && bridge.refreshChatHistory) {
          await bridge.refreshChatHistory().catch(() => {});
        }
        const status = bridge.getChatStatus
          ? bridge.getChatStatus()
          : { configured: false, ok: false, error: 'جسر ديسكورد غير مفعل' };
        if (matchId) {
          const messages = bridge.getChatMessages
            ? bridge.getChatMessages(matchId)
            : (localMatchChatBuffers.get(matchId) || []).slice(-50);
          return sendJson(res, 200, { messages, matchId, status });
        }
        const messages = bridge.getChatMessages
          ? bridge.getChatMessages(null)
          : (bridge.chatBuffer || localChatBuffer).slice(-60);
        return sendJson(res, 200, { messages, status });
      }

      // --- Standalone App OAuth2 Start / Poll ---
      if (pathname === '/api/auth/app/start' && req.method === 'GET') {
        // Cleanup expired pending logins
        const nowTs = Date.now();
        for (const [k, v] of pendingAppLogins.entries()) {
          if (!v || v.expiresAt < nowTs) pendingAppLogins.delete(k);
        }
        if (!clientId || !clientSecret) {
          return sendJson(res, 503, { ok: false, error: 'إعدادات تسجيل الدخول بديسكورد غير مكتملة على الخادم.' });
        }
        const loginCode = crypto.randomBytes(16).toString('hex');
        pendingAppLogins.set(loginCode, { status: 'pending', expiresAt: nowTs + 5 * 60 * 1000 });
        return sendJson(res, 200, {
          ok: true,
          loginCode,
          loginUrl: `${baseUrl}/api/auth/discord?app_code=${encodeURIComponent(loginCode)}`,
        });
      }

      if (pathname === '/api/auth/app/poll' && req.method === 'GET') {
        const loginCode = String(url.searchParams.get('code') || '').trim();
        const entry = pendingAppLogins.get(loginCode);
        if (!entry || entry.expiresAt < Date.now()) {
          pendingAppLogins.delete(loginCode);
          return sendJson(res, 200, { status: 'expired' });
        }
        if (entry.status === 'ready' && entry.token) {
          pendingAppLogins.delete(loginCode);
          return sendJson(res, 200, { status: 'ready', token: entry.token, user: entry.user });
        }
        return sendJson(res, 200, { status: 'pending' });
      }

      // --- Discord OAuth2 ---
      if (pathname === '/api/auth/discord') {
        if (!clientId || !clientSecret) {
          res.writeHead(302, { Location: '/?auth_error=oauth_not_configured' });
          return res.end();
        }
        const appCode = String(url.searchParams.get('app_code') || '').trim();
        const redirectUri = `${baseUrl}/api/auth/callback`;
        const state = appCode && pendingAppLogins.has(appCode)
          ? `app_${appCode}`
          : crypto.randomBytes(12).toString('hex');
        const oauthUrl = `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=identify&state=${encodeURIComponent(state)}`;
        res.writeHead(302, {
          Location: oauthUrl,
          'Set-Cookie': `ccg_oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=300`,
        });
        return res.end();
      }

      if (pathname === '/api/auth/callback') {
        const code = url.searchParams.get('code');
        if (!code || !clientId || !clientSecret) {
          res.writeHead(302, { Location: '/?auth_error=missing_code' });
          return res.end();
        }
        const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'authorization_code',
            code,
            redirect_uri: `${baseUrl}/api/auth/callback`,
          }),
        });
        if (!tokenRes.ok) {
          const errText = await tokenRes.text().catch(() => '');
          console.error('[OAUTH TOKEN ERROR]', tokenRes.status, errText, 'redirect_uri=', `${baseUrl}/api/auth/callback`);
          res.writeHead(302, { Location: '/?auth_error=token_exchange_failed' });
          return res.end();
        }
        const tokenData = await tokenRes.json();
        const userRes = await fetch('https://discord.com/api/users/@me', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (!userRes.ok) {
          const errText = await userRes.text().catch(() => '');
          console.error('[OAUTH USER ERROR]', userRes.status, errText);
          res.writeHead(302, { Location: '/?auth_error=user_fetch_failed' });
          return res.end();
        }
        const user = await userRes.json();
        db.ensurePlayer(user.id);
        const sessionToken = signToken(
          {
            uid: String(user.id),
            username: user.global_name || user.username || 'Player',
            avatar: user.avatar
              ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
              : null,
            exp: Date.now() + 7 * 24 * 3600 * 1000,
          },
          secret
        );
        const cbState = String(url.searchParams.get('state') || '').trim();
        if (cbState.startsWith('app_')) {
          const appCode = cbState.slice(4);
          const entry = pendingAppLogins.get(appCode);
          if (entry && entry.expiresAt >= Date.now()) {
            entry.status = 'ready';
            entry.token = sessionToken;
            entry.user = {
              id: String(user.id),
              username: user.global_name || user.username || 'Player',
              avatar: user.avatar
                ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
                : null,
            };
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تم تسجيل الدخول - CCG v2</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;font-family:system-ui,sans-serif;text-align:center;padding:24px"><div style="max-width:420px;background:#18181b;border:1px solid #f97316;border-radius:14px;padding:28px"><h2 style="margin:0 0 10px;color:#fb923c">تم تسجيل الدخول بنجاح</h2><p style="margin:0;color:#d4d4d8;line-height:1.7">يمكنك الآن إغلاق هذه الصفحة والعودة إلى تطبيق <strong>CCG v2</strong>.</p></div></body></html>`);
        }
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': `ccg_session=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}${secureAttr}`,
        });
        return res.end();
      }

      if (pathname === '/api/auth/demo' && allowDemo) {
        const uid = String(url.searchParams.get('uid') || process.env.ADMIN_USER_IDS?.split(',')[0] || 'demo_player').trim();
        db.ensurePlayer(uid);
        const sessionToken = signToken({ uid, username: `Demo (${uid.slice(0, 6)})`, avatar: null, exp: Date.now() + 24 * 3600 * 1000 }, secret);
        return sendJson(res, 200, { ok: true, uid }, {
          'Set-Cookie': `ccg_session=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400${secureAttr}`,
        });
      }

      if (pathname === '/api/auth/logout') {
        return sendJson(res, 200, { ok: true }, {
          'Set-Cookie': 'ccg_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
        });
      }

      // --- Public Catalog ---
      if (pathname === '/api/cards') {
        const rank = (url.searchParams.get('rank') || '').toUpperCase();
        const family = (url.searchParams.get('family') || '').toLowerCase();
        const type = (url.searchParams.get('type') || '').toLowerCase();
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const econ = loader.config?.economy || {};
        const list = [...loader.cards.values()]
          .filter((c) => {
            if (rank && c.rank !== rank) return false;
            if (family && (c.family || '').toLowerCase() !== family) return false;
            if (type && c.type !== type) return false;
            if (q && !(c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q))) return false;
            return true;
          })
          .map((c) => ({
            ...serializeCard(c),
            sellValue: (econ.sellValueByRank || {})[c.rank] || 0,
            dismantleValue: (econ.dismantleShardsByRank || {})[c.rank] || 0,
            craftCost: c.availability?.maxServerSupply == null && c.rank !== 'SSS' ? ((econ.craftCostByRank || {})[c.rank] || null) : null,
          }));
        return sendJson(res, 200, { cards: list, total: list.length });
      }

      if (pathname === '/api/leaderboard') {
        const by = url.searchParams.get('by') || 'wins';
        let rows = [];
        try {
          if (by === 'cookies') {
            rows = db.db.prepare('SELECT user_id, cookies, shards, wins, losses, tower_best FROM players ORDER BY cookies DESC LIMIT 20').all();
          } else if (by === 'cards') {
            rows = db.db.prepare(`
              SELECT p.user_id, p.cookies, p.wins, p.losses, p.tower_best, COUNT(c.instance_id) AS card_count
              FROM players p LEFT JOIN card_instances c ON p.user_id = c.owner_id
              GROUP BY p.user_id ORDER BY card_count DESC LIMIT 20
            `).all();
          } else if (by === 'tower') {
            rows = db.db.prepare('SELECT user_id, cookies, shards, wins, losses, tower_best FROM players ORDER BY tower_best DESC LIMIT 20').all();
          } else {
            rows = db.db.prepare('SELECT user_id, cookies, shards, wins, losses, tower_best FROM players ORDER BY wins DESC LIMIT 20').all();
          }
        } catch {}
        const enriched = rows.map((r) => {
          const u = resolveUser(r.user_id);
          return { ...r, username: u.username, avatar: u.avatar };
        });
        return sendJson(res, 200, { by, rows: enriched });
      }

      if (pathname === '/api/market' && req.method === 'GET') {
        const rows = db.getMarketListings ? db.getMarketListings() : [];
        const items = rows.map((r) => ({
          listingId: r.listing_id,
          sellerId: r.seller_id,
          sellerName: resolveUser(r.seller_id).username,
          cardId: r.card_id,
          price: r.price,
          createdAt: r.created_at,
          card: serializeCard(loader.cards.get(r.card_id)),
        }));
        return sendJson(res, 200, { listings: items, feeRate: MARKET_FEE_RATE });
      }

      if (pathname === '/api/auctions' && req.method === 'GET') {
        if (svcs.auctions?.collectExpired) {
          try { svcs.auctions.collectExpired(); } catch {}
        }
        const list = svcs.auctions?.listActive ? svcs.auctions.listActive() : [];
        const items = list.map((a) => ({
          auctionId: a.auctionId,
          sellerId: a.sellerId,
          sellerName: a.sellerName,
          cardId: a.cardId,
          currentBid: a.currentBid,
          startPrice: a.startPrice,
          highestBidderName: a.highestBidderName || null,
          endsAt: a.endsAt,
          card: serializeCard(loader.cards.get(a.cardId)),
        }));
        return sendJson(res, 200, { auctions: items });
      }

      if (pathname === '/api/supply' && req.method === 'GET') {
        let counts = new Map();
        try {
          const rows = db.db.prepare('SELECT card_id, COUNT(*) AS cnt FROM card_instances GROUP BY card_id').all();
          counts = new Map(rows.map((r) => [r.card_id, Number(r.cnt) || 0]));
        } catch {}
        const limited = [...loader.cards.values()]
          .filter((c) => c.availability?.maxServerSupply != null)
          .map((c) => {
            const minted = counts.get(c.id) || 0;
            const max = Number(c.availability.maxServerSupply);
            return {
              ...serializeCard(c),
              minted,
              maxSupply: max,
              remaining: Math.max(0, max - minted),
            };
          });
        return sendJson(res, 200, { limited });
      }

      if (pathname === '/api/ruleset') {
        const ruleset = svcs.extra?.getCurrentRuleset ? svcs.extra.getCurrentRuleset() : null;
        const wk = isWeekendEvent();
        return sendJson(res, 200, {
          ruleset,
          weekendEvent: {
            active: wk,
            label: wk ? 'فعالية نهاية الأسبوع مفعلة: +50% كوكيز في البرج!' : 'فعالية نهاية الأسبوع تبدأ يوم الجمعة (+50% كوكيز في البرج).',
            cookiesMultiplier: wk ? 1.5 : 1,
          },
        });
      }

      // --- Authenticated Endpoints ---
      const session = getSession(req);
      const isProtected =
        pathname === '/api/matches/history' ||
        pathname.startsWith('/api/me') ||
        pathname.startsWith('/api/collection') ||
        pathname.startsWith('/api/decks') ||
        pathname.startsWith('/api/wishlist') ||
        pathname.startsWith('/api/packs') ||
        pathname.startsWith('/api/daily') ||
        pathname.startsWith('/api/cards/') ||
        pathname.startsWith('/api/titles') ||
        pathname.startsWith('/api/backgrounds') ||
        pathname.startsWith('/api/battle') ||
        pathname.startsWith('/api/tower') ||
        pathname.startsWith('/api/quests') ||
        pathname.startsWith('/api/box') ||
        pathname.startsWith('/api/mastery') ||
        pathname.startsWith('/api/synergy') ||
        pathname.startsWith('/api/pity') ||
        pathname.startsWith('/api/auctions/') ||
        pathname.startsWith('/api/guess') ||
        pathname.startsWith('/api/leaderboard/claim-weekly') ||
        pathname.startsWith('/api/shop') ||
        pathname.startsWith('/api/clans') ||
        pathname.startsWith('/api/achievements') ||
        pathname.startsWith('/api/trades') ||
        pathname.startsWith('/api/admin') ||
        pathname.startsWith('/api/chat/send') ||
        (pathname.startsWith('/api/market/') && req.method === 'POST');

      if (isProtected && !session) {
        return sendJson(res, 401, { error: 'يرجى تسجيل الدخول بحساب ديسكورد أولاً.' });
      }

      // Profile / Me
      // --- STRICT ADMIN-ONLY API (verified against ADMIN_USER_IDS) ---
      if (pathname.startsWith('/api/admin')) {
        if (!isAdminUser(session.uid)) {
          return sendJson(res, 403, { error: 'هذا القسم مخصص للإدارة فقط.' });
        }
        if (pathname === '/api/admin/overview' && req.method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            stats: {
              cards: loader?.cards?.size || 0,
              packs: loader?.packs?.size || 0,
              webMatches: webMatches.size,
              discordMatches: bridge.activeMatches?.size || 0,
              pvpLobbies: pvpLobbies.size,
              pendingTrades: svcs.trades?.pending?.size || 0,
              chatMessages: (bridge.chatBuffer || localChatBuffer).length,
              sseClients: sseClients.size,
              uptimeSec: Math.floor(process.uptime()),
            },
          });
        }
        if (pathname === '/api/admin/give' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const targetId = String(body.userId || '').trim();
          const cookies = Math.max(0, Math.floor(Number(body.cookies) || 0));
          const shards = Math.max(0, Math.floor(Number(body.shards) || 0));
          const cardId = String(body.cardId || '').trim();
          if (!targetId) return sendJson(res, 400, { error: 'أدخل معرف اللاعب (Discord User ID).' });
          if (db.ensurePlayer) db.ensurePlayer(targetId);
          if (cookies > 0 && db.addCookies) db.addCookies(targetId, cookies, 'admin_web_grant');
          if (shards > 0 && db.addShards) db.addShards(targetId, shards, 'admin_web_grant');
          let grantedCard = null;
          if (cardId) {
            const def = loader?.cards?.get(cardId)
              || [...(loader?.cards?.values() || [])].find((c) => c.name.toLowerCase() === cardId.toLowerCase());
            if (!def) return sendJson(res, 404, { error: `البطاقة «${cardId}» غير موجودة.` });
            if (db.addCardInstance) {
              db.addCardInstance(targetId, def.id, 'admin_web_grant');
              grantedCard = def.name;
            }
          }
          if (db.syncPlayerFile) db.syncPlayerFile(targetId);
          return sendJson(res, 200, { ok: true, targetId, cookies, shards, grantedCard });
        }
        if (pathname === '/api/admin/announce' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim().slice(0, 400);
          if (!text) return sendJson(res, 400, { error: 'اكتب نص الإعلان أولاً.' });
          const msg = {
            id: `adm_${Date.now().toString(36)}`,
            authorId: session.uid,
            authorName: `[إدارة] ${session.username}`,
            avatar: session.avatar || null,
            text,
            source: 'web',
            ts: Date.now(),
          };
          if (bridge.pushChat) bridge.pushChat(msg);
          else localChatBuffer.push(msg);
          broadcastEvent('chat', { matchId: null });
          if (bridge.sendChatToDiscord) {
            await bridge.sendChatToDiscord({ username: `[إدارة] ${session.username}`, text }).catch(() => {});
          }
          return sendJson(res, 200, { ok: true, message: msg });
        }
        if (pathname === '/api/admin/clear-chat' && req.method === 'POST') {
          if (Array.isArray(bridge.chatBuffer)) bridge.chatBuffer.length = 0;
          localChatBuffer.length = 0;
          broadcastEvent('chat', { matchId: null });
          return sendJson(res, 200, { ok: true });
        }
        if (pathname === '/api/admin/reload' && req.method === 'POST') {
          if (loader?.loadAll) {
            loader.loadAll();
            cardImageCache.clear();
            return sendJson(res, 200, { ok: true, cards: loader.cards.size, packs: loader.packs.size });
          }
          return sendJson(res, 400, { error: 'إعادة التحميل غير مدعومة في هذا المحمّل.' });
        }
        if (pathname === '/api/admin/player' && req.method === 'GET') {
          const uid = String(url.searchParams.get('uid') || '').trim();
          if (!uid) return sendJson(res, 400, { error: 'أدخل معرف اللاعب.' });
          const p = db.getPlayer ? db.getPlayer(uid) : null;
          if (!p) return sendJson(res, 404, { error: 'اللاعب غير مسجل في قاعدة البيانات.' });
          const cards = db.getPlayerCards ? (db.getPlayerCards(uid) || []) : [];
          const u = resolveUser(uid);
          return sendJson(res, 200, {
            ok: true,
            player: {
              id: uid,
              username: u.username,
              cookies: p.cookies || 0,
              shards: p.shards || 0,
              wins: p.wins || 0,
              losses: p.losses || 0,
              towerBest: p.tower_best || 1,
              cardsCount: cards.length,
            },
          });
        }
        if (pathname === '/api/admin/take' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const targetId = String(body.userId || '').trim();
          const cookies = Math.max(0, Math.floor(Number(body.cookies) || 0));
          const shards = Math.max(0, Math.floor(Number(body.shards) || 0));
          if (!targetId) return sendJson(res, 400, { error: 'أدخل معرف اللاعب.' });
          const p = db.getPlayer ? db.getPlayer(targetId) : null;
          if (!p) return sendJson(res, 404, { error: 'اللاعب غير موجود.' });
          if (cookies > 0 && db.addCookies) db.addCookies(targetId, -Math.min(cookies, p.cookies || 0), 'admin_web_deduct');
          if (shards > 0 && db.addShards) db.addShards(targetId, -Math.min(shards, p.shards || 0), 'admin_web_deduct');
          if (db.syncPlayerFile) db.syncPlayerFile(targetId);
          return sendJson(res, 200, { ok: true, targetId });
        }
        if (pathname === '/api/admin/set-tower' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const targetId = String(body.userId || '').trim();
          const floor = Math.max(1, Math.min(999, Math.floor(Number(body.floor) || 1)));
          if (!targetId) return sendJson(res, 400, { error: 'أدخل معرف اللاعب.' });
          if (db.ensurePlayer) db.ensurePlayer(targetId);
          if (db.setTowerFloor) db.setTowerFloor(targetId, floor);
          else if (db.db?.prepare) {
            try { db.db.prepare('UPDATE players SET tower_best = ? WHERE user_id = ?').run(floor, targetId); } catch {}
          }
          if (db.syncPlayerFile) db.syncPlayerFile(targetId);
          return sendJson(res, 200, { ok: true, targetId, floor });
        }
        if (pathname === '/api/admin/matches' && req.method === 'GET') {
          const matches = [];
          for (const [id, m] of webMatches.entries()) {
            const s = m?.engine?.state;
            if (!s) continue;
            matches.push({ matchId: id, source: 'web', round: s.round || 1, status: s.status, mode: s.isPve ? 'PvE' : 'PvP' });
          }
          if (bridge.activeMatches) {
            for (const [id, m] of bridge.activeMatches.entries()) {
              if (webMatches.has(id)) continue;
              const s = m?.engine?.state;
              if (!s) continue;
              matches.push({ matchId: id, source: 'discord', round: s.round || 1, status: s.status, mode: s.isPve ? 'PvE' : 'PvP' });
            }
          }
          const lobbies = [...pvpLobbies.values()].map((l) => ({ code: l.code, hostName: l.hostName, hostId: l.hostId }));
          return sendJson(res, 200, { ok: true, matches, lobbies });
        }
        if (pathname === '/api/admin/end-match' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const matchId = String(body.matchId || '').trim();
          const code = String(body.code || '').trim().toUpperCase();
          if (code && pvpLobbies.has(code)) {
            pvpLobbies.delete(code);
            return sendJson(res, 200, { ok: true, removedLobby: code });
          }
          if (matchId) {
            const m = webMatches.get(matchId);
            if (m?.engine?.state) {
              m.engine.state.status = 'finished';
              for (const pid of (m.engine.state.order || [])) {
                if (userMatchMap.get(pid) === matchId) userMatchMap.delete(pid);
              }
            }
            webMatches.delete(matchId);
            if (bridge.activeMatches?.has(matchId)) {
              const dm = bridge.activeMatches.get(matchId);
              for (const pid of (dm?.engine?.state?.order || [])) {
                if (bridge.playerMatchMap?.get(pid) === matchId) bridge.playerMatchMap.delete(pid);
              }
              bridge.activeMatches.delete(matchId);
            }
            broadcastEvent('battle', { matchId });
            return sendJson(res, 200, { ok: true, endedMatch: matchId });
          }
          return sendJson(res, 400, { error: 'حدد matchId أو كود الغرفة.' });
        }
        return sendJson(res, 404, { error: 'مسار الإدارة غير موجود.' });
      }

      if (pathname === '/api/matches/history' && req.method === 'GET') {
        const items = getMatchHistory(session.uid, 20);
        return sendJson(res, 200, { ok: true, items });
      }

            if (pathname === '/api/me') {
        const p = db.ensurePlayer(session.uid);
        const owned = db.getPlayerCards(session.uid) || [];
        const unique = new Set(owned.map((r) => r.card_id));
        const totalNonLimited = [...loader.cards.values()].filter((c) => c.availability?.maxServerSupply == null).length;
        const uniqueNonLimited = [...unique].filter((cid) => loader.cards.get(cid)?.availability?.maxServerSupply == null).length;
        const tEval = getTitleEvaluation(titles, session.uid, svcs);
        const activeTitle = tEval.active || null;
        const cdHours = loader.config?.economy?.dailyCooldownHours || 20;
        const lastDaily = dailyCooldowns ? (dailyCooldowns.get(session.uid) || 0) : 0;
        const dailyReadyInMs = Math.max(0, lastDaily + cdHours * 3600 * 1000 - Date.now());
        const winStreak = svcs.progression?.getWinStreak ? svcs.progression.getWinStreak(session.uid) : { current: 0, best: 0 };
        const dailyStreak = svcs.progression?.getDailyStreak ? svcs.progression.getDailyStreak(session.uid) : { current: 0 };
        return sendJson(res, 200, {
          user: { id: session.uid, username: session.username, avatar: session.avatar, isAdmin: isAdminUser(session.uid) },
          stats: {
            cookies: p.cookies || 0,
            shards: p.shards || 0,
            wins: p.wins || 0,
            losses: p.losses || 0,
            towerFloor: Math.max(1, Number(p.tower_floor) || 1),
            towerBest: Math.max(1, Number(p.tower_best) || 1),
            winStreak: winStreak.current || 0,
            bestWinStreak: winStreak.best || 0,
            dailyStreak: dailyStreak.current || 0,
            totalCopies: owned.length,
            uniqueNonLimited,
            totalNonLimited,
            completionPct: totalNonLimited > 0 ? Math.round((uniqueNonLimited / totalNonLimited) * 100) : 0,
            selectedTitle: activeTitle ? activeTitle.name : null,
            selectedTitleId: activeTitle ? activeTitle.id : null,
            unlockedTitlesCount: (tEval.unlocked || []).length,
            totalTitlesCount: tEval.total || 0,
            selectedBg: p.selected_bg || 'default',
            selectedBgUrl: getSelectedBgUrl(session.uid, svcs),
            dailyReadyInMs,
            dailyReward: loader.config?.economy?.dailyReward || 250,
          },
        });
      }

      // Daily Reward
      if (pathname === '/api/daily' && req.method === 'POST') {
        db.ensurePlayer(session.uid);
        const cdHours = loader.config?.economy?.dailyCooldownHours || 20;
        const reward = loader.config?.economy?.dailyReward || 250;
        const last = dailyCooldowns ? (dailyCooldowns.get(session.uid) || 0) : 0;
        const rem = last + cdHours * 3600 * 1000 - Date.now();
        if (rem > 0) {
          return sendJson(res, 400, { error: `يمكنك استلام المكافأة بعد ${Math.ceil(rem / 60000)} دقيقة.` });
        }
        if (dailyCooldowns) dailyCooldowns.set(session.uid, Date.now());
        let streakBonus = 0;
        let streakNow = 0;
        if (svcs.progression?.claimDailyStreak) {
          try {
            const st = svcs.progression.claimDailyStreak(session.uid);
            streakNow = st.streak || st.current || 0;
            streakBonus = st.bonus || 0;
          } catch {}
        }
        const total = reward + streakBonus;
        db.addCookies(session.uid, total, 'daily_reward_app');
        db.syncPlayerFile(session.uid);
        const p = db.getPlayer(session.uid);
        return sendJson(res, 200, { ok: true, reward: total, baseReward: reward, streakBonus, streak: streakNow, cookies: p.cookies });
      }

      // Lucky Box
      if (pathname === '/api/box/open' && req.method === 'POST') {
        if (!svcs.progression?.openLuckyBox) return sendJson(res, 503, { error: 'خدمة صندوق الحظ غير متاحة حالياً.' });
        try {
          const perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
          const resBox = svcs.progression.openLuckyBox(session.uid, db, loader, perks);
          db.syncPlayerFile(session.uid);
          if (!resBox.ok) return sendJson(res, 400, { error: resBox.error || 'تعذر فتح الصندوق.' });
          return sendJson(res, 200, { ...resBox, cookies: db.getPlayer(session.uid).cookies, shards: db.getPlayer(session.uid).shards });
        } catch (err) {
          return sendJson(res, 400, { error: err.message || 'تعذر فتح الصندوق.' });
        }
      }

      // Tower Status
      if (pathname === '/api/tower') {
        const p = db.ensurePlayer(session.uid);
        const floor = Math.max(1, Number(p.tower_floor) || 1);
        const best = Math.max(1, Number(p.tower_best) || 1);
        const cGain = 250 + floor * 150 + (floor % 5 === 0 ? 500 : 0);
        const sGain = 20 + floor * 15 + (floor % 5 === 0 ? 100 : 0);
        return sendJson(res, 200, {
          floor,
          best,
          bossFloor: floor % 5 === 0,
          rewardCookies: cGain,
          rewardShards: sGain,
          botExtraHp: Math.min(35, (floor - 1) * 3),
        });
      }

      // --- Battle System (Bot, Tower, PvP Room) ---
      if (pathname === '/api/battle/state' && req.method === 'GET') {
        const matchObj = findUserMatchObj(session.uid);
        if (!matchObj) return sendJson(res, 200, { active: false, waitingLobby: [...pvpLobbies.values()].find((l) => l.hostId === session.uid) || null });
        return sendJson(res, 200, serializeMatchForPlayer(matchObj, session.uid, loader, svcs));
      }

      if (pathname === '/api/battle/start/bot' && req.method === 'POST') {
        const existingId = userMatchMap.get(session.uid);
        const existing = existingId ? webMatches.get(existingId) : null;
        if (existing && existing.engine.state.status === 'active') {
          return sendJson(res, 200, serializeMatchForPlayer(existing, session.uid, loader, svcs));
        }
        const myDeck = ensurePlayableDeck(session.uid, svcs);
        if (!myDeck) return sendJson(res, 400, { error: 'ليس لديك مجموعة مفعلة ولا بطاقات كافية لإنشاء مجموعة تلقائية.' });
        const allCards = [...loader.cards.values()];
        const botCards = [];
        for (let i = 0; i < 15; i++) {
          const pick = allCards[Math.floor(Math.random() * allCards.length)];
          botCards.push({ cardId: pick.id });
        }
        const p1Perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        const p1Cards = svcs.extra?.applyMasteryToDeck ? svcs.extra.applyMasteryToDeck(session.uid, myDeck.cards, loader) : myDeck.cards;
        const engine = BattleEngine.createMatch(loader, {
          player1: { id: session.uid, name: session.username, cards: p1Cards, leaderInstanceId: myDeck.leaderInstanceId, extraClockSeconds: p1Perks.extraClockSeconds || 0, extraStartHp: p1Perks.extraStartHp || 0 },
          player2: { id: 'BOT', name: 'CCG Bot', cards: botCards },
          isPve: true,
        });
        const matchObj = { engine, rewarded: false, rewardByUser: {} };
        webMatches.set(engine.state.matchId, matchObj);
        userMatchMap.set(session.uid, engine.state.matchId);
        if (engine.state.activePlayerId === 'BOT') {
          BotAI.playTurn(engine, 'BOT');
          finalizeMatchIfEnded(matchObj, loader, svcs, titles);
        }
        return sendJson(res, 200, serializeMatchForPlayer(matchObj, session.uid, loader, svcs));
      }

      if (pathname === '/api/battle/start/tower' && req.method === 'POST') {
        const existingId = userMatchMap.get(session.uid);
        const existing = existingId ? webMatches.get(existingId) : null;
        if (existing && existing.engine.state.status === 'active') {
          return sendJson(res, 200, serializeMatchForPlayer(existing, session.uid, loader, svcs));
        }
        const myDeck = ensurePlayableDeck(session.uid, svcs);
        if (!myDeck) return sendJson(res, 400, { error: 'ليس لديك مجموعة مفعلة ولا بطاقات كافية.' });
        const p = db.ensurePlayer(session.uid);
        const floor = Math.max(1, Number(p.tower_floor) || 1);
        const allCards = [...loader.cards.values()];
        const pool = floor <= 2
          ? allCards.filter((c) => ['F', 'E', 'D', 'C', 'B'].includes(c.rank))
          : floor <= 5
          ? allCards.filter((c) => ['C', 'B', 'A', 'S'].includes(c.rank))
          : allCards.filter((c) => ['A', 'S', 'SS', 'SSS'].includes(c.rank));
        const usePool = pool.length >= 10 ? pool : allCards;
        const botCards = [];
        for (let i = 0; i < Math.min(18, 10 + floor); i++) {
          const pick = usePool[Math.floor(Math.random() * usePool.length)];
          botCards.push({ cardId: pick.id });
        }
        const p1Perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        const p1Cards = svcs.extra?.applyMasteryToDeck ? svcs.extra.applyMasteryToDeck(session.uid, myDeck.cards, loader) : myDeck.cards;
        const engine = BattleEngine.createMatch(loader, {
          player1: { id: session.uid, name: session.username, cards: p1Cards, leaderInstanceId: myDeck.leaderInstanceId, extraClockSeconds: p1Perks.extraClockSeconds || 0, extraStartHp: p1Perks.extraStartHp || 0 },
          player2: { id: 'BOT', name: `حارس الطابق ${floor}`, cards: botCards, extraStartHp: Math.min(35, (floor - 1) * 3) },
          isPve: true,
        });
        engine.state.towerFloor = floor;
        const matchObj = { engine, rewarded: false, rewardByUser: {} };
        webMatches.set(engine.state.matchId, matchObj);
        userMatchMap.set(session.uid, engine.state.matchId);
        if (engine.state.activePlayerId === 'BOT') {
          BotAI.playTurn(engine, 'BOT');
          finalizeMatchIfEnded(matchObj, loader, svcs, titles);
        }
        return sendJson(res, 200, serializeMatchForPlayer(matchObj, session.uid, loader, svcs));
      }

      if (pathname === '/api/battle/pvp/my-lobby' && req.method === 'GET') {
        for (const v of pvpLobbies.values()) {
          if (String(v.hostId) === String(session.uid)) {
            return sendJson(res, 200, { ok: true, active: true, code: v.code, lobby: v });
          }
        }
        return sendJson(res, 200, { ok: true, active: false, code: null });
      }

      if (pathname === '/api/battle/pvp/cancel' && req.method === 'POST') {
        let removed = 0;
        for (const [k, v] of pvpLobbies.entries()) {
          if (String(v.hostId) === String(session.uid)) {
            pvpLobbies.delete(k);
            removed += 1;
          }
        }
        return sendJson(res, 200, { ok: true, removed });
      }

            if (pathname === '/api/battle/pvp/create' && req.method === 'POST') {
        const myDeck = ensurePlayableDeck(session.uid, svcs);
        if (!myDeck) return sendJson(res, 400, { error: 'ليس لديك مجموعة مفعلة.' });
        // Remove old lobby owned by this user
        for (const [k, v] of pvpLobbies.entries()) {
          if (v.hostId === session.uid) pvpLobbies.delete(k);
        }
        const code = crypto.randomBytes(3).toString('hex').toUpperCase();
        const lobby = { code, hostId: session.uid, hostName: session.username, createdAt: Date.now() };
        pvpLobbies.set(code, lobby);
        return sendJson(res, 200, { ok: true, code, lobby });
      }

      if (pathname === '/api/battle/pvp/join' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const code = String(body.code || '').trim().toUpperCase();
        const lobby = pvpLobbies.get(code);
        if (!lobby) return sendJson(res, 404, { error: 'كود الغرفة غير موجود أو انتهت صلاحيته.' });
        if (lobby.hostId === session.uid) return sendJson(res, 400, { error: 'لا يمكنك الانضمام لغرفتك الخاصة.' });
        const d1 = ensurePlayableDeck(lobby.hostId, svcs);
        const d2 = ensurePlayableDeck(session.uid, svcs);
        if (!d1 || !d2) return sendJson(res, 400, { error: 'أحد اللاعبين لا يملك مجموعة مفعلة.' });
        pvpLobbies.delete(code);
        const p1Perks = titles?.getPlayerPerks ? titles.getPlayerPerks(lobby.hostId, db, svcs.progression) : {};
        const p2Perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        const c1 = svcs.extra?.applyMasteryToDeck ? svcs.extra.applyMasteryToDeck(lobby.hostId, d1.cards, loader) : d1.cards;
        const c2 = svcs.extra?.applyMasteryToDeck ? svcs.extra.applyMasteryToDeck(session.uid, d2.cards, loader) : d2.cards;
        const engine = BattleEngine.createMatch(loader, {
          player1: { id: lobby.hostId, name: lobby.hostName, cards: c1, leaderInstanceId: d1.leaderInstanceId, extraClockSeconds: p1Perks.extraClockSeconds || 0, extraStartHp: p1Perks.extraStartHp || 0 },
          player2: { id: session.uid, name: session.username, cards: c2, leaderInstanceId: d2.leaderInstanceId, extraClockSeconds: p2Perks.extraClockSeconds || 0, extraStartHp: p2Perks.extraStartHp || 0 },
          isPve: false,
        });
        const matchObj = { engine, rewarded: false, rewardByUser: {} };
        webMatches.set(engine.state.matchId, matchObj);
        userMatchMap.set(lobby.hostId, engine.state.matchId);
        userMatchMap.set(session.uid, engine.state.matchId);
        if (bridge.onWebMatchStart) bridge.onWebMatchStart(engine).catch(() => {});
        return sendJson(res, 200, serializeMatchForPlayer(matchObj, session.uid, loader, svcs));
      }

      if (pathname === '/api/battle/action' && req.method === 'POST') {
        const matchObj = findUserMatchObj(session.uid);
        if (!matchObj) return sendJson(res, 404, { error: 'لا توجد مباراة نشطة.' });
        const { engine } = matchObj;
        const body = await readJsonBody(req);
        const action = String(body.action || '');

        if (action === 'clear') {
          userMatchMap.delete(session.uid);
          if (bridge.playerMatchMap?.get(session.uid) === engine.state.matchId && engine.state.status === 'finished') {
            bridge.playerMatchMap.delete(session.uid);
          }
          return sendJson(res, 200, { active: false });
        }

        if (engine.state.status !== 'active') {
          finalizeMatchIfEnded(matchObj, loader, svcs, titles);
          return sendJson(res, 200, serializeMatchForPlayer(matchObj, session.uid, loader, svcs));
        }

        let r = { ok: true };
        let isForfeit = false;
        if (action === 'forfeit') {
          isForfeit = true;
          r = engine.forfeit(session.uid);
        } else if (String(engine.state.activePlayerId) !== String(session.uid)) {
          return sendJson(res, 400, { error: 'ليس دورك الآن.' });
        } else if (action === 'play') {
          r = engine.playCard(session.uid, String(body.cardUid || ''), body.row === 'back' ? 'back' : 'front');
        } else if (action === 'attackStart') {
          const attackerUid = String(body.attackerUid || '');
          const targetId = String(body.targetUid || 'PLAYER');
          const mg = createWebMiniGame(engine, loader, session.uid, attackerUid, targetId);
          return sendJson(res, 200, {
            ok: true,
            miniGame: {
              mgId: mg.mgId,
              targetWord: mg.targetWord,
              winCount: mg.winCount,
              timeSec: mg.timeSec,
              missStreak: mg.missStreak,
              expiresAt: mg.expiresAt,
              words: mg.items.map((it) => it.word),
            },
          });
        } else if (action === 'attackResolve') {
          const mgId = String(body.mgId || '');
          const btnIdx = Number(body.btnIdx);
          const mg = webMiniGames.get(mgId);
          if (!mg || mg.userId !== String(session.uid)) {
            return sendJson(res, 400, { error: 'انتهى تحدي الهجوم بالفعل.' });
          }
          webMiniGames.delete(mgId);
          const inTime = Date.now() <= mg.expiresAt;
          const picked = Number.isInteger(btnIdx) ? mg.items[btnIdx] : null;
          const success = Boolean(inTime && picked && picked.win);
          r = engine.attack(session.uid, mg.attackerUid, mg.targetId, { miniGameSuccess: success });
          if (r && r.ok === false) return sendJson(res, 400, { error: r.error || 'تعذر تنفيذ الهجوم.' });
          if (engine.state.status === 'active' && engine.state.isPve && String(engine.state.activePlayerId) === 'BOT') {
            BotAI.playTurn(engine, 'BOT');
          }
          finalizeMatchIfEnded(matchObj, loader, svcs, titles, false);
          return sendJson(res, 200, {
            ...serializeMatchForPlayer(matchObj, session.uid, loader, svcs),
            attackOutcome: success ? 'hit' : 'miss',
            inTime,
          });
        } else if (action === 'attack') {
          r = engine.attack(session.uid, String(body.attackerUid || ''), String(body.targetUid || 'PLAYER'), { miniGameSuccess: true });
        } else if (action === 'move') {
          r = engine.moveMonsterRow(session.uid, String(body.monsterUid || ''));
        } else if (action === 'sacrifice') {
          r = engine.sacrificeMonster(session.uid, String(body.monsterUid || ''));
        } else if (action === 'endTurn') {
          r = engine.endTurn(session.uid);
        } else {
          return sendJson(res, 400, { error: 'إجراء غير معروف.' });
        }

        if (r && r.ok === false) {
          return sendJson(res, 400, { error: r.error || r.reason || 'لا يمكن تنفيذ هذا الإجراء الآن.' });
        }

        // If PvE/Tower and it's now BOT's turn, run AI automatically
        if (engine.state.status === 'active' && engine.state.isPve && String(engine.state.activePlayerId) === 'BOT') {
          BotAI.playTurn(engine, 'BOT');
        }

        finalizeMatchIfEnded(matchObj, loader, svcs, titles, isForfeit);
        broadcastEvent('battle', { matchId: engine.state.matchId });
        if (!engine.state.isPve && bridge.onWebMatchUpdate) bridge.onWebMatchUpdate(engine).catch(() => {});
        return sendJson(res, 200, serializeMatchForPlayer(matchObj, session.uid, loader, svcs));
      }

      // --- Quests ---
      if (pathname === '/api/quests' && req.method === 'GET') {
        const list = svcs.quests?.getQuestStatusList ? svcs.quests.getQuestStatusList(session.uid) : [];
        return sendJson(res, 200, { quests: list });
      }
      if (pathname === '/api/quests/claim' && req.method === 'POST') {
        if (!svcs.quests?.claimCompleted) return sendJson(res, 503, { error: 'خدمة المهام غير متاحة.' });
        const result = svcs.quests.claimCompleted(session.uid);
        db.syncPlayerFile(session.uid);
        const p = db.getPlayer(session.uid);
        return sendJson(res, 200, { ...result, cookies: p.cookies, shards: p.shards });
      }

      // --- Backgrounds ---
      if (pathname === '/api/backgrounds' && req.method === 'GET') {
        if (!svcs.backgrounds) return sendJson(res, 200, { backgrounds: [], selected: 'default' });
        const selected = svcs.backgrounds.getSelectedBgId(session.uid);
        const list = svcs.backgrounds.getAll().map((b) => {
          const st = svcs.backgrounds.getUnlockStatus(session.uid, b);
          return {
            id: b.id,
            name: b.name || b.id,
            description: b.description || '',
            price: b.price || 0,
            unlocked: Boolean(st.unlocked),
            reason: st.reason || '',
            selected: b.id === selected,
            url: getBgUrl(b),
          };
        });
        return sendJson(res, 200, { backgrounds: list, selected });
      }
      if (pathname === '/api/backgrounds/buy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resBuy = svcs.backgrounds.buyBackground(session.uid, String(body.bgId || ''));
        db.syncPlayerFile(session.uid);
        return sendJson(res, resBuy.ok ? 200 : 400, { ...resBuy, cookies: db.getPlayer(session.uid).cookies });
      }
      if (pathname === '/api/backgrounds/select' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resSel = svcs.backgrounds.selectBackground(session.uid, String(body.bgId || 'default'));
        db.syncPlayerFile(session.uid);
        return sendJson(res, resSel.ok ? 200 : 400, resSel);
      }

      // --- Mastery & Synergy & Pity ---
      if (pathname === '/api/mastery' && req.method === 'GET') {
        const all = svcs.extra?.getAllUserMastery ? svcs.extra.getAllUserMastery(session.uid) : {};
        return sendJson(res, 200, { mastery: all });
      }
      if (pathname === '/api/mastery/upgrade' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resUp = svcs.extra.upgradeCardMastery(session.uid, String(body.cardId || ''), db, loader);
        db.syncPlayerFile(session.uid);
        return sendJson(res, resUp.ok ? 200 : 400, resUp);
      }
      if (pathname === '/api/synergy' && req.method === 'GET') {
        const resSyn = svcs.extra?.evaluateFamilySynergy ? svcs.extra.evaluateFamilySynergy(session.uid, db, loader) : null;
        return sendJson(res, 200, { synergy: resSyn });
      }
      if (pathname === '/api/pity' && req.method === 'GET') {
        const pityMap = db.getPlayerPityMap ? (db.getPlayerPityMap(session.uid) || {}) : {};
        const items = [...loader.packs.values()]
          .filter((pk) => pk.pity?.hard)
          .map((pk) => ({
            packId: pk.id,
            name: pk.name || pk.id,
            targetRank: pk.pity.targetRank || 'S',
            current: typeof pityMap[pk.id] === 'object' && pityMap[pk.id] !== null
              ? (Number(pityMap[pk.id].counter) || 0)
              : (Number(pityMap[pk.id]) || 0),
            soft: Number(pk.pity.soft) || 0,
            hard: Number(pk.pity.hard) || 0,
          }));
        return sendJson(res, 200, { pity: items });
      }

      // --- Auctions ---
      if (pathname === '/api/auctions/create' && req.method === 'POST') {
        if (!svcs.auctions?.createAuction) return sendJson(res, 503, { error: 'خدمة المزادات غير متاحة.' });
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const startPrice = Math.max(50, Math.floor(Number(body.startPrice) || 100));
        const minutes = Math.max(2, Math.min(60, Math.floor(Number(body.minutes) || 5)));
        const r = svcs.auctions.createAuction({
          sellerId: session.uid,
          sellerName: session.username,
          cardQuery: cardId,
          startPrice,
          minutes,
        });
        if (r.ok && bridge.notifier?.notifyCardAvailable) {
          const aucCard = loader.cards.get(cardId) || (r.auction?.cardId ? loader.cards.get(r.auction.cardId) : null);
          if (aucCard) {
            bridge.notifier.notifyCardAvailable({
              source: 'auction',
              card: aucCard,
              price: startPrice,
              sellerName: session.username,
              excludeUserId: session.uid,
              dedupeKey: `auction:${r.auctionId || r.auction?.auctionId || aucCard.id}:${Date.now()}`,
            }).catch(() => {});
          }
        }
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/auctions/bid' && req.method === 'POST') {
        if (!svcs.auctions?.placeBid) return sendJson(res, 503, { error: 'خدمة المزادات غير متاحة.' });
        const body = await readJsonBody(req);
        const auctionId = String(body.auctionId || '').trim();
        const inc = Math.max(10, Math.floor(Number(body.increment) || 50));
        const r = svcs.auctions.placeBid(auctionId, session.uid, session.username, inc);
        if (r.ok) db.syncPlayerFile(session.uid);
        return sendJson(res, r.ok ? 200 : 400, { ...r, cookies: db.getPlayer(session.uid).cookies });
      }

      // --- Card Fuse & Lock ---
      if (pathname === '/api/cards/fuse' && req.method === 'POST') {
        if (!svcs.fusion?.fuseCards) return sendJson(res, 503, { error: 'خدمة الدمج غير متاحة.' });
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const r = svcs.fusion.fuseCards(session.uid, cardId);
        if (r.ok) db.syncPlayerFile(session.uid);
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/cards/lock' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const lock = Boolean(body.lock);
        const owned = (db.getPlayerCards(session.uid) || []).filter((r) => r.card_id === cardId);
        if (!owned.length) return sendJson(res, 404, { error: 'لا تملك هذه البطاقة.' });
        const target = owned.find((r) => Boolean(r.is_locked) !== lock) || owned[0];
        db.setCardLocked(target.instance_id, lock);
        return sendJson(res, 200, { ok: true, locked: lock });
      }

      // --- Card Guessing Mini-Game ---
      if (pathname === '/api/guess/start' && req.method === 'POST') {
        const rem = svcs.progression?.getGuessRemainingToday ? svcs.progression.getGuessRemainingToday(session.uid) : 5;
        if (rem <= 0) return sendJson(res, 400, { error: 'أنهيت محاولات التخمين لليوم! عد غداً.' });
        const pool = [...loader.cards.values()];
        if (pool.length < 4) return sendJson(res, 400, { error: 'لا توجد بطاقات كافية.' });
        const pick = pool[Math.floor(Math.random() * pool.length)];
        const decoys = [];
        while (decoys.length < 3) {
          const d = pool[Math.floor(Math.random() * pool.length)];
          if (d.id !== pick.id && !decoys.some((x) => x.id === d.id)) decoys.push(d);
        }
        const options = [pick, ...decoys].map((c) => ({ id: c.id, name: c.name }));
        for (let i = options.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [options[i], options[j]] = [options[j], options[i]];
        }
        const perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        const sec = 15 + (perks.guessExtraSeconds || 0);
        const reward = 80;
        webGuesses.set(session.uid, { cardId: pick.id, name: pick.name, reward, expiresAt: Date.now() + sec * 1000 });
        return sendJson(res, 200, {
          ok: true,
          remaining: rem,
          artUrl: buildArtUrl(loader, pick.id),
          hint: `التصنيف: ${pick.rank} · العائلة: ${pick.familyLabel || pick.family || 'عامة'} · التكلفة: ${pick.cost}`,
          options,
          timeSec: sec,
          reward,
        });
      }

      if (pathname === '/api/guess/answer' && req.method === 'POST') {
        const g = webGuesses.get(session.uid);
        if (!g) return sendJson(res, 400, { error: 'لا توجد جولة تخمين نشطة.' });
        webGuesses.delete(session.uid);
        const body = await readJsonBody(req);
        const inTime = Date.now() <= g.expiresAt;
        const correct = inTime && String(body.cardId || '') === g.cardId;
        let gained = 0;
        if (correct) {
          gained = g.reward;
          db.addCookies(session.uid, gained, 'guess_win_app');
          if (svcs.progression?.addGuessReward) {
            try { svcs.progression.addGuessReward(session.uid, gained); } catch {}
          }
          db.syncPlayerFile(session.uid);
        }
        return sendJson(res, 200, {
          ok: true,
          correct,
          inTime,
          answerName: g.name,
          gained,
          cookies: db.getPlayer(session.uid).cookies,
        });
      }

      // --- Weekly Leaderboard Reward ---
      if (pathname === '/api/leaderboard/claim-weekly' && req.method === 'POST') {
        if (!svcs.progression?.claimWeeklyLeaderboardReward) return sendJson(res, 503, { error: 'غير متاح.' });
        const perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        const r = svcs.progression.claimWeeklyLeaderboardReward(session.uid, db, loader, titles, perks);
        if (r.ok) db.syncPlayerFile(session.uid);
        return sendJson(res, r.ok ? 200 : 400, { ...r, cookies: db.getPlayer(session.uid).cookies });
      }

      // --- Rotating Bot Shop (/shop) ---
      if (pathname === '/api/shop' && req.method === 'GET') {
        const shopData = smartMod.getCurrentShopItems ? smartMod.getCurrentShopItems(loader, svcs.extra) : { windowId: 0, remainingMin: 0, items: [] };
        const itemsList = Array.isArray(shopData.items) ? shopData.items : [];
        const items = itemsList.map((it) => {
          const card = it.card || it;
          const bought = svcs.extra && smartMod.hasBoughtShopCard
            ? smartMod.hasBoughtShopCard(svcs.extra, shopData.windowId, session.uid, card.id)
            : false;
          return {
            card: serializeCard(card),
            price: it.price || smartMod.SHOP_PRICE_BY_RANK?.[card.rank] || 100,
            bought: Boolean(bought),
          };
        });
        return sendJson(res, 200, {
          windowId: shopData.windowId,
          items,
          remainingMin: shopData.remainingMin || 0,
          nextRefreshMs: (shopData.remainingMin || 0) * 60000,
        });
      }

      if (pathname === '/api/shop/buy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const shopData = smartMod.getCurrentShopItems ? smartMod.getCurrentShopItems(loader, svcs.extra) : { windowId: 0, items: [] };
        const itemsList = Array.isArray(shopData.items) ? shopData.items : [];
        const found = itemsList.find((it) => (it.card?.id || it.id) === cardId);
        if (!found) return sendJson(res, 404, { error: 'هذه البطاقة غير موجودة في المتجر الدوري الحالي.' });
        if (svcs.extra && smartMod.hasBoughtShopCard && smartMod.hasBoughtShopCard(svcs.extra, shopData.windowId, session.uid, cardId)) {
          return sendJson(res, 400, { error: 'لقد اشتريت هذه البطاقة بالفعل في هذه الدورة.' });
        }
        const card = found.card || found;
        const price = found.price || smartMod.SHOP_PRICE_BY_RANK?.[card.rank] || 100;
        const p = db.ensurePlayer(session.uid);
        if ((p.cookies || 0) < price) return sendJson(res, 400, { error: `رصيدك غير كافٍ! تحتاج ${price} كوكيز.` });
        db.transaction(() => {
          db.addCookies(session.uid, -price, 'shop_buy_app', { cardId });
          db.grantCardInstance(session.uid, cardId, null, null, 'shop');
        });
        if (svcs.extra && smartMod.markBoughtShopCard) smartMod.markBoughtShopCard(svcs.extra, shopData.windowId, session.uid, cardId);
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true, card: serializeCard(card), price, cookies: db.getPlayer(session.uid).cookies });
      }

      // --- Clans (/clan) ---
      if (pathname === '/api/clans' && req.method === 'GET') {
        if (!svcs.extra) return sendJson(res, 200, { myClan: null, leaderboard: [], createCost: clansMod.CLAN_CREATE_COST });
        const myClan = clansMod.getUserClan(svcs.extra, session.uid);
        const lb = clansMod.getClanLeaderboard(svcs.extra) || [];
        return sendJson(res, 200, {
          createCost: clansMod.CLAN_CREATE_COST,
          maxMembers: clansMod.CLAN_MAX_MEMBERS,
          myClan: myClan ? { ...myClan, level: clansMod.getClanLevel(myClan) } : null,
          leaderboard: lb.map((c) => ({ ...c, level: clansMod.getClanLevel(c) })),
        });
      }

      if (pathname === '/api/clans/create' && req.method === 'POST') {
        if (!svcs.extra) return sendJson(res, 503, { error: 'خدمة الكلانات غير متاحة.' });
        const body = await readJsonBody(req);
        const r = clansMod.createClan(svcs.extra, db, session.uid, String(body.name || ''));
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/clans/join' && req.method === 'POST') {
        if (!svcs.extra) return sendJson(res, 503, { error: 'خدمة الكلانات غير متاحة.' });
        const body = await readJsonBody(req);
        const r = clansMod.joinClan(svcs.extra, session.uid, String(body.name || ''));
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/clans/leave' && req.method === 'POST') {
        if (!svcs.extra) return sendJson(res, 503, { error: 'خدمة الكلانات غير متاحة.' });
        const r = clansMod.leaveClan(svcs.extra, session.uid);
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/clans/claim' && req.method === 'POST') {
        if (!svcs.extra) return sendJson(res, 503, { error: 'خدمة الكلانات غير متاحة.' });
        const r = clansMod.claimWeeklyClanReward(svcs.extra, db, session.uid);
        if (r.ok) db.syncPlayerFile(session.uid);
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      // --- Achievements (/achievements) ---
      if (pathname === '/api/achievements' && req.method === 'GET') {
        if (!svcs.extra || !smartMod.evaluateAchievements) return sendJson(res, 200, { achievements: [], unlockedCount: 0, claimableCount: 0 });
        const list = smartMod.evaluateAchievements(session.uid, db, svcs.extra);
        return sendJson(res, 200, {
          achievements: list,
          unlockedCount: list.filter((a) => a.done).length,
          claimableCount: list.filter((a) => a.claimable).length,
        });
      }

      if (pathname === '/api/achievements/claim' && req.method === 'POST') {
        if (!svcs.extra || !smartMod.claimAchievements) return sendJson(res, 503, { error: 'خدمة الإنجازات غير متاحة.' });
        const r = smartMod.claimAchievements(session.uid, db, svcs.extra);
        return sendJson(res, 200, { ok: true, ...r, cookies: db.getPlayer(session.uid).cookies, shards: db.getPlayer(session.uid).shards });
      }

      // --- Trades (/trade) ---
      if (pathname === '/api/trades/propose' && req.method === 'POST') {
        if (!svcs.trades?.proposeTrade) return sendJson(res, 503, { error: 'خدمة المقايضات غير متاحة.' });
        const body = await readJsonBody(req);
        const r = svcs.trades.proposeTrade({
          fromUserId: session.uid,
          toUserId: String(body.toUserId || '').trim(),
          giveCardQuery: body.giveCardId ? String(body.giveCardId).trim() : null,
          giveCookies: Math.max(0, Math.floor(Number(body.giveCookies) || 0)),
          wantCardQuery: body.wantCardId ? String(body.wantCardId).trim() : null,
          wantCookies: Math.max(0, Math.floor(Number(body.wantCookies) || 0)),
        });
        if (r.ok) broadcastEvent('trade', { toUserId: String(body.toUserId || '') });
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/trades' && req.method === 'GET') {
        const ts = svcs.trades;
        if (!ts) return sendJson(res, 200, { incoming: [], outgoing: [] });
        if (ts._pruneExpired) ts._pruneExpired();
        const uid = String(session.uid);
        const incoming = [];
        const outgoing = [];
        for (const t of (ts.pending ? ts.pending.values() : [])) {
          const fromUser = resolveUser(t.fromUserId);
          const toUser = resolveUser(t.toUserId);
          const row = {
            id: t.id,
            fromUserId: t.fromUserId,
            fromName: fromUser.username,
            toUserId: t.toUserId,
            toName: toUser.username,
            giveCardName: t.giveCardName,
            giveCookies: t.giveCookies || 0,
            wantCardName: t.wantCardName,
            wantCookies: t.wantCookies || 0,
            expiresAt: t.expiresAt,
          };
          if (String(t.toUserId) === uid) incoming.push(row);
          else if (String(t.fromUserId) === uid) outgoing.push(row);
        }
        return sendJson(res, 200, { incoming, outgoing });
      }

      if (pathname === '/api/trades/respond' && req.method === 'POST') {
        if (!svcs.trades) return sendJson(res, 503, { error: 'خدمة المقايضات غير متاحة.' });
        const body = await readJsonBody(req);
        const tradeId = String(body.tradeId || '').trim();
        const action = String(body.action || '').trim();
        if (!tradeId) return sendJson(res, 400, { error: 'معرف المقايضة مفقود.' });
        const r = action === 'accept'
          ? svcs.trades.acceptTrade(tradeId, session.uid)
          : svcs.trades.declineTrade(tradeId, session.uid);
        if (r.ok) {
          broadcastEvent('trade', { toUserId: r.trade?.toUserId || '', fromUserId: r.trade?.fromUserId || '' });
        }
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      if (pathname === '/api/badges' && req.method === 'GET') {
        const uid = String(session.uid);
        let pendingTrades = 0;
        if (svcs.trades?.pending) {
          if (svcs.trades._pruneExpired) svcs.trades._pruneExpired();
          for (const t of svcs.trades.pending.values()) {
            if (String(t.toUserId) === uid) pendingTrades += 1;
          }
        }
        let claimableQuests = 0;
        try {
          if (svcs.quests?.getDailyQuests) {
            const qs = svcs.quests.getDailyQuests(uid) || [];
            claimableQuests = qs.filter((q) => q.completed && !q.claimed).length;
          }
        } catch {}
        let claimableTitles = 0;
        try {
          if (titles?.evaluatePlayerTitles) {
            const tv = titles.evaluatePlayerTitles(uid, db, svcs.progression);
            claimableTitles = (tv?.unlocked || []).filter((t) => !t.claimed).length;
          }
        } catch {}
        return sendJson(res, 200, { pendingTrades, claimableQuests, claimableTitles });
      }

      if (pathname === '/api/chat/send' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim().slice(0, 400);
        const matchId = body.matchId ? String(body.matchId).trim() : '';
        if (!text) return sendJson(res, 400, { error: 'اكتب رسالة أولاً.' });
        const msg = {
          id: `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          authorId: session.uid,
          authorName: session.username,
          avatar: session.avatar || null,
          text,
          source: 'web',
          matchId: matchId || null,
          ts: Date.now(),
        };
        if (matchId) {
          if (bridge.pushMatchChat) bridge.pushMatchChat(matchId, msg);
          else {
            if (!localMatchChatBuffers.has(matchId)) localMatchChatBuffers.set(matchId, []);
            const arr = localMatchChatBuffers.get(matchId);
            arr.push(msg);
            if (arr.length > 60) arr.splice(0, arr.length - 60);
          }
        } else {
          if (bridge.pushChat) bridge.pushChat(msg);
          else {
            localChatBuffer.push(msg);
            if (localChatBuffer.length > 80) localChatBuffer.splice(0, localChatBuffer.length - 80);
          }
        }
        let discordRes = { ok: false, configured: false, error: null, target: null };
        if (bridge.sendChatToDiscord) {
          try {
            const out = await bridge.sendChatToDiscord({ username: session.username, text, matchId: matchId || null });
            if (typeof out === 'boolean') {
              discordRes = { ok: out, configured: true, error: out ? null : 'فشل الإرسال لديسكورد', target: matchId ? 'thread' : 'channel' };
            } else if (out && typeof out === 'object') {
              discordRes = out;
            }
          } catch (e) {
            discordRes = { ok: false, configured: true, error: e.message, target: null };
          }
        }
        broadcastEvent('chat', { matchId: matchId || null });
        return sendJson(res, 200, {
          ok: true,
          message: msg,
          discordSent: Boolean(discordRes.ok),
          discordTarget: discordRes.target || null,
          discordError: discordRes.error || null,
          channelConfigured: Boolean(discordRes.configured),
        });
      }

      // --- Packs ---
      if (pathname === '/api/packs' && req.method === 'GET') {
        const pityMap = db.getPlayerPityMap ? (db.getPlayerPityMap(session.uid) || {}) : {};
        const perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        const list = [...loader.packs.values()].map((pk) => {
          const price = svcs.packs?.getPackPrice ? svcs.packs.getPackPrice(session.uid, pk, perks) : (pk.price || 100);
          const pRow = pityMap[pk.id];
          const coverExists = pk.coverPath && fs.existsSync(pk.coverPath);
          const relCover = coverExists ? `/data/packs/${path.relative(dataPacksDir, pk.coverPath).replace(/\\/g, '/')}` : null;
          return {
            id: pk.id,
            name: pk.name || pk.id,
            description: pk.description || '',
            price,
            cardsPerPack: pk.cardsPerPack || pk.size || 5,
            pityCurrent: pRow ? Number(pRow.counter) || 0 : 0,
            pityHard: pk.pity?.hard || null,
            pityRank: pk.pity?.targetRank || null,
            coverUrl: relCover,
          };
        });
        return sendJson(res, 200, { packs: list });
      }

      if (pathname === '/api/packs/open' && req.method === 'POST') {
        if (!svcs.packs) return sendJson(res, 503, { error: 'خدمة البكجات غير متاحة حالياً.' });
        const body = await readJsonBody(req);
        const packId = String(body.packId || '').trim();
        const perks = titles?.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        try {
          const result = svcs.packs.openPack(session.uid, packId, perks);
          db.syncPlayerFile(session.uid);
          const p = db.getPlayer(session.uid);
          return sendJson(res, 200, {
            ok: true,
            packId,
            pricePaid: result.pricePaid,
            newPity: result.newPity,
            cookies: p.cookies,
            pulled: (result.pulled || []).map((it) => ({
              card: serializeCard(it.card),
              serialNumber: it.serialNumber || null,
            })),
          });
        } catch (err) {
          return sendJson(res, 400, { error: err.message || 'تعذر فتح البكج.' });
        }
      }

      // --- Collection ---
      if (pathname === '/api/collection') {
        const owned = db.getPlayerCards(session.uid) || [];
        const econ = loader.config?.economy || {};
        const grouped = new Map();
        for (const r of owned) {
          const def = loader.cards.get(r.card_id);
          if (!def) continue;
          if (!grouped.has(r.card_id)) {
            grouped.set(r.card_id, {
              ...serializeCard(def),
              sellValue: (econ.sellValueByRank || {})[def.rank] || 0,
              dismantleValue: (econ.dismantleShardsByRank || {})[def.rank] || 0,
              copies: 0,
              lockedCopies: 0,
            });
          }
          grouped.get(r.card_id).copies += 1;
          if (r.is_locked) grouped.get(r.card_id).lockedCopies += 1;
        }
        return sendJson(res, 200, { cards: [...grouped.values()], totalCopies: owned.length });
      }

      if (pathname === '/api/cards/sell' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const def = loader.cards.get(cardId);
        if (!def) return sendJson(res, 404, { error: 'بطاقة غير موجودة.' });
        const free = (db.getPlayerCards(session.uid) || []).find((r) => r.card_id === cardId && !r.is_locked && !db.getMarketListingByInstance(r.instance_id));
        if (!free) return sendJson(res, 400, { error: 'لا توجد نسخة حرة (غير مقفلة وغير معروضة) للبيع.' });
        const val = (loader.config?.economy?.sellValueByRank || {})[def.rank] || 10;
        db.transaction(() => {
          db.deleteCardInstances([free.instance_id]);
          db.addCookies(session.uid, val, 'app_sell', { cardId });
        });
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true, gained: val, cookies: db.getPlayer(session.uid).cookies });
      }

      if (pathname === '/api/cards/dismantle' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const def = loader.cards.get(cardId);
        if (!def) return sendJson(res, 404, { error: 'بطاقة غير موجودة.' });
        const free = (db.getPlayerCards(session.uid) || []).find((r) => r.card_id === cardId && !r.is_locked && !db.getMarketListingByInstance(r.instance_id));
        if (!free) return sendJson(res, 400, { error: 'لا توجد نسخة حرة للتفكيك.' });
        const val = (loader.config?.economy?.dismantleShardsByRank || {})[def.rank] || 10;
        let shards = 0;
        db.transaction(() => {
          db.deleteCardInstances([free.instance_id]);
          shards = db.addShards(session.uid, val, 'app_dismantle', { cardId });
        });
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true, gained: val, shards });
      }

      if (pathname === '/api/cards/craft' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const def = loader.cards.get(cardId);
        if (!def) return sendJson(res, 404, { error: 'بطاقة غير موجودة.' });
        if (def.availability?.maxServerSupply != null) return sendJson(res, 400, { error: 'لا يمكن صناعة البطاقات المحدودة.' });
        const cost = (loader.config?.economy?.craftCostByRank || {})[def.rank];
        if (!cost) return sendJson(res, 400, { error: `لا يمكن صناعة بطاقات تصنيف ${def.rank}.` });
        const p = db.ensurePlayer(session.uid);
        if ((p.shards || 0) < cost) return sendJson(res, 400, { error: `شظاياك غير كافية! تحتاج ${cost} ولديك ${p.shards || 0}.` });
        let shards = 0;
        db.transaction(() => {
          shards = db.addShards(session.uid, -cost, 'app_craft', { cardId });
          db.grantCardInstance(session.uid, cardId, null, null, 'craft');
        });
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true, cost, shards, card: serializeCard(def) });
      }

      // --- Market ---
      if (pathname === '/api/market/list' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        const price = Math.floor(Number(body.price));
        if (!price || price < 10) return sendJson(res, 400, { error: 'أقل سعر للعرض هو 10 كوكيز.' });
        const def = loader.cards.get(cardId);
        if (!def) return sendJson(res, 404, { error: 'بطاقة غير موجودة.' });
        const free = (db.getPlayerCards(session.uid) || []).find((r) => r.card_id === cardId && !r.is_locked && !db.getMarketListingByInstance(r.instance_id));
        if (!free) return sendJson(res, 400, { error: 'لا توجد نسخة حرة (غير مقفلة وغير معروضة) من هذه البطاقة.' });
        const listing = db.createMarketListing({ sellerId: session.uid, instanceId: free.instance_id, cardId, price });
        if (bridge.notifier?.notifyCardAvailable) {
          bridge.notifier.notifyCardAvailable({
            source: 'market',
            card: def,
            price,
            sellerName: session.username,
            excludeUserId: session.uid,
            dedupeKey: `market:${listing?.listing_id || cardId}:${Date.now()}`,
          }).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, listing });
      }

      if (pathname === '/api/market/buy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const listingId = String(body.listingId || '').trim();
        const listing = db.getMarketListingById(listingId);
        if (!listing) return sendJson(res, 404, { error: 'هذا العرض لم يعد متوفراً.' });
        if (listing.seller_id === session.uid) return sendJson(res, 400, { error: 'لا يمكنك شراء عرضك الخاص.' });
        const buyer = db.ensurePlayer(session.uid);
        if ((buyer.cookies || 0) < listing.price) return sendJson(res, 400, { error: `رصيدك غير كافٍ! تحتاج ${listing.price} كوكيز.` });
        const fee = Math.round(listing.price * MARKET_FEE_RATE);
        const sellerGets = Math.max(0, listing.price - fee);
        db.transaction(() => {
          if (!db.getMarketListingById(listingId)) throw new Error('تم بيع هذا العرض بالفعل.');
          db.addCookies(session.uid, -listing.price, 'market_buy', { cardId: listing.card_id, listingId });
          db.addCookies(listing.seller_id, sellerGets, 'market_sell', { cardId: listing.card_id, listingId, fee });
          db.transferCardInstance(listing.instance_id, session.uid);
          db.deleteMarketListing(listingId);
        });
        db.syncPlayerFile(session.uid);
        db.syncPlayerFile(listing.seller_id);
        return sendJson(res, 200, { ok: true, cookies: db.getPlayer(session.uid).cookies });
      }

      if (pathname === '/api/market/cancel' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const listingId = String(body.listingId || '').trim();
        const listing = db.getMarketListingById(listingId);
        if (!listing || listing.seller_id !== session.uid) return sendJson(res, 404, { error: 'العرض غير موجود أو لا يخصك.' });
        db.deleteMarketListing(listingId);
        return sendJson(res, 200, { ok: true });
      }

      // --- Decks ---
      if (pathname === '/api/decks' && req.method === 'GET') {
        const ownedRows = db.getPlayerCards(session.uid) || [];
        const ownedByInst = new Map(ownedRows.map((r) => [r.instance_id, r.card_id]));
        const decks = (db.getPlayerDecks(session.uid) || []).map((d) => {
          const instIds = d.cardInstances || [];
          const preview = instIds.slice(0, 10).map((instId) => {
            const cid = ownedByInst.get(instId) || instId;
            const def = loader.cards.get(cid);
            return def ? { id: def.id, name: def.name, rank: def.rank, artUrl: buildArtUrl(loader, def.id) } : null;
          }).filter(Boolean);
          return {
            deckId: d.deck_id,
            name: d.name,
            count: instIds.length,
            instanceIds: instIds,
            leaderInstanceId: d.leader_instance_id || null,
            active: d.is_active === 1,
            preview,
          };
        });
        const ownedInstances = ownedRows.filter((r) => {
          if (!r || !r.instance_id || !r.card_id) return false;
          if (r.user_id && String(r.user_id) !== String(session.uid)) return false;
          if (r.is_listed === 1 || r.in_market === 1 || r.is_auction === 1 || r.status === 'listed' || r.status === 'auction') return false;
          return true;
        }).map((r) => {
          const def = loader.cards.get(r.card_id);
          return def ? {
            instanceId: r.instance_id,
            cardId: r.card_id,
            name: def.name,
            rank: def.rank,
            type: def.type,
            cost: def.cost,
            atk: def.atk ?? null,
            hp: def.hp ?? null,
            artUrl: buildArtUrl(loader, def.id),
          } : null;
        }).filter(Boolean);
        return sendJson(res, 200, {
          decks,
          ownedInstances,
          rules: {
            minCards: loader.config?.deck?.minCards ?? 10,
            maxCards: loader.config?.deck?.maxCards ?? 30,
            maxCopiesPerCard: loader.config?.deck?.maxCopiesPerCard ?? 3,
            maxDecksPerPlayer: loader.config?.deck?.maxDecksPerPlayer ?? 10,
            rankLimits: loader.config?.deck?.rankLimits || {},
          },
        });
      }

      if (pathname === '/api/decks/save' && req.method === 'POST') {
        if (!svcs.decks?.createOrUpdateDeck) return sendJson(res, 503, { error: 'خدمة التشكيلات غير متاحة.' });
        const body = await readJsonBody(req);
        const deckId = body.deckId ? String(body.deckId).trim() : null;
        const name = String(body.name || 'تشكيلة مخصصة').trim();
        const instanceIds = Array.isArray(body.instanceIds) ? body.instanceIds.map(String) : [];
        const leaderInstanceId = body.leaderInstanceId ? String(body.leaderInstanceId).trim() : null;
        try {
          const saved = svcs.decks.createOrUpdateDeck(session.uid, { deckId, name, instanceIds, leaderInstanceId });
          db.syncPlayerFile(session.uid);
          return sendJson(res, 200, { ok: true, deck: saved });
        } catch (err) {
          return sendJson(res, 400, { error: err.message || 'تعذر حفظ التشكيلة.' });
        }
      }

      if (pathname === '/api/decks/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const deckId = String(body.deckId || '').trim();
        if (!deckId) return sendJson(res, 400, { error: 'معرف التشكيلة مفقود.' });
        try {
          const ok = db.deleteDeck(session.uid, deckId);
          db.syncPlayerFile(session.uid);
          return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'التشكيلة غير موجودة.' });
        } catch (err) {
          return sendJson(res, 400, { error: err.message || 'تعذر حذف التشكيلة.' });
        }
      }

      if (pathname === '/api/cards/dismantle-dupes' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const keepCopies = Math.max(1, Math.min(3, Math.floor(Number(body.keepCopies) || 1)));
        const owned = db.getPlayerCards(session.uid) || [];
        const byCard = new Map();
        for (const r of owned) {
          if (!byCard.has(r.card_id)) byCard.set(r.card_id, []);
          byCard.get(r.card_id).push(r);
        }
        const toDelete = [];
        let totalShards = 0;
        const rates = loader.config?.economy?.dismantleShardsByRank || {};
        for (const [cid, rows] of byCard.entries()) {
          const def = loader.cards.get(cid);
          if (!def || def.availability?.maxServerSupply != null) continue;
          const free = rows.filter((r) => !r.is_locked && !db.getMarketListingByInstance(r.instance_id));
          const excess = Math.max(0, rows.length - keepCopies);
          const take = Math.min(excess, free.length);
          for (let i = 0; i < take; i++) {
            toDelete.push(free[i].instance_id);
            totalShards += rates[def.rank] || 10;
          }
        }
        if (!toDelete.length) {
          return sendJson(res, 400, { error: 'لا توجد نسخ مكررة حرة للتفكيك.' });
        }
        let shards = 0;
        db.transaction(() => {
          db.deleteCardInstances(toDelete);
          shards = db.addShards(session.uid, totalShards, 'app_dismantle_dupes', { count: toDelete.length });
        });
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true, count: toDelete.length, gained: totalShards, shards });
      }

      if (pathname === '/api/decks/auto' && req.method === 'POST') {
        if (!svcs.decks?.autoBuildStarterDeck) return sendJson(res, 503, { error: 'خدمة التشكيلات غير متاحة.' });
        try {
          const d = svcs.decks.autoBuildStarterDeck(session.uid, 'مجموعة تلقائية');
          db.syncPlayerFile(session.uid);
          return sendJson(res, 200, { ok: true, deck: d });
        } catch (err) {
          return sendJson(res, 400, { error: err.message || 'تعذر إنشاء التشكيلة التلقائية.' });
        }
      }

      if (pathname === '/api/decks/activate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        db.setActiveDeck(session.uid, String(body.deckId || ''));
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true });
      }

      // --- Wishlist ---
      if (pathname === '/api/wishlist' && req.method === 'GET') {
        const items = (db.getWishlist ? db.getWishlist(session.uid) : []).map((it) => ({
          cardId: it.card_id,
          addedAt: it.added_at,
          card: serializeCard(loader.cards.get(it.card_id)),
        }));
        return sendJson(res, 200, { items, max: 10 });
      }
      if (pathname === '/api/wishlist/add' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        if (!loader.cards.has(cardId)) return sendJson(res, 404, { error: 'بطاقة غير موجودة.' });
        const result = db.addWishlistItem(session.uid, cardId, 10);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (pathname === '/api/wishlist/remove' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const ok = db.removeWishlistItem(session.uid, String(body.cardId || '').trim());
        return sendJson(res, 200, { ok });
      }

      // --- Titles (FIXED!) ---
      if (pathname === '/api/titles' && req.method === 'GET') {
        if (!titles) return sendJson(res, 200, { titles: [], selectedTitle: null, perksSummary: '' });
        const p = db.ensurePlayer(session.uid);
        const tEval = getTitleEvaluation(titles, session.uid, svcs);
        const unlockedList = (tEval.unlocked || []).map((t) => ({
          id: t.id,
          name: t.name,
          desc: t.desc || t.description || '',
          unlocked: true,
          equipped: (p.selected_title || tEval.active?.id) === t.id,
          perks: t.perks || null,
        }));
        const lockedList = (tEval.locked || []).map((t) => ({
          id: t.id,
          name: t.name,
          desc: t.desc || t.description || '',
          unlocked: false,
          equipped: false,
          perks: t.perks || null,
        }));
        const perks = titles.getPlayerPerks ? titles.getPlayerPerks(session.uid, db, svcs.progression) : {};
        return sendJson(res, 200, {
          selectedTitle: p.selected_title || tEval.active?.id || null,
          activeTitleName: tEval.active?.name || null,
          unlockedCount: unlockedList.length,
          totalCount: tEval.total || (unlockedList.length + lockedList.length),
          perksSummary: titles.formatPerksSummary ? (Array.isArray(titles.formatPerksSummary(perks)) ? titles.formatPerksSummary(perks).join(' · ') : String(titles.formatPerksSummary(perks) || '')) : '',
          titles: [...unlockedList, ...lockedList],
        });
      }

      if (pathname === '/api/titles/equip' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const titleId = String(body.titleId || '').trim() || null;
        if (titleId) {
          const tEval = getTitleEvaluation(titles, session.uid, svcs);
          if (!(tEval.unlocked || []).some((t) => t.id === titleId)) {
            return sendJson(res, 400, { error: 'هذا اللقب غير مفتوح بعد.' });
          }
        }
        db.setSelectedTitle(session.uid, titleId);
        db.syncPlayerFile(session.uid);
        return sendJson(res, 200, { ok: true, selectedTitle: titleId });
      }

      if (pathname === '/api/titles/claim' && req.method === 'POST') {
        if (!svcs.progression?.claimTitleRewards) return sendJson(res, 503, { error: 'خدمة مكافآت الألقاب غير متاحة.' });
        const tEval = getTitleEvaluation(titles, session.uid, svcs);
        const resClaim = svcs.progression.claimTitleRewards(session.uid, tEval.unlocked || [], db, loader);
        db.syncPlayerFile(session.uid);
        const p = db.getPlayer(session.uid);
        return sendJson(res, 200, { ...resClaim, cookies: p.cookies, shards: p.shards });
      }

      // --- Static Assets ---
      if (pathname.startsWith('/assets/')) {
        if (safeStatic(assetsDir, pathname.slice('/assets/'.length), res)) return;
        res.writeHead(404);
        return res.end('Not found');
      }
      if (pathname.startsWith('/data/packs/')) {
        if (safeStatic(dataPacksDir, pathname.slice('/data/packs/'.length), res)) return;
        res.writeHead(404);
        return res.end('Not found');
      }

      // --- SPA Frontend ---
      const reqFile = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (safeStatic(appDir, reqFile, res)) return;
      if (safeStatic(appDir, 'index.html', res)) return;
      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      console.error('[API ERROR]', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'حدث خطأ داخلي في الخادم.' });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`CCG App API & Web UI listening on http://0.0.0.0:${port}`);
  });
  server.joinWebPvpLobby = (codeRaw, userId, username) => {
    const code = String(codeRaw || '').trim().toUpperCase();
    const lobby = pvpLobbies.get(code);
    if (!lobby) return { ok: false, error: 'كود الغرفة غير موجود أو انتهت صلاحيته.' };
    if (String(lobby.hostId) === String(userId)) return { ok: false, error: 'لا يمكنك الانضمام لغرفتك الخاصة.' };
    const loader = getLoader();
    const svcs = getServices();
    const titles = getTitles();
    const d1 = ensurePlayableDeck(lobby.hostId, svcs);
    const d2 = ensurePlayableDeck(String(userId), svcs);
    if (!d1 || !d2) return { ok: false, error: 'أحد اللاعبين لا يملك مجموعة مفعلة (10–30 بطاقة).' };
    pvpLobbies.delete(code);
    const p1Perks = titles?.getPlayerPerks ? titles.getPlayerPerks(lobby.hostId, db, svcs.progression) : {};
    const p2Perks = titles?.getPlayerPerks ? titles.getPlayerPerks(String(userId), db, svcs.progression) : {};
    const c1 = svcs.extra?.applyMasteryToDeck ? svcs.extra.applyMasteryToDeck(lobby.hostId, d1.cards, loader) : d1.cards;
    const c2 = svcs.extra?.applyMasteryToDeck ? svcs.extra.applyMasteryToDeck(String(userId), d2.cards, loader) : d2.cards;
    const engine = BattleEngine.createMatch(loader, {
      player1: { id: lobby.hostId, name: lobby.hostName, cards: c1, leaderInstanceId: d1.leaderInstanceId, extraClockSeconds: p1Perks.extraClockSeconds || 0, extraStartHp: p1Perks.extraStartHp || 0 },
      player2: { id: String(userId), name: username || resolveUser(userId).username, cards: c2, leaderInstanceId: d2.leaderInstanceId, extraClockSeconds: p2Perks.extraClockSeconds || 0, extraStartHp: p2Perks.extraStartHp || 0 },
      isPve: false,
    });
    const matchObj = { engine, rewarded: false, rewardByUser: {} };
    webMatches.set(engine.state.matchId, matchObj);
    userMatchMap.set(lobby.hostId, engine.state.matchId);
    userMatchMap.set(String(userId), engine.state.matchId);
    if (bridge.onWebMatchStart) bridge.onWebMatchStart(engine).catch(() => {});
    broadcastEvent('battle', { matchId: engine.state.matchId });
    return { ok: true, matchId: engine.state.matchId, hostName: lobby.hostName, engine };
  };
  return server;
}

module.exports = { startApiServer };
