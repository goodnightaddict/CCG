const crypto = require('node:crypto');
const { runCardHook } = require('./sandbox');

function shuffle(arr, rng = Math.random) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

class BattleEngine {
  constructor(loader, state) {
    this.loader = loader;
    this.state = state;
    this._pendingScriptContext = null;
  }

  static createMatch(loader, {
    matchId,
    player1,
    player2,
    team1 = null,
    team2 = null,
    mode = null,
    isPve = false,
    betCookies = 0,
    rng = Math.random,
    arenaBg = null,
    arenaBgByPlayer = null }) {
    const cfg = loader.config.match;
    const startHp = cfg.startingPlayerHp || 25;

    const makePlayerState = (p, teamName) => {
      const deckCards = shuffle(
        p.cards.map((inst) => {
          const def = loader.cards.get(inst.card_id || inst.cardId);
          const mut = (inst.mutation_id || inst.mutation)
            ? loader.mutations.get(inst.mutation_id || inst.mutation)
            : null;
          return {
            uid: `u_${crypto.randomBytes(4).toString('hex')}`,
            instanceId: inst.instance_id || inst.instanceId || null,
            cardId: def.id,
            activeScriptCardId: def.script ? def.id : null,
            name: def.name,
            type: def.type,
            rank: def.rank,
            family: def.family,
            cost: def.cost,
            baseAtk: (def.atk || 0) + (Number(inst.masteryAtk) || 0),
            baseHp: (def.hp || 0) + (Number(inst.masteryHp) || 0),
            mutationId: mut ? mut.id : null,
            mutAtk: mut ? (mut.atkBonus || 0) : 0,
            mutHp: mut ? (mut.hpBonus || 0) : 0,
            tempAtk: 0,
            tempHp: 0,
            turnTempAtk: 0,
            turnTempHp: 0,
            damageTaken: 0,
            row: 'front',
            keywords: [
              ...(def.keywords || []).map((k) => ({ ...k })),
              ...(mut?.extraKeywords || []).map((k) => ({ ...k })),
            ],
            shieldCharges:
              (def.keywords || []).filter((k) => k.id === 'shield').reduce((s, k) => s + (k.value || 1), 0) +
              (mut?.extraKeywords || []).filter((k) => k.id === 'shield').reduce((s, k) => s + (k.value || 1), 0),
            extraLivesRemaining:
              (def.keywords || []).filter((k) => k.id === 'extra_lives').reduce((s, k) => s + (k.value || 0), 0),
            revivedOnce: false,
            poisonStacks: 0,
            cantAttackTurns: 0,
            silencedTurns: 0,
            savedAbilityState: null,
            abilityRestoreTurns: 0,
            canAttack: false,
            attackedThisTurn: false,
            attacksUsedThisTurn: 0,
          };
        }),
        rng
      );

      const hand = [];
      if (p.leaderInstanceId) {
        const lIdx = deckCards.findIndex((c) => c.instanceId === p.leaderInstanceId);
        if (lIdx !== -1) {
          const [leaderCard] = deckCards.splice(lIdx, 1);
          leaderCard.isLeader = true;
          hand.push(leaderCard);
        }
      }
      const needMore = Math.max(0, cfg.startingHandSize - hand.length);
      hand.push(...deckCards.splice(0, needMore));
      return {
        id: String(p.id),
        name: p.name || String(p.id),
        team: teamName,
        eliminated: false,
        hp: Math.min((cfg.maxPlayerHp || 25) + (Number(p.extraStartHp) || 0), startHp + (Number(p.extraStartHp) || 0)),
        maxHp: (cfg.maxPlayerHp || 25) + (Number(p.extraStartHp) || 0),
        maxEnergy: cfg.maxEnergy,
        energy: Math.min(cfg.maxEnergy || 10, cfg.startingEnergy + (Number(p.startingEnergyBonus) || 0)),
        extraClockSeconds: Number(p.extraClockSeconds) || 0,
        clockMs: (cfg.turnClockSeconds + (Number(p.extraClockSeconds) || 0)) * 1000,
        fatigueCounter: 0,
        attackMissStreak: 0,
        stats: {
          monstersPlayed: 0,
          damageDealtToPlayer: 0,
          monstersKilled: 0,
        },
        deck: deckCards,
        hand,
        board: [],
        graveyard: [],
        lastPlayedCardId: null,
        negateCharges: 0,
        arenaBg: p.arenaBg || null,
        curses: [],
      };
    };

    const t1Raw = team1 && team1.length > 0 ? team1 : [player1];
    const t2Raw = team2 && team2.length > 0 ? team2 : [player2];

    const players = {};
    const t1Ids = [];
    const t2Ids = [];

    for (const p of t1Raw) {
      const ps = makePlayerState(p, 'team1');
      players[ps.id] = ps;
      t1Ids.push(ps.id);
    }
    for (const p of t2Raw) {
      const ps = makePlayerState(p, 'team2');
      players[ps.id] = ps;
      t2Ids.push(ps.id);
    }

    // Randomly pick which team starts first (50/50)
    const swapFirst = !isPve && Math.random() < 0.5;
    const firstTeam = swapFirst ? t2Ids : t1Ids;
    const secondTeam = swapFirst ? t1Ids : t2Ids;
    const order = [];
    const maxLen = Math.max(firstTeam.length, secondTeam.length);
    for (let i = 0; i < maxLen; i++) {
      if (firstTeam[i]) order.push(firstTeam[i]);
      if (secondTeam[i]) order.push(secondTeam[i]);
    }
    const startingPlayerId = order[0];
    const resolvedArenaBg =
      arenaBg ||
      (arenaBgByPlayer && arenaBgByPlayer[startingPlayerId]) ||
      players[startingPlayerId]?.arenaBg ||
      'default';

    const resolvedMode = mode || `${t1Ids.length}v${t2Ids.length}`;
    const t1Names = t1Ids.map((id) => players[id].name).join(' و ');
    const t2Names = t2Ids.map((id) => players[id].name).join(' و ');

    const state = {
      matchId: matchId || `m_${crypto.randomBytes(5).toString('hex')}`,
      mode: resolvedMode,
      teams: { team1: t1Ids, team2: t2Ids },
      isPve,
      betCookies: Math.max(0, Math.floor(Number(betCookies) || 0)),
      turn: 1,
      round: 1,
      turnInRound: 1,
      activePlayerId: order[0],
      turnStartedAt: Date.now(),
      status: 'active',
      winnerId: null,
      winnerTeam: null,
      winnerIds: [],
      endReason: null,
      players,
      startingPlayerId,
      arenaBg: resolvedArenaBg,
      order,
      logs: [`بدأت المباراة (${resolvedMode}) بين ${t1Names} ضد ${t2Names} — يبدأ أولا: ${players[startingPlayerId]?.name || ''}`],
    };

    return new BattleEngine(loader, state);
  }

  static deserialize(loader, stateObj) {
    return new BattleEngine(loader, JSON.parse(JSON.stringify(stateObj)));
  }

  serialize() {
    return JSON.parse(JSON.stringify(this.state));
  }

  getPlayer(id) {
    return this.state.players[String(id)];
  }

  getTeamOf(playerId) {
    const pid = String(playerId);
    if (this.state.teams?.team1?.includes(pid)) return 'team1';
    if (this.state.teams?.team2?.includes(pid)) return 'team2';
    const p = this.getPlayer(pid);
    return p?.team || (this.state.order[0] === pid ? 'team1' : 'team2');
  }

  getAllyIds(playerId) {
    const pid = String(playerId);
    const team = this.getTeamOf(pid);
    const ids = this.state.teams?.[team] || [pid];
    return ids.filter((id) => id !== pid && !this.getPlayer(id)?.eliminated);
  }

  getEnemyIds(playerId) {
    const team = this.getTeamOf(playerId);
    const enemyTeam = team === 'team1' ? 'team2' : 'team1';
    const ids = this.state.teams?.[enemyTeam] || this.state.order.filter((id) => id !== String(playerId));
    return ids.filter((id) => !this.getPlayer(id)?.eliminated);
  }

  getOpponentId(id) {
    const enemies = this.getEnemyIds(id);
    if (enemies.length > 0) return enemies[0];
    return this.state.order.find((pid) => pid !== String(id));
  }

  getAliveOrder() {
    return this.state.order.filter((pid) => !this.getPlayer(pid)?.eliminated);
  }

  getRowMonsters(playerId, rowName) {
    const p = this.getPlayer(playerId);
    if (!p) return [];
    return (p.board || []).filter((m) => (m.row || 'front') === rowName);
  }

  getRowAvailability(playerId) {
    const frontMax = this.loader.config.match.frontlineSlots || 3;
    const backMax = this.loader.config.match.backlineSlots || 3;
    const frontCount = this.getRowMonsters(playerId, 'front').length;
    const backCount = this.getRowMonsters(playerId, 'back').length;
    return {
      frontFree: frontCount < frontMax,
      backFree: backCount < backMax,
      frontCount,
      backCount,
      frontMax,
      backMax,
    };
  }

  _getAuraAtkBonus(m) {
    let ownerTeamIds = null;
    for (const pid of this.state.order) {
      const p = this.getPlayer(pid);
      if (p && p.board.some((x) => x.uid === m.uid)) {
        const team = this.getTeamOf(pid);
        ownerTeamIds = this.state.teams?.[team] || [pid];
        break;
      }
    }
    if (!ownerTeamIds) return 0;

    let bonus = 0;
    for (const tid of ownerTeamIds) {
      const tp = this.getPlayer(tid);
      if (!tp || tp.eliminated) continue;
      for (const ally of tp.board) {
        if (ally.uid === m.uid || this.isSilenced(ally)) continue;
        for (const kw of (ally.keywords || [])) {
          if (kw.id === 'aura_atk_family' && (!kw.family || m.family === kw.family)) {
            bonus += kw.value || 0;
          }
        }
      }
    }
    // Persistent enemy ATK debuff auras while enemy monsters remain alive
    const selfOwnerId = m.ownerId || this.state.order.find((pid) => this.getPlayer(pid)?.board.some((x) => x.uid === m.uid));
    if (selfOwnerId) for (const eid of this.getEnemyIds(selfOwnerId)) {
      const ep = this.getPlayer(eid);
      if (!ep) continue;
      for (const em of ep.board) {
        if (this.isSilenced(em)) continue;
        for (const kw of em.keywords || []) {
          if (kw.id === 'aura_enemy_atk_debuff') {
            bonus -= (Number(kw.value) || 0);
          }
        }
      }
    }
    return bonus;
  }

  _getAuraHpBonus(m) {
    if (!m || m.type !== 'monster') return 0;
    let bonus = 0;
    const selfOwnerId = m.ownerId || this.state.order.find((pid) => this.getPlayer(pid)?.board.some((x) => x.uid === m.uid));
    const owner = selfOwnerId ? this.getPlayer(selfOwnerId) : null;
    if (!owner) return 0;
    for (const ally of owner.board) {
      if (this.isSilenced(ally)) continue;
      for (const kw of ally.keywords || []) {
        if (kw.id === 'aura_hp_family' && (!kw.family || m.family === kw.family)) {
          bonus += (Number(kw.value) || 0);
        }
      }
    }
    return bonus;
  }

  getMonsterStats(m) {
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const baseAtk = num(m.baseAtk !== undefined ? m.baseAtk : m.atk);
    const baseHp = num(m.baseHp !== undefined ? m.baseHp : (m.maxHp !== undefined ? m.maxHp : m.hp));
    const auraAtk = num(this._getAuraAtkBonus(m));
    const auraHp = num(this._getAuraHpBonus(m));
    const atk = Math.max(0, baseAtk + num(m.mutAtk) + num(m.tempAtk) + num(m.turnTempAtk) + auraAtk);
    const maxHp = Math.max(1, baseHp + num(m.mutHp) + num(m.tempHp) + num(m.turnTempHp) + auraHp);
    const hp = Math.max(0, maxHp - num(m.damageTaken));
    return { atk, hp, maxHp };
  }

  isSilenced(m) {
    return (m.silencedTurns || 0) > 0;
  }

  hasKeyword(m, kwId) {
    if (this.isSilenced(m)) return false;
    return (m.keywords || []).some((k) => k.id === kwId);
  }

  getKeywordValue(m, kwId) {
    if (this.isSilenced(m)) return 0;
    return (m.keywords || [])
      .filter((k) => k.id === kwId)
      .reduce((sum, k) => sum + (k.value || 1), 0);
  }

  getMaxAttacks(m) {
    return this.hasKeyword(m, 'double_attack') ? 2 : 1;
  }

  hasAbility(m) {
    if (this.isSilenced(m)) return false;
    const hasKw = Array.isArray(m.keywords) && m.keywords.length > 0;
    const scriptId =
      m.activeScriptCardId !== undefined
        ? m.activeScriptCardId
        : (this.loader.scripts.has(m.cardId) ? m.cardId : null);
    return hasKw || Boolean(scriptId && this.loader.scripts.has(scriptId));
  }

  _log(msg) {
    this.state.logs.push(String(msg));
    if (this.state.logs.length > 30) this.state.logs.shift();
  }

  syncClock(now = Date.now()) {
    if (this.state.status !== 'active') return false;
    const active = this.getPlayer(this.state.activePlayerId);
    const elapsed = Math.max(0, now - this.state.turnStartedAt);
    active.clockMs = Math.max(0, active.clockMs - elapsed);
    this.state.turnStartedAt = now;
    if (active.clockMs <= 0) {
      this._log(`انتهى وقت دور ${active.name} (5 دقائق) — انتقل الدور تلقائياً`);
      this.endTurn(active.id, { skipClockSync: true });
      return true;
    }
    return false;
  }

  _finishTeam(winnerTeam, reason) {
    this.state.status = 'finished';
    this.state.winnerTeam = winnerTeam;
    const wIds = this.state.teams?.[winnerTeam] || [];
    this.state.winnerIds = [...wIds];
    const firstAlive = wIds.find((id) => !this.getPlayer(id)?.eliminated) || wIds[0];
    this.state.winnerId = firstAlive ? String(firstAlive) : null;
    this.state.endReason = reason;
  }

  _finish(winnerId, reason) {
    const team = this.getTeamOf(winnerId);
    this._finishTeam(team, reason);
  }

  _consumeStealAllowance(thiefId) {
    const pid = String(thiefId || '');
    if (!pid) return false;
    const rnd = Number(this.state.round || this.state.turn || 1);
    if (!this.state.stealUsedByRound) this.state.stealUsedByRound = {};
    if (this.state.stealUsedByRound[pid] === rnd) {
      const p = this.getPlayer(pid);
      this._log(`تم رفض محاولة السرقة — استخدم ${p?.name || pid} حقه في السرقة في الجولة ${rnd} بالفعل (مرة واحدة بالجولة).`);
      return false;
    }
    this.state.stealUsedByRound[pid] = rnd;
    return true;
  }

  _eliminatePlayer(playerId, reason) {
    const p = this.getPlayer(playerId);
    if (!p || p.eliminated) return;
    p.eliminated = true;
    p.hp = 0;
    while (p.board.length > 0) {
      p.graveyard.push(p.board.pop());
    }
    const team = this.getTeamOf(playerId);
    const enemyTeam = team === 'team1' ? 'team2' : 'team1';
    const remainingAllies = (this.state.teams?.[team] || []).filter((id) => !this.getPlayer(id)?.eliminated);
    if (remainingAllies.length === 0) {
      this._finishTeam(enemyTeam, reason);
    } else if (this.state.activePlayerId === String(playerId)) {
      const alive = this.getAliveOrder();
      if (alive.length > 0) {
        this.state.activePlayerId = alive[0];
        this.state.turnStartedAt = Date.now();
      }
    }
  }

  _checkPlayerDeath() {
    for (const pid of this.state.order) {
      const p = this.getPlayer(pid);
      if (!p.eliminated && p.hp <= 0) {
        p.hp = 0;
        this._eliminatePlayer(pid, 'hp_depleted');
        this._log(`انهارت صحة ${p.name}!`);
        if (this.state.status === 'finished') {
          const winNames = (this.state.winnerIds || []).map((id) => this.getPlayer(id)?.name).filter(Boolean).join(' و ');
          this._log(`الفائز: ${winNames}`);
          return true;
        }
      }
    }
    return this.state.status === 'finished';
  }

  _transformMonster(uid, newCardId) {
    for (const pid of this.state.order) {
      const p = this.getPlayer(pid);
      const m = p.board.find((x) => x.uid === uid);
      if (!m) continue;
      const def = this.loader.cards.get(newCardId);
      if (!def) return false;
      m.cardId = def.id;
      m.name = def.name;
      m.rank = def.rank;
      m.family = def.family;
      m.cost = def.cost;
      m.baseAtk = def.atk || 0;
      m.baseHp = def.hp || 0;
      m.damageTaken = 0;
      m.keywords = (def.keywords || []).map((k) => ({ ...k }));
      m.activeScriptCardId = def.script ? def.id : null;
      m.canAttack = true;
      m.attacksUsedThisTurn = 0;
      m.attackedThisTurn = false;
      return true;
    }
    return false;
  }

  _makeScriptApi(ownerId) {
    const oppId = this.getOpponentId(ownerId);
    const findMonster = (uid) => {
      for (const pid of this.state.order) {
        const m = this.getPlayer(pid).board.find((x) => x.uid === uid);
        if (m) return { ownerId: pid, monster: m };
      }
      return null;
    };

    return {
      ownerId,
      opponentId: oppId,
      getTeamIds: (pid = ownerId) => {
        const team = this.getTeamOf(pid);
        return (this.state.teams?.[team] || [String(pid)]).filter((id) => !this.getPlayer(id)?.eliminated);
      },
      getEnemyIds: (pid = ownerId) => this.getEnemyIds(pid),
      getOpponentId: (pid = ownerId) => this.getOpponentId(pid),
      getTeamBoards: (pid = ownerId) => {
        const team = this.getTeamOf(pid);
        const ids = (this.state.teams?.[team] || [String(pid)]).filter((id) => !this.getPlayer(id)?.eliminated);
        const res = [];
        for (const id of ids) {
          for (const m of this.getPlayer(id).board) {
            res.push({ ...m, ownerId: id, ...this.getMonsterStats(m), hasAbility: this.hasAbility(m) });
          }
        }
        return res;
      },
      getEnemyBoards: (pid = ownerId) => {
        const res = [];
        for (const eid of this.getEnemyIds(pid)) {
          for (const m of this.getPlayer(eid).board) {
            res.push({ ...m, ownerId: eid, ...this.getMonsterStats(m), hasAbility: this.hasAbility(m) });
          }
        }
        return res;
      },
      getContext: () => this._pendingScriptContext || {},
      getBoard: (pid) =>
        this.getPlayer(pid).board.map((m) => ({
          ...m,
          ownerId: pid,
          ...this.getMonsterStats(m),
          hasAbility: this.hasAbility(m),
        })),
      getAllBoards: () => {
        const all = [];
        for (const pid of this.state.order) {
          for (const m of this.getPlayer(pid).board) {
            all.push({
              ...m,
              ownerId: pid,
              ...this.getMonsterStats(m),
              hasAbility: this.hasAbility(m),
            });
          }
        }
        return all;
      },
      hasAbility: (uid) => {
        const found = findMonster(uid);
        return found ? this.hasAbility(found.monster) : false;
      },
      addEnergy: (targetPlayerId, amount) => {
        const p = this.getPlayer(targetPlayerId);
        if (!p) return;
        p.energy = Math.max(0, p.energy + amount);
      },
      buffMonster: (uid, atkDelta, hpDelta) => {
        const found = findMonster(uid);
        if (!found) return;
        found.monster.tempAtk += atkDelta;
        found.monster.tempHp += hpDelta;
      },
      buffMonsterTempTurn: (uid, atkDelta, hpDelta) => {
        const found = findMonster(uid);
        if (!found) return;
        found.monster.turnTempAtk = (found.monster.turnTempAtk || 0) + atkDelta;
        found.monster.turnTempHp = (found.monster.turnTempHp || 0) + hpDelta;
      },
      healMonster: (uid, amount) => {
        const found = findMonster(uid);
        if (!found || amount <= 0) return;
        found.monster.damageTaken = Math.max(0, found.monster.damageTaken - amount);
      },
      transformCard: (uid, newCardId) => this._transformMonster(uid, newCardId),
      sacrificeMonster: (uid) => {
        const found = findMonster(uid);
        if (!found) return false;
        const owner = this.getPlayer(found.ownerId);
        const idx = owner.board.findIndex((x) => x.uid === uid);
        if (idx === -1) return false;
        const [removed] = owner.board.splice(idx, 1);
        owner.graveyard.push(removed);
        this._runHook(removed.cardId, 'onDeath', found.ownerId, removed);
        return true;
      },
      drawChosenCards: (targetPlayerId, chosenUids = null, count = 2) => {
        const p = this.getPlayer(targetPlayerId);
        if (!p) return [];
        const drawn = [];
        const maxHand = this.loader.config.match.maxHandSize;
        if (Array.isArray(chosenUids) && chosenUids.length > 0) {
          for (const cuid of chosenUids.slice(0, count)) {
            const idx = p.deck.findIndex((c) => c.uid === cuid);
            if (idx !== -1) {
              const [card] = p.deck.splice(idx, 1);
              if (maxHand == null || p.hand.length < maxHand) {
                p.hand.push(card);
              } else {
                p.graveyard.push(card);
                this._log(`يد ${p.name} ممتلئة (${maxHand}) — احترقت ${card.name} إلى المقبرة`);
              }
              drawn.push(card);
            }
          }
        }
        while (drawn.length < count && p.deck.length > 0) {
          const card = p.deck.shift();
          if (maxHand == null || p.hand.length < maxHand) {
            p.hand.push(card);
          } else {
            p.graveyard.push(card);
            this._log(`يد ${p.name} ممتلئة (${maxHand}) — احترقت ${card.name} إلى المقبرة`);
          }
          drawn.push(card);
        }
        return drawn;
      },
      preventAttack: (uid, turns = 1) => {
        const found = findMonster(uid);
        if (!found) return;
        found.monster.cantAttackTurns = Math.max(found.monster.cantAttackTurns || 0, turns);
      },
      silenceMonster: (uid, turns = 1) => {
        const found = findMonster(uid);
        if (!found) return;
        found.monster.silencedTurns = Math.max(found.monster.silencedTurns || 0, turns);
      },
      stealAbility: (thiefUid, victimUid) => {
        const thiefFound = findMonster(thiefUid);
        const victimFound = findMonster(victimUid);
        if (!thiefFound || !victimFound) return false;
        if (!this._consumeStealAllowance(thiefFound.ownerId)) return false;
        const thief = thiefFound.monster;
        const victim = victimFound.monster;

        const stolenKws = (victim.keywords || []).map((k) => ({ ...k }));
        const stolenScript =
          victim.activeScriptCardId !== undefined
            ? victim.activeScriptCardId
            : (this.loader.scripts.has(victim.cardId) ? victim.cardId : null);

        for (const kw of stolenKws) {
          if (!thief.keywords.some((x) => x.id === kw.id)) {
            thief.keywords.push(kw);
          }
          if (kw.id === 'shield') thief.shieldCharges += kw.value || 1;
          if (kw.id === 'extra_lives') thief.extraLivesRemaining += kw.value || 0;
        }
        if (stolenScript && stolenScript !== thief.cardId) {
          thief.activeScriptCardId = stolenScript;
        }
        victim.keywords = [];
        victim.shieldCharges = 0;
        victim.extraLivesRemaining = 0;
        victim.activeScriptCardId = null;
        return true;
      },
      shuffleBoardAbilities: (targetPlayerId, durationTurns = 1) => {
        const p = this.getPlayer(targetPlayerId);
        if (!p || p.board.length < 2) return false;
        const monsters = p.board;
        const snapshots = monsters.map((m) => ({
          keywords: (m.keywords || []).map((k) => ({ ...k })),
          shieldCharges: m.shieldCharges || 0,
          extraLivesRemaining: m.extraLivesRemaining || 0,
          activeScriptCardId:
            m.activeScriptCardId !== undefined
              ? m.activeScriptCardId
              : (this.loader.scripts.has(m.cardId) ? m.cardId : null),
        }));

        monsters.forEach((m, idx) => {
          if (!m.savedAbilityState) m.savedAbilityState = snapshots[idx];
          m.abilityRestoreTurns = Math.max(m.abilityRestoreTurns || 0, durationTurns);
        });

        let mixed = shuffle(snapshots);
        if (mixed.every((s, idx) => s === snapshots[idx])) {
          mixed = [...snapshots.slice(1), snapshots[0]];
        }
        monsters.forEach((m, idx) => {
          m.keywords = mixed[idx].keywords.map((k) => ({ ...k }));
          m.shieldCharges = mixed[idx].shieldCharges;
          m.extraLivesRemaining = mixed[idx].extraLivesRemaining;
          m.activeScriptCardId = mixed[idx].activeScriptCardId;
        });
        return true;
      },
      damageMonster: (uid, amount) => {
        const found = findMonster(uid);
        if (!found) return;
        this._applyDamageToMonster(found.ownerId, found.monster, amount, null);
      },
      healPlayer: (targetPlayerId, amount) => {
        const p = this.getPlayer(targetPlayerId);
        if (!p || amount <= 0) return;
        p.hp = Math.min(p.maxHp, p.hp + amount);
      },
      returnHandAndDraw: (targetPlayerId) => {
        const p = this.getPlayer(targetPlayerId);
        if (!p) return 0;
        const count = p.hand.length;
        if (count === 0) return 0;
        p.deck.push(...p.hand);
        p.hand = [];
        p.deck = shuffle(p.deck);
        for (let i = 0; i < count && p.deck.length > 0; i++) {
          p.hand.push(p.deck.shift());
        }
        this._log(`أعاد ${p.name} يده (${count}) إلى المجموعة وسحب ${p.hand.length} بطاقة جديدة`);
        return p.hand.length;
      },
      setNegateShield: (targetPlayerId, charges = 1) => {
        const tp = this.getPlayer(targetPlayerId);
        if (!tp) return;
        tp.negateCharges = Math.max(0, (tp.negateCharges || 0) + charges);
      },
      clearDebuffsAndCurses: (targetPlayerId) => {
        const tp = this.getPlayer(targetPlayerId);
        if (!tp) return;
        tp.curses = [];
        for (const m of tp.board) {
          m.silencedTurns = 0;
          m.cantAttackTurns = 0;
          if (m.tempAtk < 0) m.tempAtk = 0;
          if (m.turnTempAtk < 0) m.turnTempAtk = 0;
        }
      },
      stripEnemyBuffs: (targetPlayerId) => {
        const tp = this.getPlayer(targetPlayerId);
        if (!tp) return;
        for (const m of tp.board) {
          if (m.tempAtk > 0) m.tempAtk = 0;
          if (m.tempHp > 0) m.tempHp = 0;
          m.shieldCharges = 0;
        }
      },
      swapStats: (uid) => {
        const found = findMonster(uid);
        if (!found) return;
        const m = found.monster;
        const st = this.getMonsterStats(m);
        const newAtk = Math.max(1, st.hp);
        const newHp = Math.max(1, st.atk);
        m.tempAtk += (newAtk - st.atk);
        m.tempHp += (newHp - st.hp);
      },
      stealEnergy: (fromPid, toPid, amount = 2) => {
        const fp = this.getPlayer(fromPid);
        const tp = this.getPlayer(toPid);
        if (!fp || !tp || amount <= 0) return 0;
        if (!this._consumeStealAllowance(toPid)) return 0;
        const taken = Math.min(fp.energy, amount);
        fp.energy -= taken;
        tp.energy += taken;
        return taken;
      },
      swapHands: (pid1, pid2) => {
        const p1 = this.getPlayer(pid1);
        const p2 = this.getPlayer(pid2);
        if (!p1 || !p2) return false;
        const tmp = p1.hand;
        p1.hand = p2.hand;
        p2.hand = tmp;
        this._log(`تم تبديل اليد بين ${p1.name} و${p2.name}`);
        return true;
      },
      damagePlayer: (targetPlayerId, amount) => {
        const tp = this.getPlayer(targetPlayerId);
        if (!tp || amount <= 0) return;
        tp.hp = Math.max(0, tp.hp - amount);
        if (tp.hp <= 0) {
          this._eliminatePlayer(tp.id, 'ضرر سحر مباشر');
        }
      },
      undoLastMove: () => {
        if (!this.state.lastMoveSnapshot) return false;
        const snap = JSON.parse(this.state.lastMoveSnapshot);
        const keepLogs = Array.isArray(this.state.logs) ? [...this.state.logs] : [];
        const keepTurn = {
          turn: this.state.turn,
          round: this.state.round,
          turnInRound: this.state.turnInRound,
          activePlayerId: this.state.activePlayerId,
          turnStartedAt: this.state.turnStartedAt,
          status: this.state.status,
        };
        const undoCtx = this._activeUndoContext || null;
        for (const key of Object.keys(this.state)) {
          if (key === 'logs' || key === 'lastMoveSnapshot') continue;
          delete this.state[key];
        }
        Object.assign(this.state, snap);
        Object.assign(this.state, keepTurn);
        this.state.logs = keepLogs;
        this.state.lastMoveSnapshot = null;
        if (undoCtx) {
          const caster = this.getPlayer(undoCtx.playerId);
          if (caster) {
            const matchCard = (c) => (undoCtx.uid ? c.uid === undoCtx.uid : c.cardId === undoCtx.cardId);
            const hIdx = caster.hand.findIndex(matchCard);
            if (hIdx !== -1) {
              const [removed] = caster.hand.splice(hIdx, 1);
              if (!caster.graveyard.some((c) => undoCtx.uid && c.uid === undoCtx.uid)) {
                caster.graveyard.push(removed);
              }
            } else if (!caster.graveyard.some((c) => undoCtx.uid && c.uid === undoCtx.uid)) {
              caster.graveyard.push(undoCtx.card);
            }
            caster.energy = Math.max(0, (Number(caster.energy) || 0) - (Number(undoCtx.cost) || 0));
          }
        }
        return true;
      },
      addCurse: (targetPlayerId, curse) => {
        const p = this.getPlayer(targetPlayerId);
        if (!p) return;
        p.curses.push({ ...curse });
      },
      cloneStrongestAlly: (ownerId) => {
        const p = this.getPlayer(ownerId);
        if (!p || p.board.length === 0) return false;
        const maxBoard = this.loader.config.match.maxBoardMonsters || 6;
        if (p.board.length >= maxBoard) return false;
        const sorted = [...p.board].sort((a, b) => (b.baseAtk + b.baseHp) - (a.baseAtk + a.baseHp));
        const src = sorted[0];
        const copy = JSON.parse(JSON.stringify(src));
        copy.uid = `clone_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        copy.baseAtk = Math.max(0, Number(copy.baseAtk) || 0);
        copy.baseHp = Math.max(1, Number(copy.baseHp) || 1);
        copy.mutAtk = Number(copy.mutAtk) || 0;
        copy.mutHp = Number(copy.mutHp) || 0;
        copy.tempAtk = Number(copy.tempAtk) || 0;
        copy.tempHp = Number(copy.tempHp) || 0;
        copy.turnTempAtk = 0;
        copy.turnTempHp = 0;
        copy.damageTaken = Number(copy.damageTaken) || 0;
        copy.canAttack = false;
        copy.attacksUsedThisTurn = 0;
        p.board.push(copy);
        return true;
      },
      stealRandomCardFromHand: (fromId, toId) => {
        const src = this.getPlayer(fromId);
        const dst = this.getPlayer(toId);
        if (!src || !dst || src.hand.length === 0) return null;
        const maxHand = this.loader.config.match.maxHandSize;
        if (maxHand != null && dst.hand.length >= maxHand) {
          this._log(`لم تُسرق بطاقة من ${src.name} لأن يد ${dst.name} ممتلئة (${maxHand})`);
          return null;
        }
        if (!this._consumeStealAllowance(toId)) return null;
        const idx = Math.floor(Math.random() * src.hand.length);
        const [stolen] = src.hand.splice(idx, 1);
        dst.hand.push(stolen);
        this._log(`سرق ${dst.name} بطاقة ${stolen.name || stolen.cardId} من يد ${src.name}`);
        return stolen.name || stolen.cardId;
      },
      executeWeakestEnemy: (ownerId) => {
        const enemies = this.getEnemyIds(ownerId).flatMap((eid) => (this.getPlayer(eid)?.board || []).map((m) => ({ ...m, ownerId: eid })));
        if (enemies.length === 0) return null;
        const weakest = [...enemies].sort((a, b) => {
          const sa = this.getMonsterStats(a);
          const sb = this.getMonsterStats(b);
          return (sa.atk + sa.hp) - (sb.atk + sb.hp);
        })[0];
        const owner = this.getPlayer(weakest.ownerId);
        if (owner) {
          const idx = owner.board.findIndex((m) => m.uid === weakest.uid);
          if (idx >= 0) {
            const [dead] = owner.board.splice(idx, 1);
            owner.graveyard.push(dead);
            return dead.name || dead.cardId;
          }
        }
        return null;
      },
      drainEnemyHp: (ownerId, opponentId, amount) => {
        const p = this.getPlayer(ownerId);
        const op = this.getPlayer(opponentId);
        const amt = Math.max(0, Number(amount) || 0);
        if (!p || !op || amt <= 0) return 0;
        const actual = Math.min(op.hp, amt);
        op.hp = Math.max(0, op.hp - actual);
        p.hp = Math.min(p.maxHp || 25, p.hp + actual);
        if (op.hp <= 0) {
          this._eliminatePlayer(op.id, 'امتصاص صحة مباشر');
        }
        return actual;
      },
      randomizeEnemyBoardStats: (opponentId) => {
        const enemies = this.getPlayer(opponentId)?.board || [];
        let changed = 0;
        for (const m of enemies) {
          m.baseAtk = 1 + Math.floor(Math.random() * 6);
          m.baseHp = 1 + Math.floor(Math.random() * 6);
          m.maxHp = m.baseHp;
          m.dmgTaken = 0;
          changed += 1;
        }
        return changed;
      },

      moonlightHijack: (ownerId) => {
        const p = this.getPlayer(ownerId);
        const enemyIds = this.getEnemyIds(ownerId);
        if (!p) return 0;
        let drained = 0;
        const enemies = [];
        for (const eid of enemyIds) {
          const ep = this.getPlayer(eid);
          if (!ep) continue;
          const boardCount = ep.board.length;
          if (boardCount > 0) {
            const dmg = Math.min(2, boardCount);
            ep.hp = Math.max(0, (ep.hp || 0) - dmg);
            if (ep.hp <= 0) this._eliminatePlayer(eid, 'hp_zero');
            drained += dmg;
          }
          for (const m of ep.board) enemies.push(m);
        }
        enemies.sort((a, b) => {
          const sa = this.getMonsterStats(a);
          const sb = this.getMonsterStats(b);
          return (sb.atk + sb.hp) - (sa.atk + sa.hp);
        });
        // Weaken only top 2 enemies by 2 ATK via tempAtk
        for (const m of enemies.slice(0, 2)) {
          m.tempAtk = (Number(m.tempAtk) || 0) - 2;
        }
        if (drained > 0) {
          p.hp = Math.min(p.maxHp || 25, (p.hp || 0) + drained);
        }
        const strongest = enemies[0] || null;
        const maxHand = this.loader.config.match.maxHandSize;
        if (strongest && (maxHand == null || p.hand.length < maxHand)) {
          const st = this.getMonsterStats(strongest);
          const copyAtk = Math.max(1, Number(strongest.baseAtk) || st.atk || 2);
          const copyHp = Math.max(1, Number(strongest.baseHp) || st.maxHp || 2);
          p.hand.push({
            uid: `hijack_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            cardId: strongest.cardId,
            activeScriptCardId: strongest.activeScriptCardId || null,
            name: strongest.name,
            type: strongest.type || 'monster',
            rank: strongest.rank || 'A',
            family: strongest.family || 'general',
            cost: Math.max(0, Number(strongest.cost) || 3),
            baseAtk: copyAtk,
            baseHp: copyHp,
            mutationId: null,
            mutAtk: 0,
            mutHp: 0,
            tempAtk: 0,
            tempHp: 0,
            turnTempAtk: 0,
            turnTempHp: 0,
            damageTaken: 0,
            row: 'front',
            shieldCharges: 0,
            extraLivesRemaining: 0,
            revivedOnce: false,
            poisonStacks: 0,
            cantAttackTurns: 0,
            silencedTurns: 0,
            savedAbilityState: null,
            abilityRestoreTurns: 0,
            canAttack: false,
            attackedThisTurn: false,
            attacksUsedThisTurn: 0,
            keywords: [],
          });
        }
        this._log(`اختراق القمر: سحب ${drained} صحة وإضعاف اقوى وحشين${strongest ? ` ونسخ ${strongest.name} الى اليد` : ''}`);
        return drained;
      },
      hackEnemyBoard: (ownerId, atkDrop = 1, maxTargets = 2) => {
        const enemyIds = this.getEnemyIds(ownerId);
        const candidates = [];
        for (const eid of enemyIds) {
          const ep = this.getPlayer(eid);
          if (!ep) continue;
          for (const m of ep.board) candidates.push({ eid, m });
        }
        candidates.sort((a, b) => (b.m.atk || 0) - (a.m.atk || 0));
        let hit = 0;
        for (const c of candidates.slice(0, maxTargets)) {
          c.m.atk = Math.max(1, (c.m.atk || 1) - Math.max(1, atkDrop));
          hit += 1;
        }
        this._log(`تم اختراق ${hit} وحش للخصم وخفض هجومها بمقدار ${atkDrop}`);
        return hit;
      },
      grantTeamShield: (ownerId, charges = 1) => {
        const p = this.getPlayer(ownerId);
        if (!p) return 0;
        let count = 0;
        for (const m of p.board) {
          m.shieldCharges = Math.min(3, (m.shieldCharges || 0) + Math.max(1, charges));
          count += 1;
        }
        this._log(`حصل ${count} وحش في فريق ${p.name} على درع`);
        return count;
      },
      burnAllEnemies: (ownerId, dmg = 1) => {
        const enemyIds = this.getEnemyIds(ownerId);
        let hit = 0;
        for (const eid of enemyIds) {
          const ep = this.getPlayer(eid);
          if (!ep) continue;
          for (const m of [...ep.board]) {
            this._applyDamageToMonster(eid, m, Math.max(1, dmg), null);
            hit += 1;
          }
        }
        this._log(`أصابت النيران ${hit} وحش للخصم بضرر ${dmg}`);
        return hit;
      },
      drawCards: (ownerId, count = 1) => {
        for (let i = 0; i < Math.max(0, count); i++) this._drawOne(ownerId, { allowFatigue: false });
        return true;
      },
      grantEnergyAndDraw: (ownerId, energy = 1, draw = 1) => {
        const p = this.getPlayer(ownerId);
        if (!p) return;
        p.energy = Math.min(p.maxEnergy || 10, (p.energy || 0) + Math.max(0, energy));
        for (let i = 0; i < draw; i++) this._drawOne(ownerId, { allowFatigue: false });
        this._log(`${p.name} كسب +${energy} طاقة وسحب ${draw} بطاقة`);
      },
      freezeEnemyTurns: (ownerId, turns = 1, maxTargets = 1) => {
        const enemyIds = this.getEnemyIds(ownerId);
        const candidates = [];
        for (const eid of enemyIds) {
          const ep = this.getPlayer(eid);
          if (!ep) continue;
          for (const m of ep.board) candidates.push(m);
        }
        candidates.sort((a, b) => (b.atk || 0) - (a.atk || 0));
        let hit = 0;
        for (const m of candidates.slice(0, maxTargets)) {
          m.cantAttackTurns = Math.max(m.cantAttackTurns || 0, Math.max(1, turns));
          hit += 1;
        }
        this._log(`تم تقييد ${hit} وحش للخصم لمدة ${turns} جولة`);
        return hit;
      },
      swapStrongestWithWeakest: (ownerId) => {
        const p = this.getPlayer(ownerId);
        const enemyIds = this.getEnemyIds(ownerId);
        if (!p || p.board.length === 0) return false;
        const enemies = [];
        for (const eid of enemyIds) {
          const ep = this.getPlayer(eid);
          if (ep) enemies.push(...ep.board);
        }
        if (enemies.length === 0) return false;
        const strongE = [...enemies].sort((a, b) => (b.atk + b.hp) - (a.atk + a.hp))[0];
        const weakA = [...p.board].sort((a, b) => (a.atk + a.hp) - (b.atk + b.hp))[0];
        const eAtk = strongE.atk;
        const eHp = strongE.hp;
        strongE.atk = Math.max(1, weakA.atk);
        strongE.hp = Math.max(1, weakA.hp);
        weakA.atk = Math.min(8, Math.max(1, eAtk));
        weakA.hp = Math.min(9, Math.max(1, eHp));
        this._log(`تم تبديل إحصاءات ${weakA.name} مع ${strongE.name}`);
        return true;
      },
      copyEnemyStrongestToHand: (ownerId, opponentId) => {
        const p = this.getPlayer(ownerId);
        const op = this.getPlayer(opponentId);
        if (!p || !op || op.board.length === 0) return null;
        const maxHand = this.loader.config.match.maxHandSize;
        if (maxHand != null && p.hand.length >= maxHand) return null;
        const strongest = [...op.board].sort((a, b) => (b.baseAtk + b.baseHp) - (a.baseAtk + a.baseHp))[0];
        const copy = JSON.parse(JSON.stringify(strongest));
        copy.uid = `copy_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        copy.ownerId = String(ownerId);
        copy.baseAtk = Math.max(0, Number(copy.baseAtk) || 0);
        copy.baseHp = Math.max(1, Number(copy.baseHp) || 1);
        copy.mutAtk = Number(copy.mutAtk) || 0;
        copy.mutHp = Number(copy.mutHp) || 0;
        copy.tempAtk = 0;
        copy.tempHp = 0;
        copy.turnTempAtk = 0;
        copy.turnTempHp = 0;
        copy.damageTaken = 0;
        copy.canAttack = false;
        copy.attacksUsedThisTurn = 0;
        p.hand.push(copy);
        return copy.name || copy.cardId;
      },
      drainEnemyHp: (ownerId, opponentIdOrAmount = 1, maybeAmount = undefined) => {
        const p = this.getPlayer(ownerId);
        if (!p) return 0;
        if (maybeAmount !== undefined) {
          const op = this.getPlayer(opponentIdOrAmount);
          const amt = Math.max(0, Number(maybeAmount) || 0);
          if (!op || op.eliminated || amt <= 0) return 0;
          const actual = Math.min(op.hp, amt);
          op.hp = Math.max(0, op.hp - actual);
          p.hp = Math.min(p.maxHp || 25, (p.hp || 0) + actual);
          if (op.hp <= 0) this._eliminatePlayer(op.id, 'امتصاص صحة مباشر');
          return actual;
        }
        const amt = Math.max(0, Number(opponentIdOrAmount) || 0);
        if (amt <= 0) return 0;
        let drained = 0;
        for (const eid of this.getEnemyIds(ownerId)) {
          const ep = this.getPlayer(eid);
          if (!ep || ep.eliminated) continue;
          const dmg = Math.min(ep.hp, amt);
          ep.hp = Math.max(0, ep.hp - dmg);
          drained += dmg;
          if (ep.hp <= 0) this._eliminatePlayer(eid, 'نزيف مستمر');
        }
        if (drained > 0) p.hp = Math.min(p.maxHp || 25, (p.hp || 0) + drained);
        return drained;
      },
      drainEnemyEnergy: (ownerId, amount = 1) => {
        const p = this.getPlayer(ownerId);
        if (!p || amount <= 0) return 0;
        let taken = 0;
        for (const eid of this.getEnemyIds(ownerId)) {
          const ep = this.getPlayer(eid);
          if (!ep || ep.eliminated) continue;
          const delta = Math.min(ep.energy || 0, Math.max(1, Number(amount) || 1));
          ep.energy = Math.max(0, (ep.energy || 0) - delta);
          taken += delta;
        }
        if (taken > 0) p.energy = Math.min(p.maxEnergy || 20, (p.energy || 0) + taken);
        return taken;
      },
      weakenAllEnemies: (ownerId, atkDrop = 1, hpDrop = 0) => {
        let count = 0;
        for (const eid of this.getEnemyIds(ownerId)) {
          const ep = this.getPlayer(eid);
          if (!ep) continue;
          for (const em of [...ep.board]) {
            if (atkDrop) em.tempAtk = (Number(em.tempAtk) || 0) - Number(atkDrop);
            if (hpDrop) this._applyDamageToMonster(eid, em, Number(hpDrop), ownerId);
            count += 1;
          }
        }
        return count;
      },
      buffFamilyAllies: (ownerId, family, atkGain = 1, hpGain = 0) => {
        const p = this.getPlayer(ownerId);
        if (!p) return 0;
        let count = 0;
        for (const ally of p.board) {
          if (!family || ally.family === family) {
            ally.tempAtk = (Number(ally.tempAtk) || 0) + (Number(atkGain) || 0);
            ally.tempHp = (Number(ally.tempHp) || 0) + (Number(hpGain) || 0);
            count += 1;
          }
        }
        return count;
      },
      healAllAllies: (ownerId, amount = 1) => {
        const p = this.getPlayer(ownerId);
        if (!p || amount <= 0) return 0;
        let count = 0;
        for (const ally of p.board) {
          if ((ally.damageTaken || 0) > 0) {
            ally.damageTaken = Math.max(0, ally.damageTaken - Number(amount));
            count += 1;
          }
        }
        return count;
      },
      selfBuff: (selfMonster, atkGain = 0, hpGain = 0) => {
        if (!selfMonster) return;
        const found = findMonster(selfMonster.uid);
        const m = found ? found.monster : selfMonster;
        m.tempAtk = (Number(m.tempAtk) || 0) + (Number(atkGain) || 0);
        m.tempHp = (Number(m.tempHp) || 0) + (Number(hpGain) || 0);
      },
      poisonAllEnemies: (ownerId, stacks = 1) => {
        let count = 0;
        for (const eid of this.getEnemyIds(ownerId)) {
          const ep = this.getPlayer(eid);
          if (!ep) continue;
          for (const em of ep.board) {
            em.poisonStacks = (Number(em.poisonStacks) || 0) + Math.max(1, Number(stacks) || 1);
            count += 1;
          }
        }
        return count;
      },
      log: (text) => this._log(String(text)),
    };
  }

  _runHook(cardId, hookName, ownerId, self) {
    if (self && self.type === 'monster' && this.isSilenced(self)) return;
    const effectiveCardId =
      self && self.type === 'monster' && self.activeScriptCardId !== undefined
        ? self.activeScriptCardId
        : cardId;
    if (!effectiveCardId) return;
    const code = this.loader.scripts.get(effectiveCardId);
    if (!code) return;
    const timeoutMs = this.loader.config.match.scriptTimeoutMs || 50;
    try {
      runCardHook(code, hookName, this._makeScriptApi(ownerId), self, timeoutMs);
    } catch (err) {
      this._log(`خطأ في قدرة البطاقة ${effectiveCardId}: ${err.message}`);
    }
  }

  _triggerShadowLadyKillBuff() {
    for (const pid of this.state.order) {
      const p = this.getPlayer(pid);
      if (!p || p.eliminated) continue;
      const ladies = p.board.filter((m) => !this.isSilenced(m) && this.hasKeyword(m, 'mask_atk_on_kill'));
      for (const lady of ladies) {
        const bonus = this.getKeywordValue(lady, 'mask_atk_on_kill') || 1;
        const teamIds = (this.state.teams?.[this.getTeamOf(pid)] || [pid]).filter((id) => !this.getPlayer(id)?.eliminated);
        let buffed = 0;
        for (const tid of teamIds) {
          for (const ally of this.getPlayer(tid).board) {
            if (ally.family === 'mask') {
              ally.tempAtk += bonus;
              buffed += 1;
            }
          }
        }
        if (buffed > 0) {
          this._log(`${lady.name}: زاد ضرر وحوش mask (+${bonus})`);
        }
      }
    }
  }

  // Frontline monsters absorb excess damage (0 leak to player HP).
  // Backline monsters leak excess/overkill damage directly to the defending player's 25 HP!
  _applyDamageToMonster(ownerId, monster, amount, attackerPlayerId = null) {
    if (amount <= 0) return { killed: false };
    if (!this.isSilenced(monster) && monster.shieldCharges > 0) {
      monster.shieldCharges -= 1;
      this._log(`درع ${monster.name} امتص الضرر`);
      return { killed: false };
    }

    const beforeStats = this.getMonsterStats(monster);
    const excessDamage = Math.max(0, amount - beforeStats.hp);
    const safeAmt = Number.isFinite(Number(amount)) ? Number(amount) : 0;
    monster.damageTaken = (Number.isFinite(Number(monster.damageTaken)) ? Number(monster.damageTaken) : 0) + safeAmt;
    const afterStats = this.getMonsterStats(monster);

    if (afterStats.hp > 0 && safeAmt > 0 && !this.isSilenced(monster)) {
      this._runHook(monster.cardId, 'onDamaged', ownerId, monster);
    }

    if (afterStats.hp <= 0) {
      if (!this.isSilenced(monster) && (monster.extraLivesRemaining || 0) > 0) {
        monster.extraLivesRemaining -= 1;
        monster.damageTaken = Math.max(0, afterStats.maxHp - 1);
        this._log(`عاد ${monster.name} بصحة 1 (المتبقي ${monster.extraLivesRemaining + 1} أرواح)`);
        return { killed: false };
      }

      if (!this.isSilenced(monster) && this.hasKeyword(monster, 'revive_once') && !monster.revivedOnce) {
        monster.revivedOnce = true;
        monster.damageTaken = 0;
        this._log(`عاد ${monster.name} للحياة بالكامل (مرة واحدة)!`);
        return { killed: false };
      }

      const owner = this.getPlayer(ownerId);
      const idx = owner.board.findIndex((x) => x.uid === monster.uid);
      if (idx !== -1) {
        owner.board.splice(idx, 1);
        owner.graveyard.push(monster);
        if (attackerPlayerId && this.getPlayer(attackerPlayerId)?.stats) {
          this.getPlayer(attackerPlayerId).stats.monstersKilled += 1;
        }

        const isBackline = (monster.row || 'front') === 'back';
        if (isBackline && excessDamage > 0) {
          owner.hp = Math.max(0, owner.hp - excessDamage);
          if (attackerPlayerId && this.getPlayer(attackerPlayerId)?.stats) {
            this.getPlayer(attackerPlayerId).stats.damageDealtToPlayer += excessDamage;
          }
          this._log(`مات ${monster.name} وتسرب ${excessDamage} ضرر فائض لـ ${owner.name} (${owner.hp}/${owner.maxHp})`);
        } else {
          this._log(`مات ${monster.name}${excessDamage > 0 ? ' (الصف الامامي منع الضرر الفائض)' : ''}`);
        }

        this._runHook(monster.cardId, 'onDeath', ownerId, monster);
        this._triggerShadowLadyKillBuff();
        this._checkPlayerDeath();
        return { killed: true };
      }
    }
    return { killed: false };
  }

  _countFamilyInMatch(playerId, familyName) {
    const p = this.getPlayer(playerId);
    if (!p) return 0;
    return [...p.board, ...p.hand, ...p.graveyard].filter((c) => c.family === familyName).length;
  }

  playCard(playerId, cardUidOrQuery, preferredRow = 'front', context = {}) {
    if (this.syncClock()) return { ok: false, error: 'انتهى وقت دورك وانتقل الدور تلقائياً.' };
    if (this.state.status !== 'active') return { ok: false, error: 'المباراة منتهية.' };
    if (String(playerId) !== this.state.activePlayerId) return { ok: false, error: 'ليس دورك الآن.' };

    const player = this.getPlayer(playerId);
    const q = String(cardUidOrQuery || '').trim().toLowerCase();
    const handIdx = player.hand.findIndex(
      (c) => c.uid === cardUidOrQuery || c.cardId.toLowerCase() === q || c.name.toLowerCase() === q
    );
    if (handIdx === -1) return { ok: false, error: 'البطاقة غير موجودة في يدك.' };

    const card = player.hand[handIdx];
    const def = this.loader.cards.get(card.cardId);

    if (def?.cannotSummonDirectly) {
      return { ok: false, error: `لا يمكن استدعاء ${card.name} مباشرة! استعد قناع No Mask Man عبر The Mask أو The Lost Mask.` };
    }

    if (def?.requiresFamilyCount) {
      const req = def.requiresFamilyCount;
      const ownedInMatch = this._countFamilyInMatch(player.id, req.family);
      if (ownedInMatch < req.min) {
        return {
          ok: false,
          error: `لا يمكن استدعاء ${card.name} إلا عند امتلاك ${req.min} بطاقات من صنف ${req.family} في المباراة (${ownedInMatch}/${req.min}).`,
        };
      }
    }

    if (player.energy < card.cost) {
      return { ok: false, error: `طاقتك غير كافية (${player.energy}/${card.cost}).` };
    }

    let targetRow = preferredRow === 'back' ? 'back' : 'front';
    if (card.type === 'monster') {
      const avail = this.getRowAvailability(player.id);
      if (!avail.frontFree && !avail.backFree) {
        return { ok: false, error: 'الساحة ممتلئة بالكامل (3 أمام + 3 خلف).' };
      }
      if (targetRow === 'front' && !avail.frontFree) targetRow = 'back';
      if (targetRow === 'back' && !avail.backFree) targetRow = 'front';
    }

    // Save snapshot before applying this move (unless this card itself is an undo card)
    const isUndoCard = Boolean(def?.isUndoCard) || ['dio_rewind', 'md_null_void', 'yui_uno_reverse', 'cn_prismo'].includes(card.cardId);
    if (isUndoCard && !this.state.lastMoveSnapshot) {
      return { ok: false, error: 'لا توجد حركة سابقة في هذا الدور للتراجع عنها.' };
    }
    if (!isUndoCard) {
      const snapCopy = { ...this.state };
      delete snapCopy.lastMoveSnapshot;
      delete snapCopy.logs;
      this.state.lastMoveSnapshot = JSON.stringify(snapCopy);
    }

    player.energy -= card.cost;
    player.hand.splice(handIdx, 1);
    player.lastPlayedCardId = card.cardId;

    // Check opponent negate shield for magic/support cards
    if (card.type !== 'monster' && !isUndoCard) {
      const negatorId = this.getEnemyIds(player.id).find((eid) => (this.getPlayer(eid)?.negateCharges || 0) > 0);
      if (negatorId) {
        const negator = this.getPlayer(negatorId);
        negator.negateCharges -= 1;
        player.graveyard.push(card);
        this._log(`${negator.name} ألغى تأثير بطاقة ${card.name}`);
        return { ok: true, card, negated: true };
      }
    }

    this._pendingScriptContext = context || {};
    this._activeUndoContext = isUndoCard
      ? { playerId: player.id, uid: card.uid, cardId: card.cardId, card: { ...card }, cost: card.cost }
      : null;
    try {
      if (card.type === 'monster') {
        card.row = targetRow;
        card.canAttack = (this.state.round || 1) >= 2;
        card.attackedThisTurn = false;
        card.attacksUsedThisTurn = 0;
        player.board.push(card);
        if (player.stats) player.stats.monstersPlayed += 1;
        const rowLabel = targetRow === 'front' ? 'الأمام' : 'الخلف';
        this._log(`نزل ${card.name} في صف ${rowLabel} (${card.cost} طاقة)`);
        this._runHook(card.cardId, 'onPlay', player.id, card);
      } else {
        player.graveyard.push(card);
        this._log(`فعّل ${player.name} بطاقة ${card.name} (${card.cost} طاقة)`);
        this._applyBuiltInCardEffect(player.id, def);
        this._runHook(card.cardId, 'onPlay', player.id, card);
      }
    } finally {
      this._pendingScriptContext = null;
      this._activeUndoContext = null;
    }

    this._checkPlayerDeath();
    return { ok: true, card };
  }

  _applyBuiltInCardEffect(ownerId, def) {
    const eff = def?.effect;
    if (!eff) return;
    const owner = this.getPlayer(ownerId);
    const opp = this.getPlayer(this.getOpponentId(ownerId));

    if (eff.action === 'buffAllAllies') {
      for (const m of owner.board) {
        m.tempAtk += eff.atk || 0;
        m.tempHp += eff.hp || 0;
      }
      this._log(`تعززت وحوش ${owner.name} بـ +${eff.atk || 0}/+${eff.hp || 0}`);
    } else if (eff.action === 'gainEnergyAndDraw') {
      owner.energy += eff.energy || 0;
      for (let i = 0; i < (eff.draw || 0); i++) this._drawOne(owner.id, { allowFatigue: false });
      this._log(`كسب ${owner.name} +${eff.energy || 0} طاقة`);
    } else if (eff.action === 'damageAllEnemies' && opp) {
      for (const eid of this.getEnemyIds(ownerId)) {
        const ep = this.getPlayer(eid);
        for (const m of [...ep.board]) {
          this._applyDamageToMonster(eid, m, eff.damage || 1, ownerId);
        }
        if (eff.applyCurse) {
          ep.curses.push({ ...eff.applyCurse });
        }
      }
    }
  }

  getValidTargets(playerId, attacker = null) {
    const enemyIds = this.getEnemyIds(playerId);
    const ignoreFront = attacker ? this.hasKeyword(attacker, 'ignore_frontline') : false;

    const monsters = [];
    const directTargets = [];

    for (const eid of enemyIds) {
      const ep = this.getPlayer(eid);
      if (!ep || ep.eliminated) continue;
      const front = this.getRowMonsters(eid, 'front');
      const back = this.getRowMonsters(eid, 'back');

      if (front.length === 0 && back.length === 0) {
        directTargets.push(eid);
        continue;
      }

      if (ignoreFront) {
        const allM = [...front, ...back];
        const guards = allM.filter((m) => this.hasKeyword(m, 'guard'));
        const picked = guards.length > 0 ? guards : allM;
        for (const m of picked) monsters.push({ ...m, ownerId: eid });
      } else if (front.length > 0) {
        const frontGuards = front.filter((m) => this.hasKeyword(m, 'guard'));
        const picked = frontGuards.length > 0 ? frontGuards : front;
        for (const m of picked) monsters.push({ ...m, ownerId: eid });
      } else {
        const backGuards = back.filter((m) => this.hasKeyword(m, 'guard'));
        const picked = backGuards.length > 0 ? backGuards : back;
        for (const m of picked) monsters.push({ ...m, ownerId: eid });
      }
    }

    let targetRow = 'player';
    if (monsters.length > 0) {
      if (ignoreFront) targetRow = 'any';
      else if (monsters.some((m) => (m.row || 'front') === 'front')) targetRow = 'front';
      else targetRow = 'back';
    }
    return {
      canHitPlayer: directTargets.length > 0,
      directTargets,
      targetRow,
      monsters,
    };
  }

  attack(playerId, attackerUid, targetUidOrPlayer, { miniGameSuccess = true } = {}) {
    if (this.syncClock()) return { ok: false, error: 'انتهى وقت دورك وانتقل الدور تلقائياً.' };
    if (this.state.status !== 'active') return { ok: false, error: 'المباراة منتهية.' };
    if (String(playerId) !== this.state.activePlayerId) return { ok: false, error: 'ليس دورك الآن.' };

    if ((this.state.round || 1) <= 1) {
      return { ok: false, error: 'لا يمكن الهجوم في الجولة الأولى لكل لاعب.' };
    }

    const player = this.getPlayer(playerId);
    const attacker = player.board.find((m) => m.uid === attackerUid);
    if (!attacker) return { ok: false, error: 'الوحش المهاجم غير موجود على طاولتك.' };

    if ((attacker.cantAttackTurns || 0) > 0) {
      return { ok: false, error: `هذا الوحش ممنوع من الهجوم (${attacker.cantAttackTurns} جولة متبقية).` };
    }
    const ranks = this.loader.config.ranks || ['F', 'E', 'D', 'C', 'B', 'A', 'S', 'SS', 'SSS'];
    const atkRankIdx = ranks.indexOf(attacker.rank);
    const blockedByCurse = (player.curses || []).some(
      (c) => c.preventAttackBelowRank && atkRankIdx !== -1 && atkRankIdx < ranks.indexOf(c.preventAttackBelowRank)
    );
    if (blockedByCurse) {
      return { ok: false, error: 'وحوشك الأقل من التصنيف المحدد ممنوعة من الهجوم حالياً.' };
    }

    const maxAttacks = this.getMaxAttacks(attacker);
    const used = attacker.attacksUsedThisTurn || (attacker.attackedThisTurn ? 1 : 0);
    if (!attacker.canAttack || used >= maxAttacks) {
      return { ok: false, error: 'هذا الوحش لا يستطيع الهجوم في هذا الدور.' };
    }

    const targets = this.getValidTargets(playerId, attacker);
    const isDirect =
      targetUidOrPlayer === 'PLAYER' ||
      targetUidOrPlayer === 'HEARTS' ||
      String(targetUidOrPlayer).startsWith('PLAYER:');

    let directOppId = null;
    if (isDirect) {
      if (!targets.canHitPlayer) {
        return { ok: false, error: 'لا يمكنك مهاجمة اللاعب مباشرة طالما لديه وحوش في الصفوف.' };
      }
      if (String(targetUidOrPlayer).startsWith('PLAYER:')) {
        const reqId = String(targetUidOrPlayer).slice(7);
        if (!targets.directTargets.includes(reqId)) {
          return { ok: false, error: 'هذا الخصم لديه وحوش تحميه.' };
        }
        directOppId = reqId;
      } else {
        directOppId = targets.directTargets[0];
      }
    } else {
      const target = targets.monsters.find((m) => m.uid === targetUidOrPlayer);
      if (!target) {
        return { ok: false, error: 'هدف غير صالح (يجب القضاء على الصف الأمامي أولاً).' };
      }
    }

    attacker.attacksUsedThisTurn = used + 1;
    attacker.attackedThisTurn = attacker.attacksUsedThisTurn >= maxAttacks;

    if (!miniGameSuccess) {
      player.attackMissStreak = (player.attackMissStreak || 0) + 1;
      this._log(`فشل هجوم ${attacker.name} في التحدي — ارتفع تعزيز فرصتك القادمة (${player.attackMissStreak})`);
      return { ok: true, hit: false, missStreak: player.attackMissStreak };
    }

    const rageBonus = (player.attackMissStreak || 0) >= 2 ? 2 : 0;
    player.attackMissStreak = 0;

    const atkStats = this.getMonsterStats(attacker);
    const totalDmg = atkStats.atk + rageBonus;

    const triggerHalfMaskHeal = () => {
      for (const pid of this.state.order) {
        const p = this.getPlayer(pid);
        if (!p || p.eliminated) continue;
        const healers = p.board.filter((m) => !this.isSilenced(m) && this.hasKeyword(m, 'heal_allies_on_attack'));
        const teamIds = (this.state.teams?.[this.getTeamOf(pid)] || [pid]).filter((id) => !this.getPlayer(id)?.eliminated);
        for (const h of healers) {
          const amt = this.getKeywordValue(h, 'heal_allies_on_attack') || 1;
          for (const tid of teamIds) {
            for (const ally of this.getPlayer(tid).board) {
              if (ally.damageTaken > 0) {
                ally.damageTaken = Math.max(0, ally.damageTaken - amt);
              }
            }
          }
        }
      }
    };

    if (isDirect) {
      const opp = this.getPlayer(directOppId);
      opp.hp = Math.max(0, opp.hp - totalDmg);
      if (player.stats) player.stats.damageDealtToPlayer += totalDmg;
      this._log(`هاجم ${attacker.name} صحة ${opp.name} بـ ${totalDmg} ضرر (${opp.hp}/${opp.maxHp})`);
      triggerHalfMaskHeal();
      this._checkPlayerDeath();
      return { ok: true, hit: true, rageBonus };
    }

    const targetMeta = targets.monsters.find((m) => m.uid === targetUidOrPlayer);
    const oppId = targetMeta.ownerId;
    const opp = this.getPlayer(oppId);
    const target = opp.board.find((m) => m.uid === targetMeta.uid);

    let effectiveDmg = totalDmg;
    const rankBIdx = ranks.indexOf('B');
    const targetRankIdx = ranks.indexOf(target.rank);
    if (this.hasKeyword(attacker, 'insta_kill_below_b') && targetRankIdx !== -1 && targetRankIdx < rankBIdx) {
      const tStats = this.getMonsterStats(target);
      effectiveDmg = Math.max(effectiveDmg, tStats.hp);
      this._log(`${attacker.name} (${effectiveDmg}) قضى على ${target.name} بضربة واحدة!`);
    } else {
      this._log(`${attacker.name} (${effectiveDmg}) هاجم ${target.name}${rageBonus ? ' [تعزيز الفشل +2]' : ''}`);
    }

    // One-way attack: only the target takes damage (no counter-attack damage)
    const dmgRes = this._applyDamageToMonster(oppId, target, effectiveDmg, playerId);

    if (dmgRes.killed && this.hasKeyword(attacker, 'full_heal_on_kill') && player.board.some((x) => x.uid === attacker.uid)) {
      attacker.damageTaken = 0;
      this._log(`استعاد ${attacker.name} كامل صحته بعد القتل!`);
    }

    if (this.hasKeyword(attacker, 'poison') && opp.board.some((x) => x.uid === target.uid)) {
      target.poisonStacks += this.getKeywordValue(attacker, 'poison');
      this._log(`أصيب ${target.name} بالسم`);
    }

    if (this.hasKeyword(attacker, 'lifesteal') && effectiveDmg > 0) {
      if (attacker.damageTaken > 0) {
        attacker.damageTaken = Math.max(0, attacker.damageTaken - 1);
      } else if (player.hp < player.maxHp) {
        player.hp = Math.min(player.maxHp, player.hp + 2);
        this._log(`استعاد ${player.name} +2 صحة`);
      }
    }

    triggerHalfMaskHeal();
    return { ok: true, hit: true, rageBonus };
  }

  _drawOne(playerId, { allowFatigue = true } = {}) {
    const p = this.getPlayer(playerId);
    if (!p || p.eliminated) return;
    if (p.deck.length === 0) {
      if (!allowFatigue) {
        this._log(`مجموعة ${p.name} فارغة — لم يتم سحب بطاقة إضافية`);
        return;
      }
      if (this.loader.config.match.fatigueEnabled) {
        p.fatigueCounter += 1;
        p.hp = Math.max(0, p.hp - p.fatigueCounter);
        this._log(`نفاد المجموعة — فقد ${p.name} ${p.fatigueCounter} صحة (${p.hp}/${p.maxHp})`);
        this._checkPlayerDeath();
      } else {
        this._eliminatePlayer(playerId, 'deck_out');
      }
      return;
    }
    const nextCard = p.deck.shift();
    const maxHand = this.loader.config.match.maxHandSize;
    if (maxHand == null || p.hand.length < maxHand) {
      p.hand.push(nextCard);
    } else {
      p.graveyard.push(nextCard);
      this._log(`يد ${p.name} ممتلئة — احترقت ${nextCard.name}`);
    }
  }

  moveMonsterRow(playerId, monsterUid, cost = 5) {
    if (this.syncClock()) return { ok: false, error: 'انتهى وقت دورك وانتقل الدور تلقائياً.' };
    if (this.state.status !== 'active') return { ok: false, error: 'المباراة منتهية.' };
    if (String(playerId) !== this.state.activePlayerId) return { ok: false, error: 'ليس دورك الآن.' };
    const player = this.getPlayer(playerId);
    const m = player.board.find((x) => x.uid === monsterUid);
    if (!m) return { ok: false, error: 'الوحش غير موجود في ساحتك.' };
    if ((player.energy || 0) < cost) {
      return { ok: false, error: `طاقتك غير كافية لتغيير الصف (${player.energy}/${cost}).` };
    }
    const fromRow = m.row === 'back' ? 'back' : 'front';
    const toRow = fromRow === 'front' ? 'back' : 'front';
    const avail = this.getRowAvailability(player.id);
    if (toRow === 'front' && !avail.frontFree) return { ok: false, error: 'الصف الأمامي ممتلئ (3/3).' };
    if (toRow === 'back' && !avail.backFree) return { ok: false, error: 'الصف الخلفي ممتلئ (3/3).' };
    player.energy -= cost;
    m.row = toRow;
    const toLabel = toRow === 'front' ? 'الأمام' : 'الخلف';
    this._log(`${player.name} نقل ${m.name} إلى صف ${toLabel} (-${cost} طاقة)`);
    return { ok: true, monster: m, fromRow, toRow, cost };
  }

  sacrificeMonster(playerId, monsterUid) {
    if (this.syncClock()) return { ok: false, error: 'انتهى وقت دورك وانتقل الدور تلقائياً.' };
    if (this.state.status !== 'active') return { ok: false, error: 'المباراة منتهية.' };
    if (String(playerId) !== this.state.activePlayerId) return { ok: false, error: 'ليس دورك الآن.' };
    const player = this.getPlayer(playerId);
    const idx = player.board.findIndex((x) => x.uid === monsterUid);
    if (idx === -1) return { ok: false, error: 'الوحش غير موجود في ساحتك.' };
    const [m] = player.board.splice(idx, 1);
    player.graveyard.push(m);
    this._log(`${player.name} دمّر وحشه ${m.name} بنفسه لإخلاء الساحة`);
    this._runHook(m.cardId, 'onDeath', player.id, m);
    this._checkPlayerDeath();
    return { ok: true, monster: m };
  }

  endTurn(playerId, { skipClockSync = false } = {}) {
    if (!skipClockSync && this.syncClock()) return { ok: false, error: 'انتهى وقت دورك وانتقل الدور تلقائياً.' };
    if (this.state.status !== 'active') return { ok: false, error: 'المباراة منتهية.' };
    if (String(playerId) !== this.state.activePlayerId) return { ok: false, error: 'ليس دورك الآن.' };

    const endingPlayer = this.getPlayer(playerId);
    for (const m of [...endingPlayer.board]) {
      m.turnTempAtk = 0;
      m.turnTempHp = 0;
      if ((m.cantAttackTurns || 0) > 0) m.cantAttackTurns -= 1;
      if ((m.silencedTurns || 0) > 0) m.silencedTurns -= 1;
      if ((m.abilityRestoreTurns || 0) > 0) {
        m.abilityRestoreTurns -= 1;
        if (m.abilityRestoreTurns === 0 && m.savedAbilityState) {
          m.keywords = m.savedAbilityState.keywords.map((k) => ({ ...k }));
          m.shieldCharges = m.savedAbilityState.shieldCharges;
          m.extraLivesRemaining = m.savedAbilityState.extraLivesRemaining || 0;
          m.activeScriptCardId = m.savedAbilityState.activeScriptCardId;
          m.savedAbilityState = null;
        }
      }
      if (m.poisonStacks > 0 && this.state.status === 'active') {
        this._applyDamageToMonster(endingPlayer.id, m, m.poisonStacks, null);
      }
      if (!this.isSilenced(m) && this.state.status === 'active' && endingPlayer.board.some((x) => x.uid === m.uid)) {
        for (const kw of m.keywords || []) {
          if (kw.id === 'aura_bleed_enemies') {
            const dmg = Math.max(1, Number(kw.value) || 1);
            for (const eid of this.getEnemyIds(endingPlayer.id)) {
              const ep = this.getPlayer(eid);
              if (!ep) continue;
              for (const em of [...ep.board]) this._applyDamageToMonster(eid, em, dmg, endingPlayer.id);
            }
          }
        }
        this._runHook(m.cardId, 'onTurnEnd', endingPlayer.id, m);
      }
    }
    if (this.state.status !== 'active') return { ok: true };

    const aliveOrder = this.getAliveOrder();
    const curIdx = aliveOrder.indexOf(String(playerId));
    const nextId = aliveOrder[(curIdx + 1) % aliveOrder.length];
    const nextPlayer = this.getPlayer(nextId);

    this.state.activePlayerId = nextId;
    this.state.turn += 1;
    this.state.turnStartedAt = Date.now();
    this.state.lastMoveSnapshot = null;
    nextPlayer.clockMs = ((this.loader.config.match.turnClockSeconds || 300) + (Number(nextPlayer.extraClockSeconds) || 0)) * 1000;

    if ((this.state.turnInRound || 1) < aliveOrder.length) {
      this.state.turnInRound = (this.state.turnInRound || 1) + 1;
    } else {
      const completedRound = this.state.round || 1;
      this.state.turnInRound = 1;
      this.state.round = completedRound + 1;

      let healedCount = 0;
      for (const pid of aliveOrder) {
        for (const m of this.getPlayer(pid).board) {
          if (m.damageTaken > 0) {
            m.damageTaken = Math.max(0, m.damageTaken - 2);
            healedCount += 1;
          }
        }
      }
      if (healedCount > 0) {
        this._log(`نهاية الجولة ${completedRound}: استعاد ${healedCount} وحش +2 صحة (ريجن)`);
      } else {
        this._log(`بدأت الجولة ${this.state.round}`);
      }
    }

    if ((this.state.round || 1) >= 10 && this.state.status === 'active') {
      const sdDmg = 2;
      nextPlayer.hp = Math.max(0, nextPlayer.hp - sdDmg);
      this._log(`الموت المفاجئ (الجولة ${this.state.round}): خسر ${nextPlayer.name} -${sdDmg} صحة (${nextPlayer.hp}/${nextPlayer.maxHp})`);
      if (nextPlayer.hp <= 0) {
        this._eliminatePlayer(nextPlayer.id, 'الموت المفاجئ');
        if (this.state.status !== 'active') return { ok: true, suddenDeath: true };
      }
    }

    const cfg = this.loader.config.match;
    nextPlayer.maxEnergy = cfg.maxEnergy;
    let energyPenalty = 0;

    const remainingCurses = [];
    for (const curse of nextPlayer.curses) {
      if (curse.damageAllBoardOnTurnStart) {
        for (const m of [...nextPlayer.board]) {
          this._applyDamageToMonster(nextId, m, curse.damageAllBoardOnTurnStart, null);
        }
      }
      if (curse.energyPenalty) energyPenalty += curse.energyPenalty;
      curse.duration -= 1;
      if (curse.duration > 0) remainingCurses.push(curse);
    }
    nextPlayer.curses = remainingCurses;
    nextPlayer.energy = Math.max(0, nextPlayer.maxEnergy - energyPenalty);

    // Persistent aura_energy_lock from living enemy monsters
    for (const eid of this.getEnemyIds(nextId)) {
      const ep = this.getPlayer(eid);
      if (!ep) continue;
      for (const em of ep.board) {
        if (this.isSilenced(em)) continue;
        for (const kw of em.keywords || []) {
          if (kw.id === 'aura_energy_lock') {
            const drain = Math.max(1, Number(kw.value) || 1);
            nextPlayer.energy = Math.max(0, nextPlayer.energy - drain);
          }
        }
      }
    }

    for (const m of [...nextPlayer.board]) {
      m.canAttack = (this.state.round || 1) >= 2;
      m.attackedThisTurn = false;
      m.attacksUsedThisTurn = 0;
      if (!this.isSilenced(m) && this.state.status === 'active') {
        for (const kw of m.keywords || []) {
          if (kw.id === 'aura_regen_self' && (m.damageTaken || 0) > 0) {
            m.damageTaken = Math.max(0, m.damageTaken - Math.max(1, Number(kw.value) || 1));
          }
        }
        this._runHook(m.cardId, 'onTurnStart', nextId, m);
      }
    }

    if (this.state.status === 'active') {
      this._drawOne(nextId);
    }

    return { ok: true };
  }

  forfeit(playerId) {
    if (this.state.status !== 'active') return { ok: false, error: 'المباراة منتهية بالفعل.' };
    const loser = this.getPlayer(playerId);
    if (!loser) return { ok: false, error: 'اللاعب غير موجود.' };
    this._eliminatePlayer(playerId, 'forfeit');
    if (this.state.status === 'finished') {
      const winNames = (this.state.winnerIds || []).map((id) => this.getPlayer(id)?.name).filter(Boolean).join(' و ');
      this._log(`انسحب ${loser.name} — الفائز: ${winNames}`);
    } else {
      this._log(`انسحب ${loser.name} من الفريق`);
    }
    return { ok: true };
  }
}

module.exports = { BattleEngine };
