class BotAI {
  static playTurn(engine, botId) {
    if (!engine?.state || engine.state.status !== 'active') return;
    if (engine.state.activePlayerId !== String(botId)) return;

    const bot = engine.getPlayer(botId);
    if (!bot) return;

    try {

    // 1. Play cards: put guards & higher-HP monsters in Frontline, others in Backline
    let safety = 0;
    while (engine.state.status === 'active' && safety < 10) {
      safety += 1;
      const avail = engine.getRowAvailability(botId);
      const canPlaceMonster = avail.frontFree || avail.backFree;

      const playable = bot.hand.filter((c) => {
        if (c.cost > bot.energy) return false;
        if (c.type === 'monster' && !canPlaceMonster) return false;
        return true;
      });
      if (playable.length === 0) break;

      playable.sort((a, b) => {
        const aBoost = a.cardId === 'business_cat' ? 100 : 0;
        const bBoost = b.cardId === 'business_cat' ? 100 : 0;
        if (aBoost !== bBoost) return bBoost - aBoost;
        return b.cost - a.cost;
      });

      const chosen = playable[0];
      let row = 'front';
      if (chosen.type === 'monster') {
        const isTank = (chosen.keywords || []).some((k) => k.id === 'guard') || chosen.baseHp >= 6;
        row = isTank ? (avail.frontFree ? 'front' : 'back') : (avail.backFree && avail.frontCount >= 2 ? 'back' : 'front');
      }
      const res = engine.playCard(botId, chosen.uid, row);
      if (!res.ok) break;
    }

    // 2. Attack with ready monsters
    let atkSafety = 0;
    while (engine.state.status === 'active' && (engine.state.round || 1) >= 2 && atkSafety < 16) {
      atkSafety += 1;
      const ready = bot.board.filter((m) => {
        const maxAtk = engine.getMaxAttacks(m);
        const used = m.attacksUsedThisTurn || 0;
        return m.canAttack && used < maxAtk && (m.cantAttackTurns || 0) === 0;
      });
      if (ready.length === 0) break;

      const attacker = ready[0];
      const targets = engine.getValidTargets(botId);
      const botAccuracy = Math.min(0.96, 0.78 + (bot.attackMissStreak || 0) * 0.1);
      const miniGameSuccess = Math.random() < botAccuracy;

      let res;
      if (targets.monsters.length > 0) {
        const atkStats = engine.getMonsterStats(attacker);
        const sortedTargets = [...targets.monsters].sort((a, b) => {
          const sa = engine.getMonsterStats(a);
          const sb = engine.getMonsterStats(b);
          const aKill = sa.hp <= atkStats.atk ? 1 : 0;
          const bKill = sb.hp <= atkStats.atk ? 1 : 0;
          if (aKill !== bKill) return bKill - aKill;
          return sb.atk - sa.atk;
        });
        res = engine.attack(botId, attacker.uid, sortedTargets[0].uid, { miniGameSuccess });
      } else if (targets.canHitPlayer) {
        res = engine.attack(botId, attacker.uid, 'PLAYER', { miniGameSuccess });
      } else {
        break;
      }
      if (!res || !res.ok) break;
    }

    } catch (err) {
      console.error('[BotAI ERROR]', err?.message || err);
    } finally {
      // 3. Always end BOT turn even if a card effect throws so matches never hang
      try {
        if (engine.state.status === 'active' && engine.state.activePlayerId === String(botId)) {
          engine.endTurn(botId);
        }
      } catch (endErr) {
        console.error('[BotAI END TURN ERROR]', endErr?.message || endErr);
      }
    }
  }
}

module.exports = { BotAI };
