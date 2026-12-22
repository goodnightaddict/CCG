const state = {
  user: null,
  stats: null,
  allCards: [],
  collection: [],
  selectedAttackerUid: null,
  battlePollTimer: null,
  currentBattle: null,
  lbBy: 'wins',
};

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 3200) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), ms);
}

async function api(path, opts = {}) {
  try {
    const res = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, error: data.error || 'حدث خطأ' };
    return { ok: true, status: res.status, ...data };
  } catch {
    return { ok: false, error: 'تعذر الاتصال بالخادم.' };
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const RANK_ORDER = { SSS: 9, SS: 8, S: 7, A: 6, B: 5, C: 4, D: 3, E: 2, F: 1 };
let soundEnabled = localStorage.getItem('ccg_sfx') !== '0';
let audioCtx = null;


// --- MASTER DUEL REAL AUDIO ENGINE (BGM + SPLIT SFX + SYNTH FALLBACK) ---
const MD_SFX_FILES = {
  turn: '/audio/sfx_turn.mp3',
  hit: '/audio/sfx_hit.mp3',
  shatter: '/audio/sfx_shatter.mp3',
  click: '/audio/sfx_click.mp3',
  play: '/audio/sfx_play.mp3',
  notify: '/audio/sfx_play.mp3',
  buy: '/audio/sfx_play.mp3',
  sell: '/audio/sfx_play.mp3',
  win: '/audio/sfx_win.mp3',
  rare: '/audio/sfx_win.mp3',
  craft: '/audio/sfx_win.mp3',
};
let _mdBgm = null;
let _mdBgmUnlocked = false;
let _mdAudioWarned = false;

function _ensureMdBgm() {
  if (_mdBgm || typeof Audio === 'undefined') return _mdBgm;
  try {
    _mdBgm = new Audio('/audio/bgm_masterduel.mp3?v=49');
    _mdBgm.loop = true;
    _mdBgm.preload = 'auto';
    _mdBgm.volume = 0.25;
  } catch {}
  return _mdBgm;
}

function syncMdBgmState() {
  const bgm = _ensureMdBgm();
  if (!bgm) return;
  try {
    if (soundEnabled) {
      const p = bgm.play();
      if (p && p.catch) {
        p.then(() => { _mdBgmUnlocked = true; }).catch((err) => {
          if (!_mdAudioWarned) { _mdAudioWarned = true; console.warn('[BGM]', err?.message || err); }
        });
      }
    } else {
      bgm.pause();
    }
  } catch {}
}

function playSynthSfx(type) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    const playTone = (freq, dur, gainVal = 0.08, wave = 'triangle', delay = 0) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = wave;
      o.frequency.setValueAtTime(freq, now + delay);
      g.gain.setValueAtTime(gainVal, now + delay);
      g.gain.exponentialRampToValueAtTime(0.001, now + delay + dur);
      o.connect(g);
      g.connect(audioCtx.destination);
      o.start(now + delay);
      o.stop(now + delay + dur);
    };
    if (type === 'play' || type === 'buy' || type === 'sell') { playTone(380, 0.08, 0.07, 'triangle', 0); playTone(580, 0.12, 0.06, 'sine', 0.04); }
    else if (type === 'hit') { playTone(180, 0.16, 0.12, 'sawtooth', 0); playTone(520, 0.12, 0.06, 'triangle', 0.03); }
    else if (type === 'shatter') { playTone(150, 0.14, 0.12, 'sawtooth', 0); playTone(92, 0.24, 0.11, 'triangle', 0.03); }
    else if (type === 'miss' || type === 'lose') { playTone(220, 0.22, 0.09, 'sawtooth', 0); playTone(150, 0.26, 0.08, 'triangle', 0.1); }
    else if (type === 'turn') { playTone(440, 0.1, 0.07, 'sine', 0); playTone(660, 0.15, 0.07, 'sine', 0.08); }
    else if (type === 'win' || type === 'rare' || type === 'craft') { playTone(523, 0.14, 0.09, 'triangle', 0); playTone(659, 0.14, 0.09, 'triangle', 0.11); playTone(784, 0.26, 0.1, 'triangle', 0.22); }
    else if (type === 'notify') { playTone(660, 0.08, 0.05, 'sine', 0); playTone(880, 0.12, 0.05, 'sine', 0.06); }
    else if (type === 'click') { playTone(480, 0.04, 0.035, 'triangle', 0); }
  } catch {}
}

function playMdRealSfx(type) {
  const src = MD_SFX_FILES[type];
  if (!src || typeof Audio === 'undefined') {
    playSynthSfx(type);
    return;
  }
  try {
    const inst = new Audio(src);
    inst.volume = type === 'click' ? 0.35 : (type === 'hit' || type === 'shatter' ? 0.7 : 0.55);
    const p = inst.play();
    if (p && p.catch) {
      p.catch(() => { playSynthSfx(type); });
    }
  } catch {
    playSynthSfx(type);
  }
}

function initMdAudioUnlock() {
  if (typeof document === 'undefined' || !document.addEventListener) return;
  const unlock = () => {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume().catch(() => {});
    } catch {}
    syncMdBgmState();
    if (_mdBgmUnlocked) {
      document.removeEventListener('click', unlock);
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('keydown', unlock);
    }
  };
  document.addEventListener('click', unlock, { passive: true });
  document.addEventListener('pointerdown', unlock, { passive: true });
  document.addEventListener('keydown', unlock, { passive: true });
}

function sfx(type) {
  if (!soundEnabled) return;
  playMdRealSfx(type);
  return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    const playTone = (freq, dur, gainVal = 0.08, wave = 'triangle', delay = 0) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = wave;
      o.frequency.setValueAtTime(freq, now + delay);
      g.gain.setValueAtTime(gainVal, now + delay);
      g.gain.exponentialRampToValueAtTime(0.001, now + delay + dur);
      o.connect(g);
      g.connect(audioCtx.destination);
      o.start(now + delay);
      o.stop(now + delay + dur);
    };
    if (type === 'play') { playTone(320, 0.09, 0.07, 'triangle', 0); playTone(480, 0.11, 0.06, 'sine', 0.04); }
    else if (type === 'hit') { playTone(180, 0.16, 0.12, 'sawtooth', 0); playTone(520, 0.12, 0.06, 'triangle', 0.03); }
    else if (type === 'miss') { playTone(130, 0.22, 0.09, 'square', 0); }
    else if (type === 'turn') { playTone(440, 0.1, 0.06, 'sine', 0); playTone(660, 0.15, 0.06, 'sine', 0.08); }
    else if (type === 'win') { playTone(523, 0.14, 0.09, 'triangle', 0); playTone(659, 0.14, 0.09, 'triangle', 0.11); playTone(784, 0.26, 0.1, 'triangle', 0.22); }
    else if (type === 'rare') { playTone(587, 0.12, 0.08, 'sine', 0); playTone(880, 0.14, 0.08, 'sine', 0.08); playTone(1174, 0.26, 0.1, 'sine', 0.16); }
    else if (type === 'shatter') { playTone(150, 0.14, 0.12, 'sawtooth', 0); playTone(92, 0.24, 0.11, 'triangle', 0.03); playTone(640, 0.08, 0.04, 'square', 0.02); }
    else if (type === 'buy' || type === 'sell') { playTone(523, 0.08, 0.06, 'sine', 0); playTone(784, 0.16, 0.07, 'triangle', 0.06); }
    else if (type === 'craft') { playTone(440, 0.1, 0.07, 'triangle', 0); playTone(659, 0.12, 0.07, 'sine', 0.07); playTone(987, 0.22, 0.08, 'sine', 0.14); }
    else if (type === 'lose') { playTone(310, 0.18, 0.08, 'sawtooth', 0); playTone(220, 0.32, 0.09, 'triangle', 0.14); }
    else if (type === 'notify') { playTone(660, 0.08, 0.05, 'sine', 0); playTone(880, 0.12, 0.05, 'sine', 0.06); }
    else if (type === 'click') { playTone(480, 0.04, 0.03, 'triangle', 0); }
  } catch {}
}

function playAttackFx(kind, text) {
  const layer = $('arenaFxLayer');
  const field = $('arenaField');
  if (layer) {
    layer.innerHTML = `<div class="fx-slash ${kind}">${esc(text)}</div>`;
    setTimeout(() => { if (layer) layer.innerHTML = ''; }, 900);
  }
  if (field) {
    field.classList.remove('shake-hit', 'shake-miss');
    void field.offsetWidth;
    field.classList.add(kind === 'hit' ? 'shake-hit' : 'shake-miss');
    setTimeout(() => field.classList.remove('shake-hit', 'shake-miss'), 450);
  }
}

function showArenaFlash(msg, kind = '') {
  const el = $('arenaFlash');
  if (!el) return;
  el.textContent = msg;
  el.className = 'arena-flash' + (kind ? ` ${kind}` : '');
  el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.style.display = 'none'), 2400);
}

function inspectBattleCard(c) {
  $('cardModalBody').innerHTML = `
    <div style="display:flex;gap:14px;flex-wrap:wrap">
      <img src="${esc(c.artUrl)}" style="width:130px;height:175px;object-fit:cover;object-position:top center;border-radius:12px" />
      <div style="flex:1;min-width:180px">
        <div class="badge">${esc(c.rank)} · تكلفة ${c.cost}</div>
        <h3 style="margin:6px 0">${esc(c.name)}</h3>
        ${c.atk != null ? `<div style="font-weight:900;margin-bottom:8px">⚔ هجوم ${c.atk} · ♥ صحة ${c.hp}${c.maxHp ? `/${c.maxHp}` : ''}</div>` : ''}
        <div class="small muted" style="line-height:1.7">${esc(c.description || 'لا يوجد وصف إضافي لهذه البطاقة.')}</div>
        ${(c.keywords || []).length ? `<div class="small" style="margin-top:8px;color:var(--cyan)">القدرات: ${esc(c.keywords.join(' · '))}</div>` : ''}
      </div>
    </div>
  `;
  $('cardModal').style.display = 'grid';
}

function getSavedSiteBg() {
  try { return localStorage.getItem('ccg_site_bg') || ''; } catch { return ''; }
}

function applySiteBackground(bgUrl) {
  const url = String(bgUrl || '').trim();
  if (url) {
    document.body.style.backgroundImage = `url('${url.replace(/'/g, "\\'")}')`;
    document.body.classList.add('has-bot-bg');
  } else {
    document.body.style.backgroundImage = '';
    document.body.classList.remove('has-bot-bg');
  }
}

function applyBotBackground(bgUrl) {
  // Prefer user's dedicated site background if chosen; otherwise leave clean canvas
  const savedSite = getSavedSiteBg();
  if (savedSite) {
    applySiteBackground(savedSite);
  } else if (bgUrl && !localStorage.getItem('ccg_site_bg_cleared')) {
    applySiteBackground('');
  }
}

let mgTimerInterval = null;
function closeMiniGame() {
  if (mgTimerInterval) {
    clearInterval(mgTimerInterval);
    mgTimerInterval = null;
  }
  const modal = $('mgModal');
  if (modal) modal.style.display = 'none';
}

async function launchAttackMiniGame(attackerUid, targetUid) {
  const startRes = await api('/api/battle/action', {
    method: 'POST',
    body: JSON.stringify({ action: 'attackStart', attackerUid, targetUid }),
  });
  if (!startRes.ok || !startRes.miniGame) {
    return toast(startRes.error || 'تعذر بدء تحدي الهجوم.');
  }
  const mg = startRes.miniGame;
  state.selectedAttackerUid = null;

  $('mgTargetWord').textContent = mg.targetWord;
  $('mgNote').textContent = mg.missStreak > 0
    ? `تعويض الفشل السابق: ${mg.winCount}/5 أزرار صحيحة ووقت ${mg.timeSec.toFixed(1)} ثانية${mg.missStreak >= 2 ? ' (+2 ضرر إضافي عند الإصابة!)' : ''}`
    : `اختر الكلمة المطابقة خلال ${mg.timeSec.toFixed(1)} ثوانٍ لتنفيذ الضربة.`;

  const btnWrap = $('mgButtons');
  btnWrap.innerHTML = mg.words.map((w, idx) => `<button class="mg-btn" data-mgidx="${idx}">${esc(w)}</button>`).join('');
  $('mgModal').style.display = 'grid';

  let resolved = false;
  const finish = async (btnIdx) => {
    if (resolved) return;
    resolved = true;
    closeMiniGame();
    const res = await api('/api/battle/action', {
      method: 'POST',
      body: JSON.stringify({ action: 'attackResolve', mgId: mg.mgId, btnIdx }),
    });
    if (!res.ok) return toast(res.error);
    const isHit = res.attackOutcome === 'hit';
    if (isHit) {
      sfx('hit');
      playAttackFx('hit', 'ضربة ناجحة!');
      showArenaFlash('إصابة مباشرة ناجحة!', 'hit');
      toast('إصابة ناجحة!');
    } else {
      sfx('miss');
      playAttackFx('miss', 'ضاعت!');
      showArenaFlash(res.inTime ? 'أخطأت الرمز — ضاعت الضربة!' : 'انتهى الوقت — ضاعت الضربة!', 'miss');
      toast(res.inTime ? 'أخطأت الرمز — ضاعت الضربة!' : 'انتهى الوقت — ضاعت الضربة!');
    }
    await animateCardLunge(attackerUid, targetUid, isHit);
    renderBattle(res);
  };

  btnWrap.querySelectorAll('button[data-mgidx]').forEach((btn) => {
    btn.onclick = () => finish(Number(btn.dataset.mgidx));
  });

  const totalMs = Math.max(500, mg.expiresAt - Date.now());
  if (mgTimerInterval) clearInterval(mgTimerInterval);
  const tick = () => {
    const rem = Math.max(0, mg.expiresAt - Date.now());
    const pct = (rem / totalMs) * 100;
    $('mgTimerFill').style.width = `${pct}%`;
    $('mgTimeText').textContent = `${(rem / 1000).toFixed(1)} ث`;
    if (rem <= 0) finish(-1);
  };
  tick();
  mgTimerInterval = setInterval(tick, 60);
}

function setLoggedOutUI() {
  state.user = null;
  state.stats = null;
  $('userArea').innerHTML = `<a href="/api/auth/discord" class="btn btn-gold btn-sm">دخول بديسكورد</a>`;
  $('topStats').style.display = 'none';
  if ($('navAdminBtn')) $('navAdminBtn').style.display = 'none';
  $('heroGuest').style.display = 'block';
  $('heroAuth').style.display = 'none';
  applyBotBackground(null);
}

function setLoggedInUI(user, stats) {
  state.user = user;
  state.stats = stats;
  const av = user.avatar ? `<img src="${esc(user.avatar)}" alt="" />` : '';
  $('userArea').innerHTML = `
    <div class="user-chip">${av}<span>${esc(user.username)}</span></div>
    <button class="btn btn-outline btn-sm" id="btnLogout">خروج</button>
  `;
  if ($('btnLogout')) $('btnLogout').onclick = async () => {
    await api('/api/auth/logout');
    stopBattlePoll();
    setLoggedOutUI();
    toast('تم تسجيل الخروج.');
  };

  $('topStats').style.display = 'flex';
  if ($('navAdminBtn')) $('navAdminBtn').style.display = user?.isAdmin ? 'inline-flex' : 'none';
  $('statCookies').textContent = (stats.cookies || 0).toLocaleString();
  $('statShards').textContent = (stats.shards || 0).toLocaleString();
  $('statTower').textContent = stats.towerFloor || 1;

  $('heroGuest').style.display = 'none';
  $('heroAuth').style.display = 'block';
  $('homeAvatar').src = user.avatar || 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="%231b2236"/></svg>';
  $('homeUsername').textContent = user.username;
  $('homeTitle').textContent = stats.selectedTitle || 'لاعب CCG';
  $('homeWins').textContent = stats.wins || 0;
  $('homeLosses').textContent = stats.losses || 0;
  $('homeStreak').textContent = stats.winStreak || 0;
  $('homePct').textContent = `${stats.completionPct || 0}%`;
  $('homeTitlesCount').textContent = `${stats.unlockedTitlesCount || 0}/${stats.totalTitlesCount || 0}`;
  if ($('homeTowerBest')) $('homeTowerBest').textContent = stats.towerBest || 1;
  if ($('homeDailyStreak')) $('homeDailyStreak').textContent = stats.dailyStreak || 0;
  if ($('homeTotalCopies')) $('homeTotalCopies').textContent = stats.totalCopies || 0;
  if ($('homeCopyId')) {
    $('homeCopyId').textContent = `ID: ${String(user.id).slice(0, 8)}...`;
    $('homeCopyId').onclick = () => {
      navigator.clipboard?.writeText(String(user.id));
      toast(`تم نسخ معرفك: ${user.id}`);
    };
  }
  applyBotBackground(stats.selectedBgUrl || null);

  const dBtn = $('btnDaily');
  if (stats.dailyReadyInMs > 0) {
    dBtn.textContent = `اليومية (${Math.ceil(stats.dailyReadyInMs / 60000)} د)`;
    dBtn.disabled = true;
  } else {
    dBtn.textContent = `المكافأة اليومية (+${stats.dailyReward || 250})`;
    dBtn.disabled = false;
  }
}

async function refreshMe() {
  const me = await api('/api/me');
  if (me.ok && me.user) {
    setLoggedInUI(me.user, me.stats);
    return true;
  }
  setLoggedOutUI();
  return false;
}

const NAV_GROUPS = {
  home: { def: 'home', items: [] },
  battle: { def: 'battle', items: [] },
  mycards: {
    def: 'collection',
    items: [
      { tab: 'collection', label: 'مجموعتي' },
      { tab: 'decks', label: 'التشكيلات' },
      { tab: 'catalog', label: 'الموسوعة' },
      { tab: 'wishlist', label: 'الأماني' },
    ],
  },
  market: {
    def: 'packs',
    items: [
      { tab: 'packs', label: 'البكجات' },
      { tab: 'market:shop', label: 'المتجر (كل ساعتين)' },
      { tab: 'market:fixed', label: 'عروض اللاعبين' },
      { tab: 'market:auctions', label: 'المزادات' },
      { tab: 'market:trade', label: 'المقايضات' },
      { tab: 'market:supply', label: 'وفرة المحدودات' },
      { tab: 'craft', label: 'الصناعة' },
    ],
  },
  progress: {
    def: 'quests',
    items: [
      { tab: 'quests', label: 'المهام والإنجازات' },
      { tab: 'titles', label: 'الألقاب' },
      { tab: 'backgrounds', label: 'الخلفيات' },
    ],
  },
  admin: { def: 'admin', items: [] },
  community: {
    def: 'chat',
    items: [
      { tab: 'chat', label: 'الدردشة' },
      { tab: 'clans', label: 'الكلانات' },
      { tab: 'leaderboard', label: 'الصدارة' },
    ],
  },
};

const TAB_TO_GROUP = {};
Object.entries(NAV_GROUPS).forEach(([grp, cfg]) => {
  if (!cfg.items.length) TAB_TO_GROUP[grp] = grp;
  cfg.items.forEach((it) => { TAB_TO_GROUP[it.tab] = grp; });
});

function renderSubNav(group, activeTab) {
  const bar = $('subNav');
  if (!bar) return;
  const items = NAV_GROUPS[group]?.items || [];
  if (!items.length) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }
  bar.style.display = 'flex';
  bar.innerHTML = items.map((it) =>
    `<button type="button" class="sub-nav-btn${it.tab === activeTab ? ' active' : ''}" data-subtab="${it.tab}">${esc(it.label)}</button>`
  ).join('');
  bar.querySelectorAll('.sub-nav-btn').forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.subtab);
  });
}

function openMarketSub(sub) {
  const valid = ['shop', 'fixed', 'auctions', 'supply', 'trade'].includes(sub) ? sub : 'shop';
  document.querySelectorAll('.seg[data-msub]').forEach((x) => x.classList.toggle('active', x.dataset.msub === valid));
  if ($('marketSubShop')) $('marketSubShop').style.display = valid === 'shop' ? 'block' : 'none';
  if ($('marketSubFixed')) $('marketSubFixed').style.display = valid === 'fixed' ? 'block' : 'none';
  if ($('marketSubAuctions')) $('marketSubAuctions').style.display = valid === 'auctions' ? 'block' : 'none';
  if ($('marketSubSupply')) $('marketSubSupply').style.display = valid === 'supply' ? 'block' : 'none';
  if ($('marketSubTrade')) $('marketSubTrade').style.display = valid === 'trade' ? 'block' : 'none';
  if (valid === 'shop') loadShop();
  if (valid === 'fixed') loadMarket();
  if (valid === 'auctions') loadAuctions();
  if (valid === 'supply') loadSupply();
  if (valid === 'trade') loadTrades();
}

function switchTab(tab) {
  const isMarketSub = typeof tab === 'string' && tab.startsWith('market:');
  const marketSub = isMarketSub ? tab.split(':')[1] : null;
  const group = isMarketSub ? 'market' : (TAB_TO_GROUP[tab] || (NAV_GROUPS[tab] ? tab : 'home'));
  const resolvedTab = isMarketSub ? 'market' : (NAV_GROUPS[tab] ? NAV_GROUPS[tab].def : tab);
  const activeSubTab = isMarketSub ? tab : (resolvedTab === 'market' ? 'market:shop' : resolvedTab);

  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.group === group);
  });
  renderSubNav(group, activeSubTab);

  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${resolvedTab}`));

  if (resolvedTab === 'home') loadHomeExtras();
  if (resolvedTab === 'battle') loadBattleTab();
  if (resolvedTab === 'packs') loadPacks();
  if (resolvedTab === 'collection') loadCollection();
  if (resolvedTab === 'decks') loadDecks();
  if (resolvedTab === 'craft') loadCraft();
  if (resolvedTab === 'market') openMarketSub(marketSub || 'shop');
  if (resolvedTab === 'wishlist') loadWishlist();
  if (resolvedTab === 'quests') loadQuestsTab();
  if (resolvedTab === 'titles') loadTitlesTab();
  if (resolvedTab === 'backgrounds') loadBackgroundsTab();
  if (resolvedTab === 'clans') loadClansTab();
  if (resolvedTab === 'catalog') renderCatalog();
  if (resolvedTab === 'chat') { unreadChatCount = 0; setNavBadge('badge-community', 0); loadChat(); startChatPoll(); } else { stopChatPoll(); }
  if (resolvedTab !== 'battle') { stopMatchChatPoll(); clearAllBattleFxNodes(); if ($('mdTurnBanner')) $('mdTurnBanner').style.display = 'none'; if ($('mdResultBanner')) $('mdResultBanner').style.display = 'none'; }
  if (resolvedTab === 'leaderboard') loadLeaderboard(state.lbBy);
  if (resolvedTab === 'admin') loadAdminTab();
}

// --- HOME EXTRAS ---
async function loadHomeExtras() {
  const rs = await api('/api/ruleset');
  if (rs.ok && rs.weekendEvent && $('weekendBanner')) {
    const wb = $('weekendBanner');
    wb.style.display = 'block';
    wb.innerHTML = `<strong style="color:${rs.weekendEvent.active ? '#fde68a' : '#cbd5e1'}">${esc(rs.weekendEvent.label)}</strong>`;
  }
  loadMatchHistory();
  if (rs.ok && rs.ruleset) {
    $('rulesetBox').innerHTML = `<strong>${esc(rs.ruleset.name || rs.ruleset.id || 'عادي')}</strong><div class="small muted">${esc(rs.ruleset.desc || rs.ruleset.description || '')}${rs.ruleset.bonusCookies ? ` · مكافأة إضافية: +${rs.ruleset.bonusCookies} كوكيز` : ''}</div>`;
  } else {
    $('rulesetBox').textContent = 'القواعد القياسية مفعلة هذا الأسبوع.';
  }

  if (!state.user) return;
  const pt = await api('/api/pity');
  if (pt.ok && pt.pity?.length) {
    $('pityBox').innerHTML = pt.pity.map((it) => {
      const cur = Number(it.current) || 0;
      const hard = Math.max(1, Number(it.hard) || 1);
      const soft = Number(it.soft) || 0;
      const pct = Math.min(100, Math.round((cur / hard) * 100));
      const nearSoft = soft > 0 && cur >= soft;
      const rem = Math.max(0, hard - cur);
      return `<div class="pity-row">
        <div class="row-between small" style="margin-bottom:4px">
          <span><strong>${esc(it.name)}</strong> <span class="muted">(${esc(it.targetRank)}+)</span></span>
          <span><strong>${cur}/${hard}</strong>${nearSoft ? ' <span class="pity-hot">قريب من الضمان</span>' : ''}</span>
        </div>
        <div class="pity-bar"><div class="pity-fill${nearSoft ? ' hot' : ''}" style="width:${pct}%"></div></div>
        <div class="small muted" style="margin-top:3px;font-size:11px">المتبقي للضمان: ${rem} بطاقة${soft > 0 ? ` · يبدأ رفع النسبة عند ${soft}` : ''}</div>
      </div>`;
    }).join('');
  } else {
    $('pityBox').textContent = 'لا توجد عدادات حظ نشطة حالياً.';
  }
}

// --- BATTLE SYSTEM ---
function stopBattlePoll() {
  if (state.battlePollTimer) {
    clearInterval(state.battlePollTimer);
    state.battlePollTimer = null;
  }
  stopMatchChatPoll();
}

function startBattlePoll() {
  stopBattlePoll();
  state.battlePollTimer = setInterval(async () => {
    const b = await api('/api/battle/state');
    if (!b.ok) return;
    if (b.active) {
      $('pvpCreatedBox').style.display = 'none';
      if (!state._attackAnimBusy) renderBattle(b);
      if (b.status === 'finished') stopBattlePoll();
    }
  }, 2200);
}

async function loadBattleTab() {
  loadLiveMatches();
  if (!state.user) {
    $('battleLobby').style.display = 'block';
    $('battleArena').style.display = 'none';
    toast('سجل الدخول بديسكورد لبدء المعارك والبرج.');
    return;
  }
  const [tw, bs] = await Promise.all([api('/api/tower'), api('/api/battle/state')]);
  const ml = await api('/api/battle/pvp/my-lobby');
  if (ml.ok && ml.active && ml.code && $('pvpCreatedBox') && $('pvpMyCode')) {
    $('pvpMyCode').textContent = ml.code;
    $('pvpCreatedBox').style.display = 'flex';
  }
  if (tw.ok) {
    $('towerFloor').textContent = tw.floor;
    $('towerBest').textContent = tw.best;
    $('towerRewardText').textContent = `المكافأة: +${tw.rewardCookies} كوكيز و +${tw.rewardShards} شظية${tw.bossFloor ? ' (طابق زعيم!)' : ''}`;
  }
  if (bs.ok && bs.active) {
    renderBattle(bs);
    if (!bs.isPve && bs.status === 'active') startBattlePoll();
  } else {
    $('battleLobby').style.display = 'block';
    $('battleArena').style.display = 'none';
    if (bs.waitingLobby) {
      $('pvpMyCode').textContent = bs.waitingLobby.code;
      $('pvpCreatedBox').style.display = 'flex';
      startBattlePoll();
    }
  }
}

function renderUnitCard(m, isMine, targetableSet) {
  const isSel = isMine && state.selectedAttackerUid === m.uid;
  const isTarget = !isMine && targetableSet.has(m.uid);
  const cls = [
    'unit-card',
    isMine && m.canAttack ? 'ready' : '',
    isSel ? 'selected' : '',
    isTarget ? 'targetable' : '',
  ].filter(Boolean).join(' ');
  const statusParts = [];
  if (m.hasGuard) statusParts.push('حارس');
  else if (m.hasShield) statusParts.push('درع');
  if (m.isSilenced) statusParts.push('صامت');
  if (isMine && m.canAttack && !m.hasGuard) statusParts.push('جاهز');
  const statusText = statusParts.join(' | ');
  const liveCardUrl = `/api/card-image?id=${encodeURIComponent(m.cardId)}&atk=${encodeURIComponent(m.atk)}&hp=${encodeURIComponent(m.hp)}`;
  const hpChanged = typeof m.baseHp === 'number' && m.hp !== m.baseHp;
  const atkChanged = typeof m.baseAtk === 'number' && m.atk !== m.baseAtk;
  const hpCls = m.hp <= Math.max(2, Math.floor((m.baseHp || m.hp) * 0.45)) || (hpChanged && m.hp < m.baseHp)
    ? 'is-changed' : (hpChanged && m.hp > m.baseHp ? 'is-buff' : '');
  const atkCls = atkChanged ? 'is-changed' : '';
  return `
    <div class="unit-slot-wrap">
      <div class="${cls}" data-uid="${esc(m.uid)}" data-mine="${isMine ? '1' : '0'}" title="${esc(m.name)} — اضغط مرتين لعرض البطاقة كاملة">
        ${statusText ? `<span class="discord-status-pill">${esc(statusText)}</span>` : ''}
        <img class="full-orig-card" src="${esc(liveCardUrl)}" data-fallback="${esc(m.artUrl || '')}" alt="${esc(m.name)}" loading="lazy" onerror="if(this.dataset.fallback&&this.src!==this.dataset.fallback){this.src=this.dataset.fallback;}" />
      </div>
      <div class="discord-stat-row below-card">
        <span class="ds-hp ${hpCls}">صحة ${m.hp}</span>
        <span class="ds-atk ${atkCls}">هجوم ${m.atk}</span>
      </div>
    </div>
  `;
}

function renderGraveSide(prefix, sideData) {
  const cntEl = $(`${prefix}GraveCount`);
  const prevEl = $(`${prefix}GravePreview`);
  if (!cntEl || !prevEl) return;
  const count = sideData?.graveyardCount || 0;
  cntEl.textContent = String(count);
  const lp = sideData?.lastPlayed;
  if (!lp) {
    prevEl.innerHTML = `<span class="muted small">المقبرة فارغة</span>`;
    return;
  }
  const url = `/api/card-image?id=${encodeURIComponent(lp.cardId)}`;
  prevEl.innerHTML = `<img src="${esc(url)}" data-fallback="${esc(lp.artUrl || '')}" alt="${esc(lp.name)}" onerror="if(this.dataset.fallback&&this.src!==this.dataset.fallback){this.src=this.dataset.fallback;}" />`;
}

function openGraveyardModal(side) {
  const b = state.currentBattle;
  if (!b) return;
  const isMe = side === 'me';
  const data = isMe ? b.me : b.opponent;
  const list = data?.graveyard || [];
  if ($('graveyardModalTitle')) {
    $('graveyardModalTitle').textContent = isMe ? 'مقبرتك (بالترتيب الزمني)' : `مقبرة ${data?.name || 'الخصم'} (بالترتيب الزمني)`;
  }
  if ($('graveyardModalCount')) $('graveyardModalCount').textContent = `${list.length} بطاقة`;
  const grid = $('graveyardGrid');
  if (grid) {
    if (!list.length) {
      grid.innerHTML = `<p class="muted" style="grid-column:1/-1;text-align:center;padding:24px">المقبرة فارغة حالياً.</p>`;
    } else {
      grid.innerHTML = list.map((c) => {
        const url = `/api/card-image?id=${encodeURIComponent(c.cardId)}`;
        return `
          <div class="grave-item" data-gcard="${esc(c.cardId)}" data-gname="${esc(c.name)}" data-gart="${esc(c.artUrl || '')}">
            <span class="grave-order-num">#${c.order}</span>
            <img src="${esc(url)}" data-fallback="${esc(c.artUrl || '')}" alt="${esc(c.name)}" onerror="if(this.dataset.fallback&&this.src!==this.dataset.fallback){this.src=this.dataset.fallback;}" />
            <div class="grave-item-name">${esc(c.name)}</div>
          </div>
        `;
      }).join('');
      grid.querySelectorAll('.grave-item').forEach((el) => {
        el.onclick = () => openFullCardImage(el.dataset.gcard, el.dataset.gname, el.dataset.gart);
      });
    }
  }
  if ($('graveyardModal')) $('graveyardModal').style.display = 'grid';
}

const arenaDiscordMode = false;
const specDiscordMode = false;

function discordCardUrl(cardId, fallbackUrl) {
  if (!cardId) return fallbackUrl || '';
  return `/api/card-image?id=${encodeURIComponent(cardId)}`;
}

function openFullCardImage(cardId, caption = '', fallbackUrl = '') {
  const modal = $('fullCardModal');
  const img = $('fullCardImg');
  const cap = $('fullCardCaption');
  if (!modal || !img) return;
  const primary = cardId ? discordCardUrl(cardId, fallbackUrl) : fallbackUrl;
  img.onerror = () => {
    img.onerror = null;
    if (fallbackUrl && img.src !== fallbackUrl) img.src = fallbackUrl;
  };
  img.src = primary || '';
  if (cap) cap.textContent = caption || '';
  modal.style.display = 'grid';
}

function spawnBattleFx(kind, text = '') {
  const layer = $('arenaFxLayer');
  const field = $('arenaField');
  if (!layer) return;
  if (kind === 'spell') {
    const ring = document.createElement('div');
    ring.className = 'fx-ring';
    layer.appendChild(ring);
    setTimeout(() => ring.remove(), 650);
  }
  if (kind === 'ko' && field) {
    field.classList.remove('fx-ko');
    void field.offsetWidth;
    field.classList.add('fx-ko');
  }
  if (text) {
    const el = document.createElement('div');
    el.className = `fx-float ${kind === 'miss' ? 'miss' : (kind === 'heal' ? 'heal' : (kind === 'spell' ? 'spell' : 'dmg'))}`;
    el.textContent = text;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 980);
  }
}

function refreshArenaDiscordBoard(matchId, viewerId) {
  const box = $('arenaDiscordBoardBox');
  const img = $('arenaDiscordBoardImg');
  if (!box || !img) return;
  if (!arenaDiscordMode || !matchId) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'block';
  img.onerror = () => {
    img.onerror = null;
    box.style.display = 'none';
    if ($('arenaField')) $('arenaField').style.display = '';
  };
  const vq = viewerId ? `&viewer=${encodeURIComponent(viewerId)}` : '';
  img.src = `/api/matches/board-image?id=${encodeURIComponent(matchId)}${vq}&t=${Date.now()}`;
}

function renderBattle(b) {
  if (b?.matchId && b.matchId !== state.currentMatchId) {
    state.currentMatchId = b.matchId;
    loadMatchChat();
    startMatchChatPoll();
  } else if (b?.active && !matchChatPollTimer) {
    loadMatchChat();
    startMatchChatPoll();
  }
  state.currentBattle = b;
  $('battleLobby').style.display = 'none';
  $('battleArena').style.display = 'block';

  $('arenaModeBadge').textContent = b.towerFloor ? `البرج - طابق ${b.towerFloor}` : (b.isPve ? 'ضد البوت' : 'PvP مباشر');
  $('arenaRound').textContent = b.round || 1;
  const tb = $('arenaTurnBadge');
  tb.textContent = b.status === 'finished' ? 'انتهت' : (b.isMyTurn ? 'دورك' : 'دور الخصم');
  tb.className = 'turn-badge' + (b.isMyTurn ? '' : ' wait');

  $('btnEndTurn').disabled = !b.isMyTurn || b.status !== 'active';
  $('btnForfeit').disabled = b.status !== 'active';

  if (b.status === 'finished') {
    const won = b.winnerId === state.user?.id;
    $('arenaResultText').textContent = (won ? 'انتصار! ' : 'هزيمة. ') + (b.rewardSummary || '');
    $('arenaResultBanner').style.display = 'flex';
    refreshMe();
  } else {
    $('arenaResultBanner').style.display = 'none';
  }

  $('oppName').textContent = b.opponent.name;
  $('oppDeck').textContent = b.opponent.deckCount;
  $('oppHand').textContent = b.opponent.handCount;
  $('oppHp').textContent = b.opponent.hp;
  $('oppMaxHp').textContent = b.opponent.maxHp;
  $('oppEnergy').textContent = b.opponent.energy;
  $('oppMaxEnergy').textContent = b.opponent.maxEnergy;

  $('myName').textContent = b.me.name;
  $('myDeck').textContent = b.me.deckCount;
  $('myHp').textContent = b.me.hp;
  $('myMaxHp').textContent = b.me.maxHp;
  $('myEnergy').textContent = b.me.energy;
  $('myMaxEnergy').textContent = b.me.maxEnergy;

  const targetSet = new Set(state.selectedAttackerUid ? (b.validTargets?.monsterUids || []) : []);
  const selCanAtk = Boolean(state.selectedAttackerUid && b.me.board.find((x) => x.uid === state.selectedAttackerUid)?.canAttack);
  const canHitP = Boolean(selCanAtk && b.validTargets?.canHitPlayer && b.isMyTurn);
  $('btnHitPlayer').style.display = canHitP ? 'inline-flex' : 'none';

  const _isNewMatch = Boolean(b?.matchId && state._prevBattleMatchId && state._prevBattleMatchId !== b.matchId);
  if (_isNewMatch) {
    state._prevBattleHp = null;
    state._prevBoardUids = null;
    state._prevIsMyTurn = undefined;
    state._prevBattleStatus = null;
    state._prevCenterEvt = null;
    if ($('mdTurnBanner')) $('mdTurnBanner').style.display = 'none';
    if ($('mdResultBanner')) $('mdResultBanner').style.display = 'none';
    if ($('battleFxLayer')) $('battleFxLayer').innerHTML = '';
    clearAllBattleFxNodes();
  }
  const oppObj = b?.opponent || b?.opp;
  if (b?.me && oppObj) {
    const curMeUids = new Set((b.me.board || []).map((m) => m.uid));
    const curOppUids = new Set((oppObj.board || []).map((m) => m.uid));
    if (state._prevBattleHp) {
      const dOpp = (state._prevBattleHp.opp || 0) - (oppObj.hp || 0);
      const dMe = (state._prevBattleHp.me || 0) - (b.me.hp || 0);
      if (dOpp > 0) { spawnMdAttackFx(`-${dOpp}`); }
      if (dMe > 0) { spawnMdAttackFx(`-${dMe}`); }
      if (state._prevBoardUids) {
        const lostMe = [...state._prevBoardUids.me].some((id) => !curMeUids.has(id));
        const lostOpp = [...state._prevBoardUids.opp].some((id) => !curOppUids.has(id));
        if (lostMe || lostOpp) spawnMdShatterFx();
      }
      if (b.status === 'active' && state._prevIsMyTurn !== undefined && state._prevIsMyTurn !== Boolean(b.isMyTurn)) {
        showMdTurnBanner(Boolean(b.isMyTurn));
      }
      if (b.status === 'finished' && state._prevBattleStatus !== 'finished') {
        const won = String(b.winnerId) === String(b.me.id);
        showMdResultBanner(won);
      }
    } else if (b.status === 'active') {
      showMdTurnBanner(Boolean(b.isMyTurn));
    }
    state._prevBattleHp = { me: b.me.hp || 0, opp: oppObj.hp || 0 };
    state._prevBoardUids = { me: curMeUids, opp: curOppUids };
    state._prevIsMyTurn = Boolean(b.isMyTurn);
    state._prevBattleStatus = b.status || 'active';
  }
  const arenaField = $('arenaField');
  if (arenaField) {
    if (b.selectedBgUrl) {
      arenaField.style.backgroundImage = `url('${b.selectedBgUrl.replace(/'/g, "\\'")}')`;
    } else {
      arenaField.style.backgroundImage = '';
    }
  }

  const selHandCard = state.selectedHandCardUid
    ? (b.me.hand || []).find((c) => c.uid === state.selectedHandCardUid && c.type === 'monster' && c.cost <= b.me.energy)
    : null;
  if (!selHandCard && state.selectedHandCardUid) state.selectedHandCardUid = null;

  const fillSlots = (list, isMine, maxSlots, rowName = 'front') => {
    const html = list.map((m) => renderUnitCard(m, isMine, targetSet));
    while (html.length < maxSlots) {
      const canDrop = isMine && b.isMyTurn && b.status === 'active' && Boolean(selHandCard);
      html.push(`<div class="empty-slot${canDrop ? ' slot-summon-ready' : ''}" ${canDrop ? `data-drop-row="${rowName}"` : ''}>${canDrop ? 'اضغط للاستدعاء' : 'فارغ'}</div>`);
    }
    return html.join('');
  };
  const fSlots = b.frontSlots || 3;
  const bSlots = b.backSlots || 3;
  const _prevCardsSnap = captureBoardCardSnapshots();
  $('oppBackRow').innerHTML = fillSlots(b.opponent.board.filter((m) => m.row === 'back'), false, bSlots);
  $('oppFrontRow').innerHTML = fillSlots(b.opponent.board.filter((m) => m.row !== 'back'), false, fSlots);
  $('myFrontRow').innerHTML = fillSlots(b.me.board.filter((m) => m.row !== 'back'), true, fSlots, 'front');
  $('myBackRow').innerHTML = fillSlots(b.me.board.filter((m) => m.row === 'back'), true, bSlots, 'back');
  if (b.status === 'finished') {
    clearAllBattleFxNodes();
  } else if (_prevCardsSnap.size > 0 && state._prevBattleMatchId === b.matchId) {
    const _curAlive = new Set([...(b.me.board || []), ...(b.opponent.board || [])].map((m) => m.uid));
    let _shatteredCount = 0;
    for (const [uid, snap] of _prevCardsSnap.entries()) {
      if (!_curAlive.has(uid) && _shatteredCount < 2) {
        _shatteredCount += 1;
        spawnCardShatterAtRect(snap.rect, snap.imgSrc);
      }
    }
  }
  state._prevBattleMatchId = b.matchId;
  renderGraveSide('opp', b.opponent);
  renderGraveSide('my', b.me);

  if ($('arenaCenterStatus')) {
    const anyReady = (b.me.board || []).some((m) => m.canAttack);
    const turnTxt = b.status === 'finished'
      ? 'انتهت المباراة'
      : (b.isMyTurn ? (anyReady ? 'الهجوم متاح' : 'دورك الآن') : 'في انتظار الخصم');
    $('arenaCenterStatus').textContent = `الجولة ${b.round || 1} | ${turnTxt}`;
  }
  const logList = (b.log || []).map((l) => (typeof l === 'string' ? l : (l?.msg || ''))).filter(Boolean);
  const latestEvt = logList.length ? logList[logList.length - 1] : 'بدأت المباراة — في انتظار أول حركة.';
  if ($('lastEventText')) $('lastEventText').textContent = latestEvt;
  if ($('arenaCenterEvent')) {
    const ce = $('arenaCenterEvent');
    ce.textContent = latestEvt;
    if (state._prevCenterEvt !== latestEvt) {
      state._prevCenterEvt = latestEvt;
      ce.classList.remove('evt-pop');
      void ce.offsetWidth;
      ce.classList.add('evt-pop');
    }
  }
  if ($('prevEventText')) {
    $('prevEventText').textContent = logList.length >= 2 ? `السابق: ${logList[logList.length - 2]}` : '';
  }

  const selUnit = state.selectedAttackerUid ? b.me.board.find((x) => x.uid === state.selectedAttackerUid) : null;
  if (selUnit && b.isMyTurn && b.status === 'active') {
    $('unitActionBar').style.display = 'flex';
    $('selUnitName').textContent = selUnit.name;
    $('btnMoveUnit').disabled = b.me.energy < 5;
  } else {
    $('unitActionBar').style.display = 'none';
  }

  document.querySelectorAll('.unit-info-btn').forEach((ib) => {
    ib.onclick = (e) => {
      e.stopPropagation();
      const pool = ib.dataset.im === '1' ? b.me.board : b.opponent.board;
      const found = pool.find((x) => x.uid === ib.dataset.inspect);
      if (found) inspectBattleCard(found);
    };
  });
  document.querySelectorAll('.unit-card').forEach((el) => {
    el.onclick = async () => {
      const uid = el.dataset.uid;
      const isMine = el.dataset.mine === '1';
      const now = Date.now();
      if (state._lastUnitClick && state._lastUnitClick.uid === uid && (now - state._lastUnitClick.ts) < 420) {
        state._lastUnitClick = { uid: null, ts: 0 };
        const found = (isMine ? b.me.board : b.opponent.board).find((x) => x.uid === uid);
        if (found) openFullCardImage(found.cardId, found.name, found.artUrl || '');
        return;
      }
      state._lastUnitClick = { uid, ts: now };
      if (!b.isMyTurn || b.status !== 'active') return;
      if (isMine) {
        state.selectedAttackerUid = state.selectedAttackerUid === uid ? null : uid;
        renderBattle(b);
      } else if (state.selectedAttackerUid && targetSet.has(uid)) {
        const attacker = b.me.board.find((x) => x.uid === state.selectedAttackerUid);
        if (!attacker?.canAttack) return toast('هذا الوحش غير جاهز للهجوم الآن.');
        await launchAttackMiniGame(state.selectedAttackerUid, uid);
      }
    };
  });

  document.querySelectorAll('.empty-slot[data-drop-row]').forEach((sl) => {
    sl.onclick = async () => {
      if (!state.selectedHandCardUid) return;
      const row = sl.dataset.dropRow || 'front';
      const handUid = state.selectedHandCardUid;
      state.selectedHandCardUid = null;
      const r = await api('/api/battle/action', {
        method: 'POST',
        body: JSON.stringify({ action: 'play', handUid, row }),
      });
      if (!r.ok) return toast(r.error);
      sfx('play');
      spawnBattleFx('spell', 'استدعاء!');
      renderBattle(r);
    };
  });

  // Hand
  $('myHand').innerHTML = b.me.hand.map((c) => {
    const canPay = b.isMyTurn && b.status === 'active' && c.cost <= b.me.energy;
    const isSpell = c.type !== 'monster';
    return `
      <div class="hand-card ${canPay ? 'playable' : ''} ${state.selectedHandCardUid === c.uid ? 'selected-hand' : ''}" data-huid="${esc(c.uid)}" data-hcid="${esc(c.cardId || c.id || '')}" data-hname="${esc(c.name)}" data-hart="${esc(c.artUrl || '')}" data-htype="${esc(c.type || 'monster')}" data-hpay="${canPay ? '1' : '0'}">
        <img src="/api/card-image?id=${encodeURIComponent(c.cardId || c.id || '')}" data-fallback="${esc(c.artUrl)}" alt="${esc(c.name)}" loading="lazy" onerror="if(this.dataset.fallback&&this.src!==this.dataset.fallback){this.src=this.dataset.fallback;}" />
        <div class="hc-body">
          <div class="hc-top"><span>${esc(c.rank)}</span><span class="hc-cost">${c.cost} EN</span></div>
          <div class="hc-name">${esc(c.name)}</div>
          ${c.atk != null ? `<div class="small muted">⚔ ${c.atk} · ♥ ${c.hp}</div>` : `<div class="small muted">سحر/دعم</div>`}
          <div class="hc-btns">
            ${isSpell
              ? `<button class="btn btn-gold btn-sm" ${canPay ? '' : 'disabled'} data-play="${esc(c.uid)}" data-row="front">تفعيل</button>`
              : `<button class="btn btn-gold btn-sm" ${canPay && b.me.frontFree ? '' : 'disabled'} data-play="${esc(c.uid)}" data-row="front">أمام</button>
                 <button class="btn btn-outline btn-sm" ${canPay && b.me.backFree ? '' : 'disabled'} data-play="${esc(c.uid)}" data-row="back">خلف</button>`
            }
          </div>
        </div>
      </div>
    `;
  }).join('');

  $('myHand').querySelectorAll('.hand-card').forEach((hc) => {
    hc.onclick = (e) => {
      if (e.target.closest('button[data-play]')) return;
      const uid = hc.dataset.huid;
      const now = Date.now();
      if (state._lastHandClick && state._lastHandClick.uid === uid && (now - state._lastHandClick.ts) < 420) {
        state._lastHandClick = { uid: null, ts: 0 };
        openFullCardImage(hc.dataset.hcid, hc.dataset.hname, hc.dataset.hart);
        return;
      }
      state._lastHandClick = { uid, ts: now };
      if (hc.dataset.htype === 'monster' && hc.dataset.hpay === '1' && b.isMyTurn && b.status === 'active') {
        state.selectedHandCardUid = state.selectedHandCardUid === uid ? null : uid;
        renderBattle(b);
      }
    };
  });

    $('myHand').querySelectorAll('button[data-play]').forEach((btn) => {
    btn.onclick = async () => {
      const r = await api('/api/battle/action', {
        method: 'POST',
        body: JSON.stringify({ action: 'play', cardUid: btn.dataset.play, row: btn.dataset.row }),
      });
      if (!r.ok) return toast(r.error);
      sfx('play');
      renderBattle(r);
    };
  });

  $('battleLog').innerHTML = (b.log || []).slice().reverse().map((l) => `<div>• ${esc(typeof l === 'string' ? l : (l.msg || JSON.stringify(l)))}</div>`).join('');
}

// --- PACKS ---
async function loadPacks() {
  if (!state.user) {
    $('packsGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لفتح البكجات.</p>`;
    return;
  }
  const r = await api('/api/packs');
  if (!r.ok) return toast(r.error);
  $('packsGrid').innerHTML = (r.packs || []).map((p) => {
    const pct = p.pityHard ? Math.min(100, Math.round((p.pityCurrent / p.pityHard) * 100)) : 0;
    return `
      <div class="pack-card">
        <div class="pack-cover">${p.coverUrl ? `<img src="${esc(p.coverUrl)}" alt="${esc(p.name)}" />` : `<div style="font-weight:900;color:var(--gold)">${esc(p.name)}</div>`}</div>
        <div class="pack-body">
          <strong>${esc(p.name)}</strong>
          <div class="small muted">${esc(p.description || `${p.cardsPerPack} بطاقات`)}</div>
          <div style="color:var(--gold);font-weight:900">${p.price} كوكيز</div>
          ${p.pityHard ? `<div class="small muted">حظ ${esc(p.pityRank || 'S')}+: ${p.pityCurrent}/${p.pityHard}</div><div class="pity-bar"><div class="pity-fill" style="width:${pct}%"></div></div>` : ''}
          <div class="pack-actions">
            <button class="btn btn-gold btn-sm" data-open="${esc(p.id)}" data-count="1">فتح 1</button>
            <button class="btn btn-purple btn-sm" data-open="${esc(p.id)}" data-count="5">فتح 5</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  $('packsGrid').querySelectorAll('button[data-open]').forEach((btn) => {
    btn.onclick = async () => {
      const packId = btn.dataset.open;
      const count = Number(btn.dataset.count) || 1;
      const pulledAll = [];
      btn.disabled = true;
      for (let i = 0; i < count; i++) {
        const res = await api('/api/packs/open', { method: 'POST', body: JSON.stringify({ packId }) });
        if (!res.ok) {
          toast(res.error);
          break;
        }
        pulledAll.push(...(res.pulled || []));
      }
      btn.disabled = false;
      if (pulledAll.length) {
        const showCardsNow = () => {
          $('packTeaserBox').style.display = 'none';
          $('btnSkipTeaser').style.display = 'none';
          $('packRevealGrid').style.display = 'grid';
          $('packRevealGrid').innerHTML = pulledAll.map((it, idx) => `
            <div class="tcg-card rank-${esc(it.card.rank)} reveal-card" style="animation-delay:${idx * 0.06}s">
              <div class="tcg-art">
                <img src="${esc(it.card.artUrl)}" alt="${esc(it.card.name)}" />
                <span class="rank-pill">${esc(it.card.rank)}</span>
              </div>
              <div class="tcg-body"><div class="tcg-name">${esc(it.card.name)}</div></div>
            </div>
          `).join('');
        };
        const topRank = pulledAll.some((x) => x.card.rank === 'SSS') ? 'SSS'
          : pulledAll.some((x) => x.card.rank === 'SS') ? 'SS'
          : pulledAll.some((x) => x.card.rank === 'S') ? 'S' : null;
        $('packModal').style.display = 'grid';
        if (topRank) {
          sfx('rare');
          $('packRevealGrid').style.display = 'none';
          $('packTeaserImg').src = `/assets/gifs/spin_${topRank}.gif`;
          $('packTeaserLabel').textContent = `سحب نادر جداً — ${topRank}!`;
          $('packTeaserBox').style.display = 'flex';
          $('btnSkipTeaser').style.display = 'inline-flex';
          clearTimeout(window._teaserTimer);
          window._teaserTimer = setTimeout(showCardsNow, 2600);
          $('btnSkipTeaser').onclick = () => { clearTimeout(window._teaserTimer); showCardsNow(); };
        } else {
          sfx('play');
          showCardsNow();
        }
        refreshMe();
        loadPacks();
      }
    };
  });
}

// --- COLLECTION ---
async function loadCollection() {
  if (!state.user) {
    $('collectionGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لعرض مجموعتك.</p>`;
    return;
  }
  const r = await api('/api/collection');
  if (!r.ok) return toast(r.error);
  state.collection = r.cards || [];
  renderCollection();
}

function renderCollection() {
  const q = ($('colSearch').value || '').trim().toLowerCase();
  const rank = $('colRank').value;
  const type = $('colType')?.value || '';
  const sortBy = $('colSort')?.value || 'rank';
  const list = state.collection.filter((c) => {
    if (rank && c.rank !== rank) return false;
    if (type && c.type !== type) return false;
    if (q && !(c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q))) return false;
    return true;
  }).sort((a, b) => {
    if (sortBy === 'copies') return (b.copies || 0) - (a.copies || 0);
    if (sortBy === 'cost') return (a.cost || 0) - (b.cost || 0);
    if (sortBy === 'name') return String(a.name).localeCompare(String(b.name), 'ar');
    return (RANK_ORDER[b.rank] || 0) - (RANK_ORDER[a.rank] || 0);
  });
  $('collectionSummary').textContent = `عرض ${list.length} بطاقة فريدة من ${state.collection.length}`;
  $('collectionGrid').innerHTML = list.map((c) => `
    <div class="tcg-card rank-${esc(c.rank)}" data-cid="${esc(c.id)}">
      <div class="tcg-art">
        <img src="${esc(c.artUrl)}" alt="${esc(c.name)}" loading="lazy" />
        <span class="rank-pill">${esc(c.rank)}</span>
        ${c.lockedCopies > 0 ? `<span class="lock-pill">مقفل ${c.lockedCopies}</span>` : ''}
        <span class="copy-pill">x${c.copies}</span>
      </div>
      <div class="tcg-body">
        <div class="tcg-name">${esc(c.name)}</div>
        <div class="tcg-meta">تكلفة ${c.cost} ${c.atk != null ? `· ⚔${c.atk} ♥${c.hp}` : ''}</div>
      </div>
    </div>
  `).join('');

  $('collectionGrid').querySelectorAll('.tcg-card').forEach((el) => {
    el.onclick = () => {
      const c = state.collection.find((x) => x.id === el.dataset.cid);
      if (c) openCardModal(c);
    };
  });
}

function openCardModal(c) {
  $('cardModalBody').innerHTML = `
    <div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:14px">
      <img src="${esc(c.artUrl)}" style="width:120px;height:160px;object-fit:cover;object-position:top center;border-radius:12px" />
      <div style="flex:1;min-width:180px">
        <div class="badge">${esc(c.rank)} · x${c.copies}</div>
        <h3 style="margin:6px 0">${esc(c.name)}</h3>
        <div class="small muted" style="margin-bottom:8px">${esc(c.description || '')}</div>
        <div class="small">بيع: <strong>${c.sellValue}</strong> كوكيز · تفكيك: <strong>${c.dismantleValue}</strong> شظية</div>
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
      <button class="btn btn-gold btn-sm" id="mSell">بيع نسخة (+${c.sellValue})</button>
      <button class="btn btn-purple btn-sm" id="mDismantle">تفكيك نسخة (+${c.dismantleValue})</button>
      <button class="btn btn-cyan btn-sm" id="mMastery">ترقية إتقان</button>
      <button class="btn btn-outline btn-sm" id="mFuse">دمج (Fusion)</button>
      <button class="btn btn-outline btn-sm" id="mLockToggle">${c.lockedCopies > 0 ? 'فك القفل' : 'قفل الحماية'}</button>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:8px">
      <input type="number" id="mListPrice" placeholder="سعر العرض بالمتجر" min="10" style="flex:1" />
      <button class="btn btn-outline btn-sm" id="mListBtn">عرض بالمتجر</button>
    </div>
    <div style="display:flex;gap:8px">
      <input type="number" id="mAucPrice" placeholder="سعر بداية المزاد" min="50" style="flex:1" />
      <button class="btn btn-gold btn-sm" id="mAucBtn">بدء مزاد (5 د)</button>
    </div>
  `;
  $('cardModal').style.display = 'grid';

  $('mSell').onclick = async () => {
    const r = await api('/api/cards/sell', { method: 'POST', body: JSON.stringify({ cardId: c.id }) });
    if (!r.ok) return toast(r.error);
    toast(`تم بيع نسخة مقابل +${r.gained} كوكيز!`);
    $('cardModal').style.display = 'none';
    refreshMe();
    loadCollection();
  };
  $('mDismantle').onclick = async () => {
    const r = await api('/api/cards/dismantle', { method: 'POST', body: JSON.stringify({ cardId: c.id }) });
    if (!r.ok) return toast(r.error);
    toast(`تم التفكيك مقابل +${r.gained} شظية!`);
    $('cardModal').style.display = 'none';
    refreshMe();
    loadCollection();
  };
  $('mMastery').onclick = async () => {
    const r = await api('/api/mastery/upgrade', { method: 'POST', body: JSON.stringify({ cardId: c.id }) });
    if (!r.ok) return toast(r.error);
    toast('تمت ترقية إتقان البطاقة!');
    refreshMe();
  };
  $('mFuse').onclick = async () => {
    const r = await api('/api/cards/fuse', { method: 'POST', body: JSON.stringify({ cardId: c.id }) });
    if (!r.ok) return toast(r.error || 'تعذر الدمج.');
    sfx('rare');
    toast(r.message || r.summary || 'تم الدمج بنجاح!');
    $('cardModal').style.display = 'none';
    refreshMe();
    loadCollection();
  };
  $('mLockToggle').onclick = async () => {
    const lockNow = !(c.lockedCopies > 0);
    const r = await api('/api/cards/lock', { method: 'POST', body: JSON.stringify({ cardId: c.id, lock: lockNow }) });
    if (!r.ok) return toast(r.error);
    toast(lockNow ? 'تم قفل البطاقة لحمايتها.' : 'تم فك قفل البطاقة.');
    $('cardModal').style.display = 'none';
    loadCollection();
  };
  $('mAucBtn').onclick = async () => {
    const startPrice = Number($('mAucPrice').value) || 100;
    const r = await api('/api/auctions/create', { method: 'POST', body: JSON.stringify({ cardId: c.id, startPrice, minutes: 5 }) });
    if (!r.ok) return toast(r.error);
    toast('تم إنشاء المزاد لمدة 5 دقائق!');
    $('cardModal').style.display = 'none';
    loadCollection();
  };
  $('mListBtn').onclick = async () => {
    const price = Number($('mListPrice').value);
    const r = await api('/api/market/list', { method: 'POST', body: JSON.stringify({ cardId: c.id, price }) });
    if (!r.ok) return toast(r.error);
    toast('تم عرض البطاقة في المتجر!');
    $('cardModal').style.display = 'none';
    loadCollection();
  };
}

// --- DECKS (Full Create / Edit / Delete / Leader) ---
let deckCache = { decks: [], ownedInstances: [], rules: { minCards: 10, maxCards: 30, maxCopiesPerCard: 3 } };
let editingDeck = { deckId: null, name: '', selectedIds: [], missingCardIds: [], leaderId: null };

async function loadDecks() {
  if (!state.user) {
    $('decksGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لإدارة تشكيلاتك.</p>`;
    return;
  }
  const r = await api('/api/decks');
  if (!r.ok) return toast(r.error);
  deckCache = {
    decks: r.decks || [],
    ownedInstances: r.ownedInstances || [],
    rules: r.rules || { minCards: 10, maxCards: 30, maxCopiesPerCard: 3 },
  };
  $('decksGrid').innerHTML = deckCache.decks.map((d) => `
    <div class="item-card ${d.active ? 'active-deck' : ''}">
      <div class="row-between"><strong>${esc(d.name)}</strong>${d.active ? `<span class="badge">مفعّلة</span>` : ''}</div>
      <div class="small muted">${d.count} بطاقة${d.leaderInstanceId ? ' · لها قائد' : ''}</div>
      ${(d.preview || []).length ? `<div class="deck-preview-strip">${d.preview.map((pc) => `<img src="${esc(pc.artUrl)}" alt="${esc(pc.name)}" title="${esc(pc.name)} (${esc(pc.rank)})" />`).join('')}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
        ${d.active ? '' : `<button class="btn btn-gold btn-sm" data-act="${esc(d.deckId)}">تفعيل</button>`}
        <button class="btn btn-cyan btn-sm" data-dedit="${esc(d.deckId)}">تعديل</button>
        <button class="btn btn-danger btn-sm" data-ddel="${esc(d.deckId)}">حذف</button>
      </div>
    </div>
  `).join('') || `<p class="muted">لا توجد تشكيلات بعد. اضغط "إنشاء تشكيلة جديدة" أو "إنشاء تشكيلة تلقائية".</p>`;

  $('decksGrid').querySelectorAll('button[data-act]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/decks/activate', { method: 'POST', body: JSON.stringify({ deckId: btn.dataset.act }) });
      if (!res.ok) return toast(res.error);
      toast('تم تفعيل التشكيلة!');
      loadDecks();
    };
  });
  $('decksGrid').querySelectorAll('button[data-dedit]').forEach((btn) => {
    btn.onclick = () => {
      const d = deckCache.decks.find((x) => x.deckId === btn.dataset.dedit);
      if (d) openDeckEditor(d);
    };
  });
  $('decksGrid').querySelectorAll('button[data-ddel]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('هل تريد حذف هذه التشكيلة نهائياً؟ (لن تُحذف بطاقاتك)')) return;
      const res = await api('/api/decks/delete', { method: 'POST', body: JSON.stringify({ deckId: btn.dataset.ddel }) });
      if (!res.ok) return toast(res.error);
      toast('تم حذف التشكيلة.');
      loadDecks();
    };
  });
}

function openDeckEditor(deck = null) {
  const ownedSet = new Set((deckCache.ownedInstances || []).map((x) => x.instanceId));
  const cleanIds = deck ? (deck.instanceIds || []).filter((id) => ownedSet.has(id)) : [];
  editingDeck = {
    deckId: deck ? deck.deckId : null,
    name: deck ? deck.name : `تشكيلتي ${deckCache.decks.length + 1}`,
    selectedIds: [...cleanIds],
    leaderId: deck && ownedSet.has(deck.leaderInstanceId) ? deck.leaderInstanceId : null,
  };
  $('deckModalTitle').textContent = deck ? `تعديل: ${deck.name}` : 'إنشاء تشكيلة جديدة';
  $('deckEditName').value = editingDeck.name;
  $('deckEditSearch').value = '';
  $('deckEditRank').value = '';
  if ($('deShowUnowned')) $('deShowUnowned').checked = false;
  editingDeck.missingCardIds = [];
  renderDeckPicker();
  $('deckModal').style.display = 'grid';
}

function renderDeckPicker() {
  const q = ($('deckEditSearch').value || '').trim().toLowerCase();
  const rank = $('deckEditRank').value;
  const selSet = new Set(editingDeck.selectedIds);
  const rules = deckCache.rules || { minCards: 10, maxCards: 30, maxCopiesPerCard: 3, rankLimits: { SSS: 1, SS: 2, S: 4 } };
  const _minC = rules.minCards ?? rules.minSize ?? 10;
  const _maxC = rules.maxCards ?? rules.maxSize ?? 30;
  const _maxCopies = rules.maxCopiesPerCard ?? 3;
  const _rankLimits = (rules.rankLimits && Object.keys(rules.rankLimits).length) ? rules.rankLimits : { SSS: 1, SS: 2, S: 4 };
  const instMap = new Map((deckCache.ownedInstances || []).map((x) => [x.instanceId, x]));
  const rankCounts = {};
  const copyCounts = {};
  editingDeck.selectedIds.forEach((sid) => {
    const row = instMap.get(sid);
    if (!row) return;
    rankCounts[row.rank] = (rankCounts[row.rank] || 0) + 1;
    copyCounts[row.cardId] = (copyCounts[row.cardId] || 0) + 1;
  });
  const limText = Object.entries(_rankLimits).map(([rk, lim]) => `${rk}: ${rankCounts[rk] || 0}/${lim}`).join(' · ');
  $('deckEditCount').textContent = `${editingDeck.selectedIds.length} / ${_maxC} (الأدنى ${_minC})${limText ? ' | ' + limText : ''}`;

  const showUnowned = Boolean($('deShowUnowned')?.checked);
  const ownedCardIds = new Set((deckCache.ownedInstances || []).map((x) => x.cardId));
  const missingList = editingDeck.missingCardIds || [];
  const missingCounts = {};
  missingList.forEach((cid) => { missingCounts[cid] = (missingCounts[cid] || 0) + 1; });

  const baseList = [...deckCache.ownedInstances];
  if (showUnowned && Array.isArray(state.allCards)) {
    state.allCards.forEach((c) => {
      if (!ownedCardIds.has(c.id)) {
        baseList.push({
          instanceId: 'UNOWNED:' + c.id,
          cardId: c.id,
          name: c.name,
          rank: c.rank,
          cost: c.cost || 0,
          artUrl: `/api/card-image?id=${encodeURIComponent(c.id)}`,
          unowned: true,
        });
      }
    });
  }

  $('deckEditCount').textContent = `${editingDeck.selectedIds.length + missingList.length} / ${_maxC} (الأدنى ${_minC})${missingList.length ? ` | ناقصة: ${missingList.length}` : ''}${limText ? ' | ' + limText : ''}`;

  const list = baseList.filter((it) => {
    if (rank && it.rank !== rank) return false;
    if (q && !((it.name || '').toLowerCase().includes(q) || (it.cardId || '').toLowerCase().includes(q))) return false;
    return true;
  }).sort((a, b) => {
    const as = (selSet.has(a.instanceId) || missingCounts[a.cardId] > 0) ? 1 : 0;
    const bs = (selSet.has(b.instanceId) || missingCounts[b.cardId] > 0) ? 1 : 0;
    if (as !== bs) return bs - as;
    return (RANK_ORDER[b.rank] || 0) - (RANK_ORDER[a.rank] || 0);
  });

  $('deckPickerGrid').innerHTML = list.map((it) => {
    const picked = it.unowned ? (missingCounts[it.cardId] > 0) : selSet.has(it.instanceId);
    const isLeader = !it.unowned && editingDeck.leaderId === it.instanceId;
    return `
      <div class="tcg-card deck-pick-card rank-${esc(it.rank)} ${picked ? 'picked' : ''} ${isLeader ? 'is-leader' : ''}" style="${(!picked && ((typeof _rankLimits[it.rank] === 'number' && (rankCounts[it.rank] || 0) >= _rankLimits[it.rank]) || (copyCounts[it.cardId] || 0) >= _maxCopies)) ? 'opacity:0.45' : ''}" data-inst="${esc(it.instanceId)}" data-unowned="${it.unowned ? '1' : '0'}" data-cid="${esc(it.cardId)}">
        <div class="tcg-art">
          <img src="${esc(it.artUrl)}" alt="${esc(it.name)}" loading="lazy" />
          <span class="rank-pill">${esc(it.rank)}</span>
          ${it.unowned ? `<span class="unowned-pill">غير مملوكة${missingCounts[it.cardId] ? ` ×${missingCounts[it.cardId]}` : ''}</span>` : ''}
          ${isLeader ? `<span class="leader-pill">قائد</span>` : ''}
        </div>
        <div class="tcg-body">
          <div class="tcg-name">${esc(it.name)}</div>
          <div class="tcg-meta">تكلفة ${it.cost}</div>
          ${picked && !it.unowned ? `<button class="btn btn-outline btn-sm" data-setleader="${esc(it.instanceId)}" style="margin-top:4px;font-size:10px;padding:3px 6px">${isLeader ? 'إلغاء القائد' : 'تعيين قائد'}</button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  $('deckPickerGrid').querySelectorAll('button[data-setleader]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const id = btn.dataset.setleader;
      editingDeck.leaderId = editingDeck.leaderId === id ? null : id;
      renderDeckPicker();
    };
  });

  $('deckPickerGrid').querySelectorAll('.deck-pick-card').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.inst;
      if (el.dataset.unowned === '1') {
        const cid = el.dataset.cid;
        editingDeck.missingCardIds = editingDeck.missingCardIds || [];
        const ix = editingDeck.missingCardIds.indexOf(cid);
        if (ix >= 0) editingDeck.missingCardIds.splice(ix, 1);
        else editingDeck.missingCardIds.push(cid);
        sfx('click');
        renderDeckPicker();
        return;
      }
      const idx = editingDeck.selectedIds.indexOf(id);
      if (idx >= 0) {
        editingDeck.selectedIds.splice(idx, 1);
        if (editingDeck.leaderId === id) editingDeck.leaderId = null;
      } else {
        const card = instMap.get(id);
        if (!card) return toast('لا تملك هذه البطاقة.');
        if (editingDeck.selectedIds.length >= _maxC) {
          return toast(`وصلت للحد الأقصى (${_maxC} بطاقة).`);
        }
        const rkLim = _rankLimits[card.rank];
        if (typeof rkLim === 'number' && (rankCounts[card.rank] || 0) >= rkLim) {
          return toast(`وصلت للحد الأقصى لتصنيف ${card.rank} (${rkLim} بطاقة فقط في التشكيلة).`);
        }
        if ((copyCounts[card.cardId] || 0) >= _maxCopies) {
          return toast(`الحد الأقصى للنسخ من نفس البطاقة (${card.name}) هو ${_maxCopies}.`);
        }
        editingDeck.selectedIds.push(id);
      }
      renderDeckPicker();
    };
  });
}

// --- CRAFT ---
async function loadCraft() {
  if (!state.allCards.length) {
    const r = await api('/api/cards');
    if (r.ok) state.allCards = r.cards || [];
  }
  renderCraft();
}

function renderCraft() {
  const q = ($('craftSearch').value || '').trim().toLowerCase();
  const rank = $('craftRank').value;
  const list = state.allCards.filter((c) => {
    if (!c.craftCost) return false;
    if (rank && c.rank !== rank) return false;
    if (q && !(c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q))) return false;
    return true;
  }).slice(0, 80);

  $('craftGrid').innerHTML = list.map((c) => `
    <div class="tcg-card rank-${esc(c.rank)}">
      <div class="tcg-art">
        <img src="${esc(c.artUrl)}" alt="${esc(c.name)}" loading="lazy" />
        <span class="rank-pill">${esc(c.rank)}</span>
      </div>
      <div class="tcg-body">
        <div class="tcg-name">${esc(c.name)}</div>
        <div class="tcg-meta">${c.craftCost} شظية</div>
        <div class="tcg-actions"><button class="btn btn-purple btn-sm btn-block" data-craft="${esc(c.id)}">صناعة</button></div>
      </div>
    </div>
  `).join('');

  $('craftGrid').querySelectorAll('button[data-craft]').forEach((btn) => {
    btn.onclick = async () => {
      if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
      const r = await api('/api/cards/craft', { method: 'POST', body: JSON.stringify({ cardId: btn.dataset.craft }) });
      if (!r.ok) return toast(r.error);
      toast(`تمت صناعة ${r.card.name}!`);
      refreshMe();
    };
  });
}

// --- MARKET ---
async function loadMarket() {
  const r = await api('/api/market');
  if (!r.ok) return toast(r.error);
  const mineOnly = $('marketMineOnly').checked;
  const items = (r.listings || []).filter((it) => !mineOnly || (state.user && it.sellerId === state.user.id));
  $('marketGrid').innerHTML = items.map((it) => {
    const isMine = state.user && it.sellerId === state.user.id;
    return `
      <div class="tcg-card rank-${esc(it.card?.rank || 'F')}">
        <div class="tcg-art">
          <img src="/api/card-image?id=${encodeURIComponent(it.card?.id || '')}" data-fallback="${esc(it.card?.artUrl || '')}" alt="${esc(it.card?.name || '')}" loading="lazy" onerror="if(this.dataset.fallback&&this.src!==this.dataset.fallback){this.src=this.dataset.fallback;}" />
          <span class="rank-pill">${esc(it.card?.rank || '')}</span>
        </div>
        <div class="tcg-body">
          <div class="tcg-name">${esc(it.card?.name || it.cardId)}</div>
          ${it.sellerName ? `<div class="small muted">البائع: ${esc(it.sellerName)}</div>` : ''}<div style="color:var(--gold);font-weight:900">${it.price} كوكيز</div>
          <div class="tcg-actions">
            ${isMine
              ? `<button class="btn btn-danger btn-sm btn-block" data-cancel="${esc(it.listingId)}">إلغاء العرض</button>`
              : `<button class="btn btn-gold btn-sm btn-block" data-buy="${esc(it.listingId)}">شراء</button>`
            }
          </div>
        </div>
      </div>
    `;
  }).join('') || `<p class="muted">لا توجد عروض حالياً.</p>`;

  $('marketGrid').querySelectorAll('button[data-buy]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/market/buy', { method: 'POST', body: JSON.stringify({ listingId: btn.dataset.buy }) });
      if (!res.ok) return toast(res.error);
      toast('تم الشراء بنجاح!');
      refreshMe();
      loadMarket();
    };
  });
  $('marketGrid').querySelectorAll('button[data-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/market/cancel', { method: 'POST', body: JSON.stringify({ listingId: btn.dataset.cancel }) });
      if (!res.ok) return toast(res.error);
      toast('تم إلغاء العرض.');
      loadMarket();
    };
  });
}

// --- WISHLIST ---
async function loadWishlist() {
  if (!state.user) {
    $('wishlistGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لإدارة قائمة الأماني.</p>`;
    return;
  }
  const r = await api('/api/wishlist');
  if (!r.ok) return toast(r.error);
  $('wishlistGrid').innerHTML = (r.items || []).map((it) => `
    <div class="tcg-card rank-${esc(it.card?.rank || 'F')}">
      <div class="tcg-art">
        <img src="${esc(it.card?.artUrl || '')}" alt="${esc(it.card?.name || '')}" loading="lazy" />
        <span class="rank-pill">${esc(it.card?.rank || '')}</span>
      </div>
      <div class="tcg-body">
        <div class="tcg-name">${esc(it.card?.name || it.cardId)}</div>
        <div class="tcg-actions"><button class="btn btn-danger btn-sm btn-block" data-wrm="${esc(it.cardId)}">إزالة</button></div>
      </div>
    </div>
  `).join('') || `<p class="muted">قائمة الأماني فارغة.</p>`;

  $('wishlistGrid').querySelectorAll('button[data-wrm]').forEach((btn) => {
    btn.onclick = async () => {
      await api('/api/wishlist/remove', { method: 'POST', body: JSON.stringify({ cardId: btn.dataset.wrm }) });
      loadWishlist();
    };
  });
}

// --- QUESTS & SYNERGY ---
async function loadQuestsTab() {
  if (!state.user) {
    $('questsGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لعرض المهام اليومية.</p>`;
    return;
  }
  const [qr, sr] = await Promise.all([api('/api/quests'), api('/api/synergy')]);
  loadAchievements();
  if (qr.ok) {
    $('questsGrid').innerHTML = (qr.quests || []).map((q) => {
      const pct = q.target ? Math.min(100, Math.round((q.progress / q.target) * 100)) : 0;
      return `
        <div class="item-card ${q.claimed ? 'equipped' : (q.completed ? 'unlocked' : '')}">
          <div class="row-between"><strong>${esc(q.title || q.name || q.id)}</strong><span class="badge">${q.progress}/${q.target}</span></div>
          <div class="small muted">${esc(q.description || '')}</div>
          <div class="pity-bar"><div class="pity-fill" style="width:${pct}%"></div></div>
          <div class="small">${q.claimed ? 'تم الاستلام' : `المكافأة: +${q.reward || q.rewardCookies || 0} كوكيز${q.rewardShards ? ` / +${q.rewardShards} شظية` : ''}`}</div>
        </div>
      `;
    }).join('') || `<p class="muted">لا توجد مهام اليوم.</p>`;
  }
  if (sr.ok && sr.synergy) {
    const fams = sr.synergy.families || sr.synergy.activeBonuses || [];
    $('synergyBox').innerHTML = Array.isArray(fams) && fams.length
      ? fams.map((f) => `<div style="margin-bottom:8px">
          <div class="row-between small"><strong>${esc(f.label || f.family || f.name)}</strong><span>${f.owned ?? 0}/${f.total ?? 0} (${f.pct ?? 0}%)${f.complete ? ' · مكتملة' : ''}</span></div>
          <div class="pity-bar"><div class="pity-fill" style="width:${Math.min(100, f.pct || 0)}%"></div></div>
        </div>`).join('')
      : 'اجمع بطاقات من نفس العائلة لتفعيل مكافآت التناغم.';
  }
}

let bgCache = [];
let bgFilter = 'all';

async function loadBackgroundsTab() {
  if (!state.user) {
    $('backgroundsGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لعرض وشراء خلفيات البوت.</p>`;
    return;
  }
  const r = await api('/api/backgrounds');
  if (!r.ok) return toast(r.error);
  bgCache = r.backgrounds || [];
  renderBackgrounds();
}

function renderBackgrounds() {
  const unlockedCnt = bgCache.filter((b) => b.unlocked).length;
  const activeSiteUrl = getSavedSiteBg();
  if ($('bgSummaryText')) {
    $('bgSummaryText').textContent = `تم فتح ${unlockedCnt} من أصل ${bgCache.length} خلفية — اختر خلفية للحلبة وأخرى مستقلة للموقع.`;
  }
  const list = bgCache.filter((b) => {
    if (bgFilter === 'owned') return b.unlocked;
    if (bgFilter === 'buy') return !b.unlocked && b.price > 0;
    if (bgFilter === 'locked') return !b.unlocked && !b.price;
    return true;
  });

  $('backgroundsGrid').innerHTML = list.map((b) => {
    const isSiteActive = Boolean(b.url && activeSiteUrl === b.url);
    const badgeTxt = b.selected && isSiteActive ? 'حلبة + موقع' : (b.selected ? 'خلفية الحلبة' : (isSiteActive ? 'خلفية الموقع' : (b.unlocked ? 'مملوكة' : (b.price > 0 ? `${b.price} كوكيز` : 'شرط خاص'))));
    return `
    <div class="item-card ${b.selected || isSiteActive ? 'equipped' : (b.unlocked ? 'unlocked' : '')}">
      ${b.url ? `<div class="bg-preview"><img src="${esc(b.url)}" alt="${esc(b.name)}" loading="lazy" /></div>` : `<div class="bg-preview" style="display:grid;place-items:center;color:var(--muted);font-size:12px">الحلبة الملكية الافتراضية</div>`}
      <div class="row-between"><strong>${esc(b.name)}</strong><span class="badge">${badgeTxt}</span></div>
      <div class="small muted">${esc(b.description || b.reason || '')}</div>
      <div style="display:flex;gap:6px;margin-top:auto;flex-wrap:wrap">
        ${b.unlocked ? `
          <button class="btn ${b.selected ? 'btn-outline' : 'btn-gold'} btn-sm" style="flex:1" data-bgsel="${esc(b.id)}" ${b.selected ? 'disabled' : ''}>${b.selected ? 'مفعلة للحلبة' : 'للحلبة'}</button>
          ${b.url ? `<button class="btn ${isSiteActive ? 'btn-outline' : 'btn-cyan'} btn-sm" style="flex:1" data-bgsite="${esc(b.url)}">${isSiteActive ? 'مفعلة للموقع' : 'للموقع'}</button>` : ''}
        ` : (b.price > 0
          ? `<button class="btn btn-gold btn-sm btn-block" data-bgbuy="${esc(b.id)}">شراء (${b.price})</button>`
          : `<button class="btn btn-outline btn-sm btn-block" disabled>مقفلة</button>`
        )}
      </div>
    </div>`;
  }).join('') || `<p class="muted">لا توجد خلفيات مطابقة لهذا الفلتر.</p>`;

  $('backgroundsGrid').querySelectorAll('button[data-bgsel]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/backgrounds/select', { method: 'POST', body: JSON.stringify({ bgId: btn.dataset.bgsel }) });
      if (!res.ok) return toast(res.error);
      toast('تم تعيين الخلفية لحلبة المعركة!');
      await refreshMe();
      loadBackgroundsTab();
    };
  });
  $('backgroundsGrid').querySelectorAll('button[data-bgsite]').forEach((btn) => {
    btn.onclick = () => {
      const url = btn.dataset.bgsite;
      try { localStorage.setItem('ccg_site_bg', url); localStorage.removeItem('ccg_site_bg_cleared'); } catch {}
      applySiteBackground(url);
      sfx('click');
      toast('تم تعيين الخلفية للموقع بالكامل!');
      renderBackgrounds();
    };
  });
  $('backgroundsGrid').querySelectorAll('button[data-bgbuy]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/backgrounds/buy', { method: 'POST', body: JSON.stringify({ bgId: btn.dataset.bgbuy }) });
      if (!res.ok) return toast(res.error);
      sfx('rare');
      toast('تم شراء الخلفية!');
      await refreshMe();
      loadBackgroundsTab();
    };
  });
}

// --- TITLES ---
async function loadTitlesTab() {
  if (!state.user) {
    $('titlesGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لعرض ألقابك وخلفياتك.</p>`;
    return;
  }
  const tr = await api('/api/titles');
  if (tr.ok) {
    $('titlesSummaryText').textContent = `مفتوح ${tr.unlockedCount || 0} من أصل ${tr.totalCount || 0} لقب · اللقب الفعال: ${tr.activeTitleName || 'لا يوجد'}`;
    if (tr.perksSummary) {
      $('perksBox').style.display = 'block';
      $('perksBox').textContent = tr.perksSummary;
    } else {
      $('perksBox').style.display = 'none';
    }
    $('titlesGrid').innerHTML = (tr.titles || []).map((t) => `
      <div class="item-card ${t.equipped ? 'equipped' : (t.unlocked ? 'unlocked' : 'locked')}">
        <div class="row-between">
          <strong>${esc(t.name)}</strong>
          <span class="badge">${t.equipped ? 'مجهّز' : (t.unlocked ? 'مفتوح' : 'مقفل')}</span>
        </div>
        <div class="small muted">${esc(t.desc || '')}</div>
        ${t.unlocked && !t.equipped ? `<button class="btn btn-gold btn-sm" data-equip="${esc(t.id)}">تجهيز اللقب</button>` : ''}
      </div>
    `).join('');

    $('titlesGrid').querySelectorAll('button[data-equip]').forEach((btn) => {
      btn.onclick = async () => {
        const res = await api('/api/titles/equip', { method: 'POST', body: JSON.stringify({ titleId: btn.dataset.equip }) });
        if (!res.ok) return toast(res.error);
        toast('تم تجهيز اللقب!');
        refreshMe();
        loadTitlesTab();
      };
    });
  }


}

async function loadShop() {
  if (!state.user) {
    $('shopGrid').innerHTML = `<p class="muted">سجل الدخول بديسكورد لتصفح المتجر الدوري.</p>`;
    return;
  }
  const r = await api('/api/shop');
  if (!r.ok) return toast(r.error);
  const mins = Math.max(1, Math.ceil((r.nextRefreshMs || 0) / 60000));
  $('shopTimerText').textContent = `يتجدد المتجر الدوري خلال ${mins} دقيقة تقريباً.`;
  $('shopGrid').innerHTML = (r.items || []).map((it) => `
    <div class="tcg-card rank-${esc(it.card?.rank || 'F')} ${it.bought ? 'supply-soldout' : ''}">
      <div class="tcg-art">
        <img src="${esc(it.card?.artUrl || '')}" alt="${esc(it.card?.name || '')}" loading="lazy" />
        <span class="rank-pill">${esc(it.card?.rank || '')}</span>
      </div>
      <div class="tcg-body">
        <div class="tcg-name">${esc(it.card?.name || '')}</div>
        ${it.sellerName ? `<div class="small muted">البائع: ${esc(it.sellerName)}</div>` : ''}<div style="color:var(--gold);font-weight:900">${it.price} كوكيز</div>
        <div class="tcg-actions">
          ${it.bought
            ? `<button class="btn btn-outline btn-sm btn-block" disabled>تم الشراء</button>`
            : `<button class="btn btn-gold btn-sm btn-block" data-sbuy="${esc(it.card?.id || '')}">شراء</button>`
          }
        </div>
      </div>
    </div>
  `).join('') || `<p class="muted">المتجر الدوري فارغ حالياً.</p>`;

  $('shopGrid').querySelectorAll('button[data-sbuy]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/shop/buy', { method: 'POST', body: JSON.stringify({ cardId: btn.dataset.sbuy }) });
      if (!res.ok) return toast(res.error);
      sfx('rare');
      toast(`تم شراء ${res.card?.name || 'البطاقة'}!`);
      refreshMe();
      loadShop();
    };
  });
}

async function loadAchievements() {
  if (!state.user) return;
  const r = await api('/api/achievements');
  if (!r.ok) return;
  const list = r.achievements || [];
  $('achievementsGrid').innerHTML = list.map((a) => {
    const pct = a.target ? Math.min(100, Math.round(((a.current || 0) / a.target) * 100)) : 0;
    return `
      <div class="item-card ${a.isClaimed ? 'equipped' : (a.done ? 'unlocked' : 'locked')}">
        <div class="row-between"><strong>${esc(a.name || a.id)}</strong><span class="badge">${a.isClaimed ? 'مستلم' : (a.done ? 'جاهز للاستلام' : `${a.current || 0}/${a.target}`)}</span></div>
        <div class="small muted">${esc(a.desc || '')}</div>
        <div class="pity-bar"><div class="pity-fill" style="width:${pct}%"></div></div>
        <div class="small">+${a.cookies || 0} كوكيز · +${a.shards || 0} شظية</div>
      </div>
    `;
  }).join('') || `<p class="muted">لا توجد إنجازات متاحة.</p>`;
}

async function loadClansTab() {
  if (!state.user) {
    $('myClanBox').innerHTML = `<p class="muted">سجل الدخول بديسكورد للوصول إلى الكلانات.</p>`;
    return;
  }
  const r = await api('/api/clans');
  if (!r.ok) return toast(r.error);
  if (r.myClan) {
    const c = r.myClan;
    $('myClanBox').innerHTML = `
      <div class="row-between">
        <div>
          <h3>${esc(c.name)} <span class="badge">مستوى ${c.level || 1}</span></h3>
          <div class="small muted">الأعضاء: ${(c.members || []).length}/${r.maxMembers || 5} · النقاط: ${c.points || 0} · الانتصارات: ${c.wins || 0}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-gold btn-sm" id="btnClanClaim">مكافأة الأسبوع</button>
          <button class="btn btn-danger btn-sm" id="btnClanLeave">مغادرة</button>
        </div>
      </div>
    `;
    $('btnClanClaim').onclick = async () => {
      const res = await api('/api/clans/claim', { method: 'POST' });
      if (!res.ok) return toast(res.error);
      sfx('win');
      toast(res.message || `تم استلام مكافأة الكلان!`);
      refreshMe();
    };
    $('btnClanLeave').onclick = async () => {
      if (!confirm('هل تريد مغادرة الكلان؟')) return;
      const res = await api('/api/clans/leave', { method: 'POST' });
      if (!res.ok) return toast(res.error);
      toast('تمت مغادرة الكلان.');
      loadClansTab();
    };
  } else {
    $('myClanBox').innerHTML = `
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <div style="flex:1;min-width:220px;display:flex;gap:8px">
          <input type="text" id="clanCreateName" placeholder="اسم الكلان الجديد (${r.createCost || 300} كوكيز)" style="flex:1" />
          <button class="btn btn-gold btn-sm" id="btnClanCreate">إنشاء</button>
        </div>
        <div style="flex:1;min-width:220px;display:flex;gap:8px">
          <input type="text" id="clanJoinName" placeholder="اسم الكلان للانضمام" style="flex:1" />
          <button class="btn btn-cyan btn-sm" id="btnClanJoin">انضمام</button>
        </div>
      </div>
    `;
    $('btnClanCreate').onclick = async () => {
      const name = ($('clanCreateName').value || '').trim();
      const res = await api('/api/clans/create', { method: 'POST', body: JSON.stringify({ name }) });
      if (!res.ok) return toast(res.error);
      toast('تم إنشاء الكلان بنجاح!');
      refreshMe();
      loadClansTab();
    };
    $('btnClanJoin').onclick = async () => {
      const name = ($('clanJoinName').value || '').trim();
      const res = await api('/api/clans/join', { method: 'POST', body: JSON.stringify({ name }) });
      if (!res.ok) return toast(res.error);
      toast('تم الانضمام للكلان!');
      loadClansTab();
    };
  }

  $('clansLbBox').innerHTML = (r.leaderboard || []).length
    ? r.leaderboard.map((c, i) => `<div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--border)"><strong>#${i + 1} ${esc(c.name)} (مستوى ${c.level || 1})</strong><span class="small muted">${c.points || 0} نقطة · ${(c.members || []).length} أعضاء</span></div>`).join('')
    : '<p class="muted">لا توجد كلانات بعد.</p>';
}

function renderCatalog() {
  const q = ($('catSearch')?.value || '').trim().toLowerCase();
  const rank = $('catRank')?.value || '';
  const type = $('catType')?.value || '';
  const list = state.allCards.filter((c) => {
    if (rank && c.rank !== rank) return false;
    if (type && c.type !== type) return false;
    if (q && !(c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q))) return false;
    return true;
  }).sort((a, b) => (RANK_ORDER[b.rank] || 0) - (RANK_ORDER[a.rank] || 0));

  $('catalogSummary').textContent = `عرض ${list.length} من أصل ${state.allCards.length} بطاقة`;
  $('catalogGrid').innerHTML = list.slice(0, 120).map((c) => `
    <div class="tcg-card rank-${esc(c.rank)}" data-catid="${esc(c.id)}">
      <div class="tcg-art">
        <img src="${esc(c.artUrl)}" alt="${esc(c.name)}" loading="lazy" />
        <span class="rank-pill">${esc(c.rank)}</span>
      </div>
      <div class="tcg-body">
        <div class="tcg-name">${esc(c.name)}</div>
        <div class="tcg-meta">تكلفة ${c.cost} ${c.atk != null ? `· ⚔${c.atk} ♥${c.hp}` : ''}</div>
      </div>
    </div>
  `).join('');

  $('catalogGrid').querySelectorAll('.tcg-card').forEach((el) => {
    el.onclick = () => {
      const c = state.allCards.find((x) => x.id === el.dataset.catid);
      if (c) inspectBattleCard(c);
    };
  });
}

let specPollTimer = null;
let specChatPollTimer = null;
let specMatchId = null;
let specPaused = false;
let specLastHp = {};
let specLastLogLen = 0;
let specPrevMatchHp = null;
let specPrevRound = null;
let specPrevStatus = null;

function stopSpecPoll() {
  if (specPollTimer) { clearInterval(specPollTimer); specPollTimer = null; }
  if (specChatPollTimer) { clearInterval(specChatPollTimer); specChatPollTimer = null; }
  clearAllBattleFxNodes();
}

function hpBarClass(hp, maxHp) {
  const pct = maxHp > 0 ? (hp / maxHp) * 100 : 0;
  if (pct <= 30) return 'low';
  if (pct <= 60) return 'mid';
  return '';
}

function renderHpBar(hp, maxHp) {
  const pct = Math.max(0, Math.min(100, maxHp > 0 ? Math.round((hp / maxHp) * 100) : 0));
  return `<div class="spec-hp-track"><div class="spec-hp-fill ${hpBarClass(hp, maxHp)}" style="width:${pct}%"></div></div>`;
}

async function loadLiveMatches() {
  const r = await api('/api/matches/live');
  const grid = $('liveMatchesGrid');
  if (!grid) return;
  if (!r.ok || !(r.matches || []).length) {
    grid.innerHTML = `<p class="muted small">لا توجد مباريات نشطة حالياً.</p>`;
    return;
  }
  grid.innerHTML = r.matches.map((m) => {
    const modeLabel = m.towerFloor ? `برج طابق ${m.towerFloor}` : (m.isPve ? 'ضد البوت' : 'PvP');
    return `
      <div class="live-match-card">
        <div class="row-between">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="live-dot-pill">مباشر</span>
            <span class="badge">${esc(modeLabel)}</span>
          </div>
          <span class="badge">${m.source === 'discord' ? 'ديسكورد' : 'الموقع'}</span>
        </div>
        <div class="live-vs-row">
          <div class="live-player">
            <div class="live-player-head">${m.p1Avatar ? `<img src="${esc(m.p1Avatar)}" alt="" />` : ''}${esc(m.p1Name)}</div>
            ${renderHpBar(m.p1Hp, m.p1MaxHp || 25)}
            <span class="small muted">HP ${m.p1Hp}/${m.p1MaxHp || 25}</span>
          </div>
          <strong class="muted small">ضد</strong>
          <div class="live-player" style="text-align:left">
            <div class="live-player-head" style="justify-content:flex-end">${esc(m.p2Name)}${m.p2Avatar ? `<img src="${esc(m.p2Avatar)}" alt="" />` : ''}</div>
            ${renderHpBar(m.p2Hp, m.p2MaxHp || 25)}
            <span class="small muted">HP ${m.p2Hp}/${m.p2MaxHp || 25}</span>
          </div>
        </div>
        <div class="row-between">
          <span class="small muted">جولة ${m.round}</span>
          <button class="btn btn-cyan btn-sm" data-spec="${esc(m.matchId)}">مشاهدة المباراة</button>
        </div>
      </div>
    `;
  }).join('');
  grid.querySelectorAll('button[data-spec]').forEach((btn) => {
    btn.onclick = () => openSpectator(btn.dataset.spec);
  });
}

function inspectSpectatorUnit(u) {
  const cid = u.cardId || u.id || '';
  const body = $('cardModalBody');
  if (!body) return;
  const imgUrl = cid ? discordCardUrl(cid, u.artUrl) : (u.artUrl || '');
  body.innerHTML = `
    <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start;justify-content:center">
      <img id="specInspImg" class="zoomable-card-img" src="${esc(imgUrl)}" alt="" style="width:220px;max-width:100%;border-radius:12px;object-fit:contain;background:#0b0e17" title="اضغط لعرض الصورة كاملة" />
      <div style="flex:1;min-width:180px">
        <span class="badge">${esc(u.rank || '-')}</span>
        <h3 style="margin:6px 0">${esc(u.name || '')}</h3>
        <div class="small muted" style="margin-bottom:8px">الصف: ${u.row === 'back' ? 'الخلفي' : 'الأمامي'} · الهجوم: ${u.atk} · الحياة: ${u.hp}/${u.maxHp || u.hp}</div>
        <p class="small">${esc(u.description || 'لا يوجد وصف.')}</p>
        <button type="button" class="btn btn-gold btn-sm" id="btnSpecZoomFull" style="margin-top:8px">عرض صورة البطاقة كاملة</button>
      </div>
    </div>
  `;
  const inspImg = $('specInspImg');
  if (inspImg) {
    inspImg.onerror = () => { inspImg.onerror = null; if (u.artUrl) inspImg.src = u.artUrl; };
    inspImg.onclick = () => openFullCardImage(cid, u.name || '', u.artUrl || '');
  }
  if ($('btnSpecZoomFull')) {
    $('btnSpecZoomFull').onclick = () => openFullCardImage(cid, u.name || '', u.artUrl || '');
  }
  $('cardModal').style.display = 'grid';
}

function renderSpecRow(units, prevHpMap) {
  const slots = [0, 1, 2].map((i) => {
    const u = units[i];
    if (!u) return `<div class="spec-slot-empty">خانة فارغة</div>`;
    const key = u.uid || u.id || `${u.name}_${i}`;
    const wasHp = prevHpMap[key];
    const damaged = typeof wasHp === 'number' && u.hp < wasHp;
    return `
      <div class="spec-unit-card${damaged ? ' damaged' : ''}" data-spec-unit="${esc(key)}">
        <span class="su-rank">${esc(u.rank || '')}</span>
        <img src="${esc(u.artUrl || '')}" alt="${esc(u.name)}" />
        <div class="su-name">${esc(u.name)}</div>
        <div class="su-stats"><span class="su-atk">ATK ${u.atk}</span><span class="su-hp">HP ${u.hp}</span></div>
      </div>
    `;
  });
  return `<div class="spec-slot-grid">${slots.join('')}</div>`;
}

async function loadSpecChat() {
  if (!specMatchId) return;
  const r = await api(`/api/chat?matchId=${encodeURIComponent(specMatchId)}`);
  if (!r.ok) return;
  updateChatStatusBadge($('specChatStatus'), r.status, true);
  renderChatList($('specChatMessages'), r.messages || [], 'لا توجد تعليقات بعد. شجّع اللاعبين!');
}

async function sendSpecChat() {
  if (!state.user) return toast('سجل الدخول بديسكورد للمشاركة في الدردشة.');
  const inp = $('specChatInput');
  const text = (inp?.value || '').trim();
  if (!text || !specMatchId) return;
  inp.value = '';
  const r = await api('/api/chat/send', { method: 'POST', body: JSON.stringify({ text, matchId: specMatchId }) });
  if (!r.ok) return toast(r.error || 'فشل إرسال التعليق.');
  if (r.discordError) toast(`تعذر الإرسال لثريد ديسكورد: ${r.discordError}`, 4500);
  sfx('play');
  loadSpecChat();
}

async function openSpectator(matchId) {
  specMatchId = matchId;
  specPaused = false;
  specLastHp = {};
  specLastLogLen = 0;
  specPrevMatchHp = null;
  specPrevRound = null;
  specPrevStatus = null;
  clearAllBattleFxNodes();
  if ($('btnSpecPause')) $('btnSpecPause').textContent = 'إيقاف مؤقت';
  if ($('specWinnerBanner')) $('specWinnerBanner').style.display = 'none';
  if ($('specFlash')) $('specFlash').style.display = 'none';

  const render = async () => {
    if (specPaused) return;
    const r = await api(`/api/matches/spectate?id=${encodeURIComponent(matchId)}`);
    if (!r.ok || !r.match) {
      stopSpecPoll();
      const liveBadge = $('specLiveBadge');
      if (liveBadge) { liveBadge.textContent = 'انتهت'; liveBadge.className = 'live-dot-pill ended'; }
      $('specBody').innerHTML = `<p class="muted" style="text-align:center;padding:24px">انتهت المباراة أو لم تعد متاحة للمشاهدة.</p>`;
      return;
    }
    const m = r.match;
    $('specTitle').textContent = `${m.p1.name} ضد ${m.p2.name}`;
    $('specModeBadge').textContent = m.towerFloor ? `برج طابق ${m.towerFloor}` : (m.isPve ? 'ضد البوت' : 'PvP');
    $('specRound').textContent = m.status === 'finished' ? 'انتهت' : `جولة ${m.round}`;
    const liveBadge = $('specLiveBadge');
    if (liveBadge) {
      if (m.status === 'finished') {
        liveBadge.textContent = 'انتهت';
        liveBadge.className = 'live-dot-pill ended';
      } else {
        liveBadge.textContent = 'مباشر';
        liveBadge.className = 'live-dot-pill';
      }
    }

    if (m.status === 'finished' && $('specWinnerBanner')) {
      $('specWinnerBanner').style.display = 'flex';
      $('specWinnerText').textContent = `انتهت المباراة! الفائز: ${m.winnerName || m.winnerId || '-'}`;
      if (specPollTimer) { clearInterval(specPollTimer); specPollTimer = null; }
    }

    const logArr = m.log || [];
    if (logArr.length > specLastLogLen && specLastLogLen > 0) {
      const lastEntry = logArr[logArr.length - 1];
      const line = typeof lastEntry === 'string' ? lastEntry : (lastEntry?.msg || '');
      const flash = $('specFlash');
      if (flash && line) {
        flash.textContent = line;
        flash.style.display = 'block';
        setTimeout(() => { if (flash) flash.style.display = 'none'; }, 2800);
      }
    }
    specLastLogLen = logArr.length;

    const unitLookup = {};
    const allUnits = [...(m.p1.board || []), ...(m.p2.board || [])];
    allUnits.forEach((u, idx) => { unitLookup[u.uid || u.id || `${u.name}_${idx}`] = u; });

    const drawSideHeader = (s) => {
      const isTurn = m.status === 'active' && String(m.activePlayerId) === String(s.id);
      return `
        <div class="spec-player-card${isTurn ? ' active-turn' : ''}">
          <div class="spec-player-identity">
            ${s.avatar ? `<img src="${esc(s.avatar)}" alt="" />` : ''}
            <div>
              <div style="display:flex;align-items:center;gap:6px">
                <strong>${esc(s.name)}</strong>
                ${isTurn ? `<span class="spec-turn-tag">دوره الآن</span>` : ''}
              </div>
              <div class="small muted">يد: ${s.handCount} · سحب: ${s.deckCount}</div>
            </div>
          </div>
          <div style="min-width:190px;flex:0 1 240px">
            <div class="row-between small" style="margin-bottom:3px">
              <strong>HP ${s.hp}/${s.maxHp}</strong>
              <span class="en-pill" style="padding:1px 7px;font-size:11px">EN ${s.energy}/${s.maxEnergy}</span>
            </div>
            ${renderHpBar(s.hp, s.maxHp)}
          </div>
        </div>
      `;
    };

    const p2Back = (m.p2.board || []).filter((u) => u.row === 'back');
    const p2Front = (m.p2.board || []).filter((u) => u.row !== 'back');
    const p1Front = (m.p1.board || []).filter((u) => u.row !== 'back');
    const p1Back = (m.p1.board || []).filter((u) => u.row === 'back');

    if (specDiscordMode) {
      const boardUrl = `/api/matches/board-image?id=${encodeURIComponent(m.matchId)}&viewer=${encodeURIComponent(m.activePlayerId || m.p1.id)}&t=${Date.now()}`;
      $('specBody').innerHTML =
        drawSideHeader(m.p2) +
        `<div class="discord-board-wrap"><img id="specBoardImgLive" class="discord-board-img" src="${esc(boardUrl)}" alt="حلبة ديسكورد" /></div>` +
        drawSideHeader(m.p1);
      if ($('specBoardImgLive')) {
        $('specBoardImgLive').onclick = () => openFullCardImage('', `${m.p1.name} ضد ${m.p2.name}`, boardUrl);
      }
    } else {
      const _specPrevCards = new Map();
      try {
        $('specBody').querySelectorAll('.spec-unit-card[data-spec-unit]').forEach((el) => {
          const k = el.dataset?.specUnit;
          const rct = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (k && rct && rct.width > 10 && rct.height > 10) {
            const im = el.querySelector ? el.querySelector('img') : null;
            _specPrevCards.set(k, { rect: rct, imgSrc: im?.src || '' });
          }
        });
      } catch {}

      const _specLastEvt = logArr.length ? (typeof logArr[logArr.length - 1] === 'string' ? logArr[logArr.length - 1] : (logArr[logArr.length - 1]?.msg || '')) : '';
      const bgStyle = m.bgUrl ? ` style="background-image:url('${esc(m.bgUrl)}')"` : '';
      $('specBody').innerHTML =
        drawSideHeader(m.p2) +
        `<div class="spec-arena-field"${bgStyle}><div class="spec-arena-scrim">
          <div class="row-label">الصف الخلفي — ${esc(m.p2.name)}</div>
          ${renderSpecRow(p2Back, specLastHp)}
          <div class="row-label">الصف الأمامي — ${esc(m.p2.name)}</div>
          ${renderSpecRow(p2Front, specLastHp)}
          <div class="arena-divider md-center-hub">
            <span>جولة ${esc(String(m.round || 1))} · ساحة القتال المباشرة</span>
            ${_specLastEvt ? `<div class="arena-center-event evt-pop">${esc(_specLastEvt)}</div>` : ''}
          </div>
          <div class="row-label">الصف الأمامي — ${esc(m.p1.name)}</div>
          ${renderSpecRow(p1Front, specLastHp)}
          <div class="row-label">الصف الخلفي — ${esc(m.p1.name)}</div>
          ${renderSpecRow(p1Back, specLastHp)}
        </div></div>` +
        drawSideHeader(m.p1);

      // Spectate Master Duel FX: shatter, slash beam, screen shake & SFX
      if (specPrevMatchHp) {
        const d1 = (specPrevMatchHp.p1 || 0) - (m.p1.hp || 0);
        const d2 = (specPrevMatchHp.p2 || 0) - (m.p2.hp || 0);
        if (d1 > 0 || d2 > 0) {
          sfx('hit');
          const pane = $('specBody');
          if (pane) { pane.classList.remove('shake-hit'); void pane.offsetWidth; pane.classList.add('shake-hit'); }
          const beam = document.createElement('div');
          beam.setAttribute('data-battle-fx', '1');
          beam.className = 'md-slash-beam';
          beam.style.position = 'fixed';
          beam.style.zIndex = '9995';
          document.body.appendChild(beam);
          setTimeout(() => { try { beam.remove(); } catch {} }, 520);
        }
        if (m.status !== 'finished' && _specPrevCards.size > 0) {
          const curKeys = new Set(Object.keys(unitLookup));
          let sc = 0;
          for (const [k, snap] of _specPrevCards.entries()) {
            if (!curKeys.has(k) && sc < 2) {
              sc += 1;
              spawnCardShatterAtRect(snap.rect, snap.imgSrc);
            }
          }
        }
        if (specPrevRound !== null && m.round !== specPrevRound) {
          sfx('turn');
        }
        if (m.status === 'finished' && specPrevStatus !== 'finished') {
          sfx('win');
        }
      }
      specPrevMatchHp = { p1: m.p1.hp || 0, p2: m.p2.hp || 0 };
      specPrevRound = m.round || 1;
      specPrevStatus = m.status || 'active';
    }

    $('specBody').querySelectorAll('[data-spec-unit]').forEach((el) => {
      const u = unitLookup[el.dataset.specUnit];
      if (!u) return;
      el.onclick = () => {
        const key = el.dataset.specUnit;
        const now = Date.now();
        if (state._lastSpecTapKey === key && (now - (state._lastSpecTapAt || 0)) < 420) {
          state._lastSpecTapKey = null;
          state._lastSpecTapAt = 0;
          const cid = u.cardId || u.id || '';
          if (cid && typeof openFullCardImage === 'function') {
            openFullCardImage(cid, u.name || '', u.artUrl || '');
          } else {
            inspectSpectatorUnit(u);
          }
          return;
        }
        state._lastSpecTapKey = key;
        state._lastSpecTapAt = now;
        inspectSpectatorUnit(u);
      };
    });

    if ($('specLog')) {
      $('specLog').innerHTML = logArr.slice().reverse().map((l) =>
        `<div>• ${esc(typeof l === 'string' ? l : (l.msg || ''))}</div>`
      ).join('') || `<div class="muted small">لا توجد أحداث مسجلة بعد.</div>`;
    }

    const nextHp = {};
    allUnits.forEach((u, idx) => { nextHp[u.uid || u.id || `${u.name}_${idx}`] = u.hp; });
    specLastHp = nextHp;
  };

  $('spectateModal').style.display = 'grid';
  await Promise.all([render(), loadSpecChat()]);
  stopSpecPoll();
  specPollTimer = setInterval(render, 1800);
  specChatPollTimer = setInterval(loadSpecChat, 2500);
}

let chatPollTimer = null;
let matchChatPollTimer = null;

function updateChatStatusBadge(el, status, isMatch = false) {
  if (!el || !status) return;
  el.classList.remove('ok', 'err');
  if (!status.configured) {
    el.classList.add('err');
    el.textContent = 'غير مربوط بديسكورد';
    el.title = status.error || 'اضبط CHAT_CHANNEL_ID أو ARENA_CHANNEL_ID في .env';
  } else if (status.error && !status.ok) {
    el.classList.add('err');
    el.textContent = 'خطأ اتصال بديسكورد';
    el.title = status.error;
  } else {
    el.classList.add('ok');
    el.textContent = isMatch
      ? 'مرتبط بدردشة المباراة'
      : `متصل بـ ${status.channelName ? '#' + status.channelName : 'ديسكورد'}`;
    el.title = status.error || '';
  }
}

function renderChatList(box, msgs, emptyText) {
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.innerHTML = (msgs || []).map((m) => `
    <div class="chat-msg from-${m.source === 'discord' ? 'discord' : 'web'}">
      ${m.avatar ? `<img src="${esc(m.avatar)}" alt="" />` : `<div style="width:28px;height:28px;border-radius:50%;background:var(--card);display:grid;place-items:center;font-weight:900;font-size:11px;flex:0 0 28px">${esc(String(m.authorName || '?')[0])}</div>`}
      <div style="flex:1;min-width:0">
        <div class="chat-msg-head">
          <strong>${esc(m.authorName)}</strong>
          <span class="chat-src ${m.source === 'web' ? 'web' : ''}">${m.source === 'discord' ? 'ديسكورد' : 'الموقع'}</span>
        </div>
        <div class="small" style="word-break:break-word">${esc(m.text)}</div>
      </div>
    </div>
  `).join('') || `<p class="muted small">${esc(emptyText)}</p>`;
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

function stopChatPoll() {
  if (chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
}
function startChatPoll() {
  stopChatPoll();
  chatPollTimer = setInterval(() => loadChat(false), 2500);
}
async function loadChat(forceRefresh = false) {
  const r = await api(`/api/chat${forceRefresh ? '?refresh=1' : ''}`);
  if (!r.ok) {
    const badge = $('chatStatusBadge');
    if (badge) { badge.className = 'chat-status-pill err'; badge.textContent = 'تعذر جلب الدردشة'; }
    return;
  }
  updateChatStatusBadge($('chatStatusBadge'), r.status, false);
  renderChatList($('chatMessages'), r.messages || [], 'لا توجد رسائل بعد. ابدأ المحادثة!');
}
async function sendChat() {
  if (!state.user) return toast('سجل الدخول بديسكورد للمشاركة في الدردشة.');
  const inp = $('chatInput');
  const text = (inp.value || '').trim();
  if (!text) return;
  inp.value = '';
  const r = await api('/api/chat/send', { method: 'POST', body: JSON.stringify({ text }) });
  if (!r.ok) return toast(r.error || 'فشل إرسال الرسالة');
  if (r.discordError) toast(`وصلت للموقع لكن تعذر إرسالها لديسكورد: ${r.discordError}`, 5000);
  sfx('play');
  loadChat(false);
}

function stopMatchChatPoll() {
  if (matchChatPollTimer) { clearInterval(matchChatPollTimer); matchChatPollTimer = null; }
}
function startMatchChatPoll() {
  stopMatchChatPoll();
  matchChatPollTimer = setInterval(loadMatchChat, 2500);
}
async function loadMatchChat() {
  const mid = state.currentMatchId || '';
  const q = mid ? `?matchId=${encodeURIComponent(mid)}` : '';
  const r = await api(`/api/chat${q}`);
  if (!r.ok) return;
  updateChatStatusBadge($('matchChatStatus'), r.status, Boolean(mid));
  renderChatList($('matchChatMessages'), r.messages || [], 'لا توجد رسائل في هذه المباراة بعد.');
}
async function sendMatchChat() {
  if (!state.user) return toast('سجل الدخول بديسكورد للمشاركة في الدردشة.');
  const inp = $('matchChatInput');
  const text = (inp.value || '').trim();
  if (!text) return;
  inp.value = '';
  const mid = state.currentMatchId || null;
  const r = await api('/api/chat/send', { method: 'POST', body: JSON.stringify({ text, matchId: mid }) });
  if (!r.ok) return toast(r.error || 'فشل إرسال الرسالة');
  if (r.discordError) toast(`تعذر إرسالها لثريد ديسكورد: ${r.discordError}`, 4500);
  sfx('play');
  loadMatchChat();
}

// --- CARD GUESSING GAME ---
let guessTimerInterval = null;
async function startGuessGame() {
  if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
  const r = await api('/api/guess/start', { method: 'POST' });
  if (!r.ok) return toast(r.error || 'تعذر بدء جولة التخمين.');
  if (guessTimerInterval) { clearInterval(guessTimerInterval); guessTimerInterval = null; }
  const area = $('guessArea');
  const img = $('guessImg');
  const hint = $('guessHint');
  const timerEl = $('guessTimer');
  const optsEl = $('guessOptions');
  if (area) area.style.display = 'block';
  if (img) {
    img.src = r.artUrl || '';
    img.style.filter = 'blur(8px)';
  }
  if (hint) hint.textContent = r.hint || '-';
  let left = Math.max(1, Number(r.timeSec || 15));
  if (timerEl) timerEl.textContent = String(left);

  const finishRound = async (cardId) => {
    if (guessTimerInterval) { clearInterval(guessTimerInterval); guessTimerInterval = null; }
    if (img) img.style.filter = 'none';
    if (optsEl) optsEl.querySelectorAll('button').forEach((b) => (b.disabled = true));
    const ans = await api('/api/guess/answer', { method: 'POST', body: JSON.stringify({ cardId }) });
    if (!ans.ok) return toast(ans.error || 'انتهت الجولة.');
    if (ans.correct) {
      sfx('win');
      toast(`إجابة صحيحة! ربحت +${ans.gained} كوكيز (${ans.answerName}).`, 4500);
      refreshMe();
    } else {
      sfx('miss');
      toast(ans.inTime === false ? `انتهى الوقت! الإجابة: ${ans.answerName}` : `خطأ! الإجابة الصحيحة: ${ans.answerName}`, 4500);
    }
  };

  if (optsEl) {
    optsEl.innerHTML = (r.options || []).map((o) =>
      `<button type="button" class="btn btn-outline btn-sm" data-gid="${esc(o.id)}">${esc(o.name)}</button>`
    ).join('');
    optsEl.querySelectorAll('button[data-gid]').forEach((btn) => {
      btn.onclick = () => finishRound(btn.dataset.gid);
    });
  }

  guessTimerInterval = setInterval(() => {
    left -= 1;
    if (timerEl) timerEl.textContent = String(Math.max(0, left));
    if (img && left <= 5) img.style.filter = 'blur(3px)';
    if (left <= 0) finishRound('');
  }, 1000);
}

// --- LEADERBOARD ---
async function loadLeaderboard(by = 'wins') {
  state.lbBy = by;
  document.querySelectorAll('.seg[data-lb]').forEach((s) => s.classList.toggle('active', s.dataset.lb === by));
  const r = await api(`/api/leaderboard?by=${encodeURIComponent(by)}`);
  if (!r.ok) return;
  $('lbBody').innerHTML = (r.rows || []).map((row, idx) => `
    <tr>
      <td>${idx + 1}</td>
      <td>${row.avatar ? `<img src="${esc(row.avatar)}" style="width:22px;height:22px;border-radius:50%;vertical-align:middle;margin-left:6px" />` : ''}${esc(row.username || String(row.user_id).slice(0, 10))}</td>
      <td>${row.wins || 0} / ${row.losses || 0}</td>
      <td>${row.tower_best || 1}</td>
      <td>${(row.cookies || 0).toLocaleString()}</td>
      <td>${row.card_count ?? '-'}</td>
    </tr>
  `).join('');
}


// --- v26: Trades UI, Notification Badges & Live SSE ---
let unreadChatCount = 0;
let sseConn = null;

function setNavBadge(id, count) {
  const el = $(id);
  if (!el) return;
  const n = Math.max(0, Number(count) || 0);
  if (n > 0) {
    el.textContent = n > 9 ? '9+' : String(n);
    el.style.display = 'inline-flex';
  } else {
    el.style.display = 'none';
  }
}

async function loadBadges() {
  if (!state.user) return;
  const r = await api('/api/badges');
  if (!r.ok) return;
  setNavBadge('badge-market', r.pendingTrades || 0);
  setNavBadge('badge-progress', (r.claimableQuests || 0) + (r.claimableTitles || 0));
}

function formatTradeDesc(t) {
  const giveParts = [];
  if (t.giveCardName) giveParts.push(t.giveCardName);
  if (t.giveCookies > 0) giveParts.push(`${t.giveCookies} كوكيز`);
  const wantParts = [];
  if (t.wantCardName) wantParts.push(t.wantCardName);
  if (t.wantCookies > 0) wantParts.push(`${t.wantCookies} كوكيز`);
  return {
    give: giveParts.join(' + ') || 'لا شيء',
    want: wantParts.join(' + ') || 'لا شيء',
  };
}

async function loadTrades() {
  if (!state.user) return;
  const r = await api('/api/trades');
  if (!r.ok) return;
  const inBox = $('incomingTradesBox');
  const outBox = $('outgoingTradesBox');
  if (inBox) {
    const inc = r.incoming || [];
    setNavBadge('badge-market', inc.length);
    inBox.innerHTML = inc.length ? inc.map((t) => {
      const d = formatTradeDesc(t);
      return `
        <div class="trade-row">
          <div><strong>${esc(t.fromName || t.fromUserId)}</strong> يعرض لك: <strong>${esc(d.give)}</strong></div>
          <div class="small muted">مقابل: ${esc(d.want)}</div>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-gold btn-sm" data-tr-act="accept" data-tr-id="${esc(t.id)}">قبول</button>
            <button type="button" class="btn btn-danger btn-sm" data-tr-act="decline" data-tr-id="${esc(t.id)}">رفض</button>
          </div>
        </div>
      `;
    }).join('') : `<span class="muted small">لا توجد عروض واردة حالياً.</span>`;
    inBox.querySelectorAll('button[data-tr-act]').forEach((btn) => {
      btn.onclick = async () => {
        const res = await api('/api/trades/respond', {
          method: 'POST',
          body: JSON.stringify({ tradeId: btn.dataset.trId, action: btn.dataset.trAct }),
        });
        if (!res.ok) return toast(res.error || 'تعذر تنفيذ المقايضة.');
        toast(btn.dataset.trAct === 'accept' ? 'تم قبول المقايضة بنجاح!' : 'تم رفض عرض المقايضة.');
        refreshMe();
        loadTrades();
      };
    });
  }
  if (outBox) {
    const out = r.outgoing || [];
    outBox.innerHTML = out.length ? out.map((t) => {
      const d = formatTradeDesc(t);
      return `
        <div class="trade-row">
          <div>إلى <strong>${esc(t.toName || t.toUserId)}</strong>: ${esc(d.give)}</div>
          <div class="small muted">مقابل: ${esc(d.want)}</div>
          <button type="button" class="btn btn-outline btn-sm" data-tr-cancel="${esc(t.id)}" style="align-self:flex-start">إلغاء العرض</button>
        </div>
      `;
    }).join('') : `<span class="muted small">لا توجد عروض صادرة حالياً.</span>`;
    outBox.querySelectorAll('button[data-tr-cancel]').forEach((btn) => {
      btn.onclick = async () => {
        const res = await api('/api/trades/respond', {
          method: 'POST',
          body: JSON.stringify({ tradeId: btn.dataset.trCancel, action: 'decline' }),
        });
        if (!res.ok) return toast(res.error || 'تعذر الإلغاء.');
        toast('تم إلغاء عرض المقايضة.');
        loadTrades();
      };
    });
  }
}

function connectEventStream() {
  if (typeof EventSource === 'undefined' || sseConn) return;
  try {
    sseConn = new EventSource('/api/events');
    sseConn.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'chat') {
        const chatActive = $('tab-chat')?.classList.contains('active');
        if (chatActive && !msg.matchId) loadChat(false);
        else if (!msg.matchId) {
          unreadChatCount += 1;
          setNavBadge('badge-community', unreadChatCount);
        }
        if (msg.matchId && msg.matchId === state.currentMatchId) loadMatchChat();
        if (msg.matchId && msg.matchId === specMatchId) loadSpecChat();
      } else if (msg.type === 'battle') {
        if (msg.matchId && msg.matchId === state.currentMatchId) {
          api('/api/battle/state').then((b) => {
            if (b.ok && b.active) {
              renderBattle(b);
              if (b.state?.currentPlayerId === state.user?.id) {
                sendBrowserNotification('CCG v2 — دورك الآن', 'حان دورك في المباراة الجارية!');
              }
            }
          });
        }
        if ($('tab-battle')?.classList.contains('active')) loadLiveMatches();
      } else if (msg.type === 'trade') {
        loadTrades();
        loadBadges();
        if (state.user && String(msg.toUserId) === String(state.user.id)) {
          toast('وصلك عرض مقايضة جديد في تبويب السوق!'); pushNotif('مقايضة جديدة', 'وصلك عرض مقايضة جديد في السوق.'); sfx('notify');
          sendBrowserNotification('CCG v2 — مقايضة جديدة', 'وصلك عرض مقايضة جديد داخل السوق.');
        }
      }
    };
    sseConn.onerror = () => {
      try { sseConn.close(); } catch {}
      sseConn = null;
      setTimeout(connectEventStream, 6000);
    };
  } catch {}
}

function captureBoardCardSnapshots() {
  const map = new Map();
  if (typeof document === 'undefined' || !document.querySelectorAll) return map;
  document.querySelectorAll('.unit-card[data-uid]').forEach((el) => {
    const uid = el.dataset?.uid;
    if (!uid || !el.getBoundingClientRect) return;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;
    const img = el.querySelector ? el.querySelector('img') : null;
    map.set(uid, { rect, imgSrc: img?.src || '' });
  });
  return map;
}

function clearAllBattleFxNodes() {
  try {
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      document.querySelectorAll('[data-battle-fx]').forEach((el) => { try { el.remove(); } catch {} });
    }
  } catch {}
}

function spawnCardShatterAtRect(rect, imgSrc) {
  if (!rect || rect.width < 10 || rect.height < 10) return;
  if (typeof document === 'undefined' || !document.body) return;
  const x = Math.round(rect.left);
  const y = Math.round(rect.top);
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  const bg = imgSrc
    ? `background-image:url('${imgSrc.replace(/'/g, "\\'")}')`
    : 'background:linear-gradient(135deg,#1e293b,#7f1d1d)';

  const pieces = [
    { clip: 'polygon(0 0, 56% 0, 44% 52%, 0 46%)', dx: -44, dy: -40, rot: -22 },
    { clip: 'polygon(56% 0, 100% 0, 100% 50%, 44% 52%)', dx: 46, dy: -36, rot: 24 },
    { clip: 'polygon(0 46%, 44% 52%, 54% 100%, 0 100%)', dx: -48, dy: 44, rot: -18 },
    { clip: 'polygon(44% 52%, 100% 50%, 100% 100%, 54% 100%)', dx: 48, dy: 48, rot: 26 },
  ];

  const ghost = document.createElement('div');
  ghost.setAttribute('data-battle-fx', '1');
  ghost.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${w}px;height:${h}px;z-index:9990;pointer-events:none;overflow:visible;`;

  pieces.forEach((p) => {
    const d = document.createElement('div');
    d.style.cssText = `position:absolute;inset:0;${bg};background-size:cover;background-position:center;border-radius:6px;clip-path:${p.clip};box-shadow:0 0 14px rgba(249,115,22,0.85);`;
    ghost.appendChild(d);
    if (d.animate) {
      d.animate([
        { transform: 'translate(0px,0px) rotate(0deg) scale(1)', opacity: 1, filter: 'brightness(1.8)' },
        { transform: `translate(${p.dx}px,${p.dy}px) rotate(${p.rot}deg) scale(0.45)`, opacity: 0, filter: 'brightness(0.7)' },
      ], { duration: 680, easing: 'cubic-bezier(0.16, 0.84, 0.28, 1)', fill: 'forwards' });
    }
  });

  document.body.appendChild(ghost);
  sfx('shatter');
  setTimeout(() => { try { ghost.remove(); } catch {} }, 720);
}

function animateCardLunge(attackerUid, targetUid, isHit) {
  state._attackAnimBusy = true;
  return new Promise((_rawResolve) => {
    const resolve = () => { state._attackAnimBusy = false; _rawResolve(); };
    try {
      if (typeof document === 'undefined' || !document.querySelector || !document.body) return resolve();
      const atkEl = document.querySelector(`.unit-card[data-uid="${attackerUid}"]`);
      const tgtEl = targetUid === 'PLAYER'
        ? document.querySelector('.player-strip.opp')
        : document.querySelector(`.unit-card[data-uid="${targetUid}"]`);
      if (!atkEl || !tgtEl || !atkEl.getBoundingClientRect || !tgtEl.getBoundingClientRect) return resolve();
      const a = atkEl.getBoundingClientRect();
      const t = tgtEl.getBoundingClientRect();
      const dx = Math.round((t.left + t.width / 2) - (a.left + a.width / 2));
      const dy = Math.round((t.top + t.height / 2) - (a.top + a.height / 2));

      const duration = isHit ? 540 : 420;
      const angle = Math.round(Math.atan2(dy, dx) * (180 / Math.PI) * 0.08);
      // Fixed flying clone on document.body so no parent overflow/z-index can ever clip or hide it
      clearAllBattleFxNodes();
      const flyer = document.createElement('div');
      flyer.setAttribute('data-battle-fx', '1');
      const img = atkEl.querySelector ? atkEl.querySelector('img') : null;
      const bgStyle = img?.src
        ? `background-image:url('${img.src.replace(/'/g, "\\'")}')`
        : 'background:linear-gradient(135deg,#1e293b,#d4af37)';
      flyer.style.cssText = `position:fixed;left:${Math.round(a.left)}px;top:${Math.round(a.top)}px;width:${Math.round(a.width)}px;height:${Math.round(a.height)}px;z-index:9999;pointer-events:none;border-radius:10px;${bgStyle};background-size:cover;background-position:center;border:2px solid ${isHit ? '#fde047' : '#f87171'};box-shadow:0 0 36px ${isHit ? 'rgba(251,191,36,0.95)' : 'rgba(239,68,68,0.85)'};transform-origin:center center;`;
      document.body.appendChild(flyer);
      if (isHit && img?.src) {
        const trail = document.createElement('div');
        trail.setAttribute('data-battle-fx', '1');
        trail.className = 'md-fly-trail';
        trail.style.cssText = `left:${Math.round(a.left)}px;top:${Math.round(a.top)}px;width:${Math.round(a.width)}px;height:${Math.round(a.height)}px;background-image:url('${img.src.replace(/'/g, "\\'")}');`;
        document.body.appendChild(trail);
        if (trail.animate) {
          trail.animate([
            { transform: 'translate(0px, 0px) scale(0.96)', opacity: 0.42 },
            { transform: `translate(${Math.round(dx * 0.86)}px, ${Math.round(dy * 0.86)}px) scale(1.08)`, opacity: 0.0 }
          ], { duration: Math.round(duration * 0.52), easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' });
        }
        setTimeout(() => { try { trail.remove(); } catch {} }, duration);
      }
      const prevOpacity = atkEl.style.opacity || '';
      atkEl.style.opacity = '0.18';

      if (flyer.animate) {
        flyer.animate([
          { transform: 'translate(0px, 0px) scale(1) rotate(0deg)' },
          { transform: `translate(${dx}px, ${dy}px) scale(1.18) rotate(${angle}deg)`, offset: 0.48 },
          { transform: `translate(${dx}px, ${dy}px) scale(1.08) rotate(${angle}deg)`, offset: 0.62 },
          { transform: 'translate(0px, 0px) scale(1) rotate(0deg)' },
        ], { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' });
      } else {
        flyer.style.transition = `transform ${Math.round(duration * 0.48)}ms cubic-bezier(0.22,1,0.36,1)`;
        flyer.style.transform = `translate(${dx}px, ${dy}px) scale(1.18)`;
        setTimeout(() => { flyer.style.transform = 'translate(0px, 0px) scale(1)'; }, Math.round(duration * 0.56));
      }

      if (isHit) {
        setTimeout(() => {
          tgtEl.classList.remove('md-target-hit');
          void tgtEl.offsetWidth;
          tgtEl.classList.add('md-target-hit');
          const ring = document.createElement('div');
          ring.setAttribute('data-battle-fx', '1');
          ring.className = 'md-clash-ring';
          ring.style.position = 'fixed';
          ring.style.left = Math.round(t.left + t.width / 2 - 18) + 'px';
          ring.style.top = Math.round(t.top + t.height / 2 - 18) + 'px';
          ring.style.zIndex = '10000';
          document.body.appendChild(ring);
          setTimeout(() => { try { ring.remove(); } catch {} }, 580);
          const cx = Math.round(t.left + t.width / 2);
          const cy = Math.round(t.top + t.height / 2);
          for (let i = 0; i < 10; i++) {
            const sp = document.createElement('div');
            sp.setAttribute('data-battle-fx', '1');
            sp.className = 'md-impact-spark';
            sp.style.left = cx + 'px';
            sp.style.top = cy + 'px';
            sp.style.setProperty('--ang', (i * 36) + 'deg');
            document.body.appendChild(sp);
            setTimeout(() => { try { sp.remove(); } catch {} }, 450);
          }
        }, Math.round(duration * 0.46));
      }

      setTimeout(() => {
        try { flyer.remove(); } catch {}
        try { atkEl.style.opacity = prevOpacity; } catch {}
        try { tgtEl.classList.remove('md-target-hit'); } catch {}
        resolve();
      }, duration + 30);
    } catch {
      clearAllBattleFxNodes();
      resolve();
    }
  });
}

function showMdTurnBanner(isMine) {
  const el = $('mdTurnBanner');
  if (!el) return;
  el.className = 'md-turn-banner ' + (isMine ? 'mine' : 'opp');
  el.textContent = isMine ? 'دورك الآن!' : 'دور الخصم';
  el.style.display = 'block';
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  clearTimeout(window._mdTurnTmr);
  window._mdTurnTmr = setTimeout(() => { el.style.display = 'none'; }, 1400);
}

function showMdResultBanner(won) {
  const el = $('mdResultBanner');
  if (!el) return;
  el.className = 'md-result-banner ' + (won ? 'win' : 'lose');
  el.innerHTML = `<div class="md-res-text">${won ? 'انتصار!' : 'هزيمة!'}</div>`;
  el.style.display = 'grid';
  clearTimeout(window._mdResTmr);
  window._mdResTmr = setTimeout(() => { el.style.display = 'none'; }, 2650);
}

function spawnMdAttackFx(label) {
  const layer = $('battleFxLayer');
  const field = $('arenaField');
  if (field) {
    field.classList.remove('shake-hit');
    void field.offsetWidth;
    field.classList.add('shake-hit');
  }
  if (!layer) return;
  layer.innerHTML = `<div class="md-slash-beam"></div><div class="md-clash-ring"></div><div class="fx-slash hit">${esc(label)}</div>`;
  clearTimeout(window._mdFxTmr);
  window._mdFxTmr = setTimeout(() => { layer.innerHTML = ''; }, 900);
}

function spawnMdShatterFx() {
  const layer = $('battleFxLayer');
  const field = $('arenaField');
  if (field) {
    field.classList.remove('shake-hit');
    void field.offsetWidth;
    field.classList.add('shake-hit');
  }
  if (!layer) return;
  const shards = [];
  for (let i = 0; i < 14; i++) {
    const ang = (Math.PI * 2 * i) / 14 + (Math.random() * 0.25);
    const dist = 75 + Math.round(Math.random() * 145);
    const dx = Math.round(Math.cos(ang) * dist) + 'px';
    const dy = Math.round(Math.sin(ang) * dist) + 'px';
    const rot = (Math.round(Math.random() * 540) - 270) + 'deg';
    shards.push(`<div class="md-shard" style="--dx:${dx};--dy:${dy};--rot:${rot}"></div>`);
  }
  const burst = document.createElement ? document.createElement('div') : null;
  if (burst) {
    burst.className = 'md-shatter-burst';
    burst.innerHTML = shards.join('');
    layer.appendChild(burst);
    setTimeout(() => { try { burst.remove(); } catch {} }, 800);
  }
}

const _notifItems = [];
let _notifUnread = 0;

function pushNotif(title, text) {
  try {
    const t = new Date().toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' });
    _notifItems.unshift({ title, text, time: t });
    if (_notifItems.length > 25) _notifItems.length = 25;
    _notifUnread += 1;
    const badge = $('notifBadge');
    if (badge) { badge.style.display = 'inline-flex'; badge.textContent = String(_notifUnread); }
    renderNotifList();
  } catch {}
}

function renderNotifList() {
  const list = $('notifList');
  if (!list) return;
  if (!_notifItems.length) {
    list.innerHTML = '<div class="muted">لا توجد إشعارات جديدة.</div>';
    return;
  }
  list.innerHTML = _notifItems.map((n) => `
    <div class="notif-item">
      <div class="nt-title">${esc(n.title)}</div>
      <div class="small muted">${esc(n.text)}</div>
      <div class="nt-time">${esc(n.time)}</div>
    </div>
  `).join('');
}

function initThemeAndNotif() {
  const saved = (typeof localStorage !== 'undefined' && localStorage.getItem('ccg_theme')) || 'dark';
  if (document.documentElement?.setAttribute) document.documentElement.setAttribute('data-theme', saved);
  const tBtn = $('btnThemeToggle');
  if (tBtn) {
    tBtn.textContent = saved === 'light' ? 'داكن' : 'فاتح';
    tBtn.onclick = () => {
      const cur = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('ccg_theme', next); } catch {}
      tBtn.textContent = next === 'light' ? 'داكن' : 'فاتح';
      sfx('click');
    };
  }
  const nBtn = $('btnNotifCenter');
  const nPanel = $('notifPanel');
  if (nBtn && nPanel) {
    nBtn.onclick = () => {
      const open = nPanel.style.display === 'block';
      nPanel.style.display = open ? 'none' : 'block';
      if (!open) {
        _notifUnread = 0;
        const badge = $('notifBadge');
        if (badge) badge.style.display = 'none';
        renderNotifList();
      }
    };
  }
  if ($('btnNotifClear')) {
    $('btnNotifClear').onclick = () => {
      _notifItems.length = 0;
      _notifUnread = 0;
      renderNotifList();
      if ($('notifBadge')) $('notifBadge').style.display = 'none';
    };
  }
  if (document.addEventListener) {
    document.addEventListener('click', (e) => {
      if (!nPanel || nPanel.style.display !== 'block') return;
      const wrap = nPanel.parentElement;
      if (wrap && wrap.contains && !wrap.contains(e.target)) {
        nPanel.style.display = 'none';
      }
    });
  }
}


// --- PWA INSTALL & SERVICE WORKER ---
let _deferredInstallPrompt = null;
function initPwaSupport() {
  try {
    if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.register) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  } catch {}
  const btn = $('btnInstallApp');
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      _deferredInstallPrompt = e;
      if (btn) btn.style.display = 'inline-flex';
    });
    window.addEventListener('appinstalled', () => {
      _deferredInstallPrompt = null;
      if (btn) btn.style.display = 'none';
      toast('تم تثبيت تطبيق CCG v2 على جهازك بنجاح!');
    });
  }
  if (btn) {
    btn.onclick = async () => {
      if (!_deferredInstallPrompt) return;
      _deferredInstallPrompt.prompt();
      try { await _deferredInstallPrompt.userChoice; } catch {}
      _deferredInstallPrompt = null;
      btn.style.display = 'none';
    };
  }
}

function sendBrowserNotification(title, body) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (typeof document !== 'undefined' && !document.hidden) return;
    new Notification(title, { body });
  } catch {}
}

async function loadMatchHistory() {
  const box = $('matchHistoryBox');
  if (!box) return;
  if (!state.user) {
    box.innerHTML = '<div class="muted">سجل الدخول لعرض سجل آخر 20 مباراة.</div>';
    return;
  }
  const r = await api('/api/matches/history');
  if (!r.ok) {
    box.innerHTML = '<div class="muted">تعذر جلب سجل المباريات.</div>';
    return;
  }
  const items = r.items || [];
  if (!items.length) {
    box.innerHTML = '<div class="muted">لا توجد مباريات مسجلة بعد.</div>';
    return;
  }
  box.innerHTML = items.map((m) => `
    <div class="row-between" style="padding:7px 0;border-bottom:1px solid rgba(255,255,255,0.07)">
      <div>
        <strong style="color:${m.won ? '#86efac' : '#fca5a5'}">${m.won ? 'فوز' : 'هزيمة'}</strong>
        — ضد ${esc(m.opponentName || 'خصم')} (${esc(m.mode || 'PvP')})
      </div>
      <span class="muted">جولة ${esc(String(m.rounds || 1))}</span>
    </div>
  `).join('');
}

async function loadAdminTab() {
  if (!state.user?.isAdmin) return toast('هذا القسم مخصص للإدارة فقط.');
  const r = await api('/api/admin/overview');
  if (!r.ok) return toast(r.error || 'غير مصرح لك بالوصول.');
  const s = r.stats || {};
  const grid = $('adminStatsGrid');
  if (grid) {
    grid.innerHTML = [
      ['البطاقات', s.cards ?? 0, 'accent-gold'],
      ['البكجات', s.packs ?? 0, 'accent-purple'],
      ['مباريات نشطة (موقع/ديسكورد)', `${s.webMatches ?? 0} / ${s.discordMatches ?? 0}`, 'accent-red'],
      ['متصلون حالياً (SSE)', s.sseClients ?? 0, 'accent-cyan'],
    ].map(([label, val, cls]) => `
      <div class="quick-card ${cls}">
        <div class="qc-label">${esc(label)}</div>
        <div class="qc-value">${esc(String(val))}</div>
      </div>
    `).join('');
  }
  loadAdminMatches();
}

async function loadAdminMatches() {
  const box = $('adminMatchesBox');
  if (!box) return;
  const r = await api('/api/admin/matches');
  if (!r.ok) {
    box.innerHTML = `<div class="muted">${esc(r.error || 'تعذر جلب المباريات النشطة.')}</div>`;
    return;
  }
  const matches = r.matches || [];
  const lobbies = r.lobbies || [];
  if (!matches.length && !lobbies.length) {
    box.innerHTML = '<div class="muted">لا توجد مباريات أو غرف نشطة حالياً.</div>';
    return;
  }
  const mHtml = matches.map((m) => `
    <div class="row-between" style="padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.08)">
      <div>
        <strong>${esc(m.mode || 'Match')}</strong> (${esc(m.source === 'web' ? 'موقع' : 'ديسكورد')}) — جولة ${esc(String(m.round || 1))}
        <div class="small muted">${esc(m.matchId)}</div>
      </div>
      <button class="btn btn-danger btn-sm" type="button" data-end-match="${esc(m.matchId)}">إنهاء</button>
    </div>
  `).join('');
  const lHtml = lobbies.map((l) => `
    <div class="row-between" style="padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.08)">
      <div>
        <strong>غرفة ${esc(l.code)}</strong> — المضيف: ${esc(l.hostName || l.hostId)}
      </div>
      <button class="btn btn-danger btn-sm" type="button" data-end-lobby="${esc(l.code)}">حذف</button>
    </div>
  `).join('');
  box.innerHTML = mHtml + lHtml;
  box.querySelectorAll('[data-end-match]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/admin/end-match', { method: 'POST', body: JSON.stringify({ matchId: btn.dataset.endMatch }) });
      if (!res.ok) return toast(res.error || 'فشل الإنهاء.');
      toast('تم إنهاء المباراة.');
      loadAdminMatches();
    };
  });
  box.querySelectorAll('[data-end-lobby]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api('/api/admin/end-match', { method: 'POST', body: JSON.stringify({ code: btn.dataset.endLobby }) });
      if (!res.ok) return toast(res.error || 'فشل الحذف.');
      toast('تم حذف الغرفة.');
      loadAdminMatches();
    };
  });
}

// --- INIT ---
async function boot() {
  const authErr = new URLSearchParams(location.search).get('auth_error');
  if (authErr) {
    const msgs = {
      oauth_not_configured: 'إعدادات OAuth غير مكتملة في .env (CLIENT_ID / CLIENT_SECRET).',
      missing_code: 'لم يصل كود تسجيل الدخول من ديسكورد.',
      token_exchange_failed: 'فشل التحقق من تسجيل الدخول — تأكد من DISCORD_CLIENT_SECRET ورابط Redirect URI في لوحة ديسكورد.',
      user_fetch_failed: 'تعذر جلب بيانات حسابك من ديسكورد.',
    };
    toast(msgs[authErr] || `خطأ في تسجيل الدخول: ${authErr}`, 7000);
    try { history.replaceState({}, '', '/'); } catch {}
  }

  // Always check session first so no unrelated UI binding can ever hide login
  try { await refreshMe(); } catch (e) { console.error('[REFRESH_ME]', e); setLoggedOutUI(); }

  try {
    document.querySelectorAll('.nav-btn').forEach((b) => (b.onclick = () => switchTab(b.dataset.group || b.dataset.tab)));
    document.querySelectorAll('[data-go]').forEach((el) => (el.onclick = () => switchTab(el.dataset.go)));
    $('brandHome').onclick = () => switchTab('home');
    $('btnGuestBrowse').onclick = () => switchTab('market');
    $('cardModalClose').onclick = () => ($('cardModal').style.display = 'none');
    $('packModalClose').onclick = () => ($('packModal').style.display = 'none');

    $('colSearch').oninput = renderCollection;
    $('colRank').onchange = renderCollection;
    $('colType').onchange = renderCollection;
    $('colSort').onchange = renderCollection;
    $('btnDismantleDupes').onclick = async () => {
      if (!confirm('سيتم تفكيك جميع النسخ المكررة الحرة والاحتفاظ بنسخة واحدة من كل بطاقة (لن تُمس البطاقات المقفلة أو المعروضة أو المحدودة). هل تريد المتابعة؟')) return;
      const r = await api('/api/cards/dismantle-dupes', { method: 'POST', body: JSON.stringify({ keepCopies: 1 }) });
      if (!r.ok) return toast(r.error);
      sfx('rare');
      toast(`تم تفكيك ${r.count} نسخة مكررة مقابل +${r.gained} شظية!`);
      refreshMe();
      loadCollection();
    };
    const updateSoundBtn = () => { $('btnSound').textContent = soundEnabled ? 'الصوت: تشغيل' : 'الصوت: كتم'; };
    updateSoundBtn();
    $('btnSound').onclick = () => {
      soundEnabled = !soundEnabled;
        syncMdBgmState();
      localStorage.setItem('ccg_sfx', soundEnabled ? '1' : '0');
      updateSoundBtn();
      if (soundEnabled) sfx('turn');
    };
    $('craftSearch').oninput = renderCraft;
    $('craftRank').onchange = renderCraft;
    $('marketMineOnly').onchange = loadMarket;

    document.querySelectorAll('.seg[data-lb]').forEach((s) => (s.onclick = () => loadLeaderboard(s.dataset.lb)));
    document.querySelectorAll('.seg[data-bgf]').forEach((s) => {
      s.onclick = () => {
        bgFilter = s.dataset.bgf;
        document.querySelectorAll('.seg[data-bgf]').forEach((x) => x.classList.toggle('active', x.dataset.bgf === bgFilter));
        renderBackgrounds();
      };
    });
    document.querySelectorAll('.seg[data-msub]').forEach((s) => {
      s.onclick = () => {
        const sub = s.dataset.msub;
        renderSubNav('market', 'market:' + sub);
        openMarketSub(sub);
      };
    });
    $('btnStartGuess').onclick = startGuessGame;
    $('btnClaimAchievements').onclick = async () => {
      if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
      const r = await api('/api/achievements/claim', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      sfx('rare');
      toast((r.claimed || []).length ? `استلمت مكافآت ${r.claimed.length} إنجازات!` : 'لا توجد إنجازات جديدة للاستلام.');
      refreshMe();
      loadAchievements();
    };
    $('catSearch').oninput = renderCatalog;
    $('catRank').onchange = renderCatalog;
    $('catType').onchange = renderCatalog;
    $('btnClaimWeeklyLb').onclick = async () => {
      if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
      const r = await api('/api/leaderboard/claim-weekly', { method: 'POST' });
      if (!r.ok) return toast(r.error || 'غير مؤهل أو تم الاستلام مسبقاً.');
      sfx('win');
      toast(r.summary || r.message || 'تم استلام مكافأة الأسبوع!');
      refreshMe();
    };

    $('btnDaily').onclick = async () => {
      const r = await api('/api/daily', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      toast(`استلمت +${r.reward} كوكيز!`);
      refreshMe();
    };

    $('btnLuckyBox').onclick = async () => {
      const r = await api('/api/box/open', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      toast(r.summary || r.message || 'تم فتح صندوق الحظ!');
      refreshMe();
    };

    $('btnStartBot').onclick = async () => {
      const r = await api('/api/battle/start/bot', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      renderBattle(r);
    };

    $('btnStartTower').onclick = async () => {
      const r = await api('/api/battle/start/tower', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      renderBattle(r);
    };

    if ($('btnCancelPvp')) $('btnCancelPvp').onclick = async () => {
      const r = await api('/api/battle/pvp/cancel', { method: 'POST' });
      if (!r.ok) return toast(r.error || 'تعذر إلغاء الغرفة.');
      if ($('pvpCreatedBox')) $('pvpCreatedBox').style.display = 'none';
      stopBattlePoll();
      toast('تم إلغاء غرفة المباراة.');
    };

        $('btnCreatePvp').onclick = async () => {
      const r = await api('/api/battle/pvp/create', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      $('pvpMyCode').textContent = r.code;
      $('pvpCreatedBox').style.display = 'flex';
      toast(`تم إنشاء الغرفة: ${r.code} — يمكن لأصدقائك بديسكورد الكتابة: !join ${r.code}`, 6000);
      startBattlePoll();
    };

    $('btnJoinPvp').onclick = async () => {
      const code = ($('pvpJoinCode').value || '').trim().toUpperCase();
      if (!code) return toast('أدخل كود الغرفة أولاً.');
      const r = await api('/api/battle/pvp/join', { method: 'POST', body: JSON.stringify({ code }) });
      if (!r.ok) return toast(r.error);
      renderBattle(r);
      startBattlePoll();
    };

    $('btnEndTurn').onclick = async () => {
      state.selectedAttackerUid = null;
      const r = await api('/api/battle/action', { method: 'POST', body: JSON.stringify({ action: 'endTurn' }) });
      if (!r.ok) return toast(r.error);
      renderBattle(r);
    };

    $('btnForfeit').onclick = async () => {
      if (!confirm('هل تريد إلغاء المباراة والانسحاب منها؟')) return;
      const r = await api('/api/battle/action', { method: 'POST', body: JSON.stringify({ action: 'forfeit' }) });
      if (!r.ok) return toast(r.error);
      renderBattle(r);
    };

    $('btnHitPlayer').onclick = async () => {
      if (!state.selectedAttackerUid) return;
      const b = state.currentBattle;
      const attacker = b?.me?.board?.find((x) => x.uid === state.selectedAttackerUid);
      if (!attacker?.canAttack) return toast('هذا الوحش غير جاهز للهجوم الآن.');
      await launchAttackMiniGame(state.selectedAttackerUid, 'PLAYER');
    };

    $('btnMoveUnit').onclick = async () => {
      if (!state.selectedAttackerUid) return;
      const r = await api('/api/battle/action', { method: 'POST', body: JSON.stringify({ action: 'move', monsterUid: state.selectedAttackerUid }) });
      if (!r.ok) return toast(r.error);
      renderBattle(r);
    };

    $('btnSacUnit').onclick = async () => {
      if (!state.selectedAttackerUid) return;
      if (!confirm('هل تريد التضحية بهذا الوحش؟')) return;
      const r = await api('/api/battle/action', { method: 'POST', body: JSON.stringify({ action: 'sacrifice', monsterUid: state.selectedAttackerUid }) });
      state.selectedAttackerUid = null;
      if (!r.ok) return toast(r.error);
      renderBattle(r);
    };

    $('btnCancelSel').onclick = () => {
      state.selectedAttackerUid = null;
      if (state.currentBattle) renderBattle(state.currentBattle);
    };

    $('btnBackToLobby').onclick = async () => {
      await api('/api/battle/action', { method: 'POST', body: JSON.stringify({ action: 'clear' }) });
      state.currentMatchId = null;
      if ($('matchChatMessages')) $('matchChatMessages').innerHTML = `<p class="muted small">لا توجد رسائل في هذه المباراة بعد.</p>`;
      stopBattlePoll();
      loadBattleTab();
    };

    $('btnHelp').onclick = () => ($('helpModal').style.display = 'grid');
    $('spectateModalClose').onclick = () => { stopSpecPoll(); $('spectateModal').style.display = 'none'; };
    if ($('oppGraveBox')) $('oppGraveBox').onclick = () => openGraveyardModal('opp');
    if ($('myGraveBox')) $('myGraveBox').onclick = () => openGraveyardModal('me');
    if ($('graveyardModalClose')) $('graveyardModalClose').onclick = () => ($('graveyardModal').style.display = 'none');
    if ($('graveyardModal')) $('graveyardModal').onclick = (e) => { if (e.target === $('graveyardModal')) $('graveyardModal').style.display = 'none'; };
    if ($('btnSpecFullscreen')) {
      $('btnSpecFullscreen').onclick = () => {
        const target = $('spectateModal') || document.documentElement;
        if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
          $('btnSpecFullscreen').textContent = 'ملء الشاشة';
        } else {
          target.requestFullscreen?.().catch(() => {});
          $('btnSpecFullscreen').textContent = 'إنهاء ملء الشاشة';
        }
      };
    }
    if ($('fullCardClose')) $('fullCardClose').onclick = () => ($('fullCardModal').style.display = 'none');
    if ($('fullCardModal')) $('fullCardModal').onclick = (e) => { if (e.target === $('fullCardModal')) $('fullCardModal').style.display = 'none'; };
    if ($('btnToggleArenaImg')) {
      $('btnToggleArenaImg').textContent = arenaDiscordMode ? 'الوضع التفاعلي' : 'عرض ديسكورد';
      $('btnToggleArenaImg').onclick = () => {
      arenaDiscordMode = !arenaDiscordMode;
      $('btnToggleArenaImg').textContent = arenaDiscordMode ? 'الوضع التفاعلي' : 'عرض ديسكورد';
      if ($('arenaField')) $('arenaField').style.display = arenaDiscordMode ? 'none' : '';
      refreshArenaDiscordBoard(state.currentMatchId || '', state.user?.id || '');
      };
    }
    if ($('arenaDiscordBoardImg')) $('arenaDiscordBoardImg').onclick = () => {
      const s = $('arenaDiscordBoardImg').src;
      if (s) openFullCardImage('', 'حلبة المعركة', s);
    };
    if ($('btnSpecDiscordImg')) {
      $('btnSpecDiscordImg').textContent = specDiscordMode ? 'الوضع التفاعلي' : 'عرض ديسكورد';
      $('btnSpecDiscordImg').onclick = () => {
      specDiscordMode = !specDiscordMode;
      $('btnSpecDiscordImg').textContent = specDiscordMode ? 'الوضع التفاعلي' : 'عرض ديسكورد';
      if (specMatchId) openSpectator(specMatchId);
      };
    }
    $('btnSpecPause').onclick = () => {
      specPaused = !specPaused;
      $('btnSpecPause').textContent = specPaused ? 'استئناف' : 'إيقاف مؤقت';
      const liveBadge = $('specLiveBadge');
      if (liveBadge && !liveBadge.classList.contains('ended')) {
        liveBadge.textContent = specPaused ? 'متوقف مؤقتاً' : 'مباشر';
        liveBadge.className = specPaused ? 'live-dot-pill paused' : 'live-dot-pill';
      }
    };
    $('btnSendSpecChat').onclick = sendSpecChat;
    $('specChatInput').onkeydown = (e) => { if (e.key === 'Enter') sendSpecChat(); };
    $('btnRefreshLive').onclick = loadLiveMatches;
    $('btnRefreshChat').onclick = () => loadChat(true);
    $('btnSendChat').onclick = sendChat;
    $('chatInput').onkeydown = (e) => { if (e.key === 'Enter') sendChat(); };
    $('btnSendMatchChat').onclick = sendMatchChat;
    $('matchChatInput').onkeydown = (e) => { if (e.key === 'Enter') sendMatchChat(); };
    $('btnToggleMatchChat').onclick = () => {
      const body = $('matchChatBody');
      if (!body) return;
      const hide = body.style.display !== 'none';
      body.style.display = hide ? 'none' : '';
      $('btnToggleMatchChat').textContent = hide ? 'إظهار' : 'إخفاء';
    };
    $('helpModalClose').onclick = () => ($('helpModal').style.display = 'none');
    $('deckModalClose').onclick = () => ($('deckModal').style.display = 'none');
    $('deckEditSearch').oninput = renderDeckPicker;
    $('deckEditRank').onchange = renderDeckPicker;
    if ($('deShowUnowned')) $('deShowUnowned').onchange = renderDeckPicker;
    if ($('btnDeckClearFilters')) $('btnDeckClearFilters').onclick = () => {
      $('deckEditSearch').value = '';
      $('deckEditRank').value = '';
      if ($('deShowUnowned')) $('deShowUnowned').checked = false;
      renderDeckPicker();
    };
    $('btnNewDeck').onclick = async () => {
      if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
      await loadDecks();
      openDeckEditor(null);
    };
    $('btnSaveDeck').onclick = async () => {
      const name = ($('deckEditName').value || '').trim() || 'تشكيلة مخصصة';
      let finalIds = [...editingDeck.selectedIds];
      const missing = [...(editingDeck.missingCardIds || [])];
      if (missing.length > 0) {
        const names = missing.map((cid) => (state.allCards || []).find((c) => c.id === cid)?.name || cid);
        const ok = confirm(`تحتوي تشكيلتك على ${missing.length} بطاقة غير مملوكة (${names.join('، ')}).\nهل تريد محاولة صنع البطاقات الناقصة الآن وحفظ التشكيلة؟`);
        if (!ok) return;
        const crafted = [];
        for (const cid of missing) {
          const cr = await api('/api/cards/craft', { method: 'POST', body: JSON.stringify({ cardId: cid }) });
          if (!cr.ok) {
            return toast(`تعذر صنع البطاقة (${cid}): ${cr.error || 'شظايا غير كافية.'}`);
          }
          crafted.push(cid);
          pushNotif('تم صنع بطاقة', `تم صنع ${cid} لإكمال التشكيلة.`);
        }
        sfx('craft');
        await loadDecks();
        const usedSet = new Set(finalIds);
        for (const cid of crafted) {
          const inst = (deckCache.ownedInstances || []).find((x) => x.cardId === cid && !usedSet.has(x.instanceId));
          if (inst) { finalIds.push(inst.instanceId); usedSet.add(inst.instanceId); }
        }
        editingDeck.missingCardIds = [];
      }
      const r = await api('/api/decks/save', {
        method: 'POST',
        body: JSON.stringify({
          deckId: editingDeck.deckId,
          name,
          instanceIds: finalIds,
          leaderInstanceId: editingDeck.leaderId,
        }),
      });
      if (!r.ok) return toast(r.error);
      sfx('win');
      pushNotif('تم حفظ التشكيلة', `تم حفظ التشكيلة "${name}" وتفعيلها.`);
      toast('تم حفظ التشكيلة وتفعيلها!');
      $('deckModal').style.display = 'none';
      loadDecks();
    };
    if ($('btnRefreshTrades')) $('btnRefreshTrades').onclick = loadTrades;
    $('btnProposeTrade').onclick = async () => {
      if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
      const toUserId = ($('trToId').value || '').trim();
      const giveCardId = ($('trGiveCard').value || '').trim();
      const wantCardId = ($('trWantCard').value || '').trim();
      const giveCookies = Number($('trGiveCookies').value) || 0;
      const wantCookies = Number($('trWantCookies').value) || 0;
      if (!toUserId) return toast('أدخل معرف اللاعب الآخر.');
      const r = await api('/api/trades/propose', {
        method: 'POST',
        body: JSON.stringify({ toUserId, giveCardId, giveCookies, wantCardId, wantCookies }),
      });
      if (!r.ok) return toast(r.error || 'تعذر إرسال المقايضة.');
      toast('تم إرسال عرض المقايضة بنجاح!');
    };
    $('btnAutoDeck').onclick = async () => {
      const r = await api('/api/decks/auto', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      toast('تم إنشاء تشكيلة تلقائية وتفعيلها!');
      loadDecks();
    };

    $('btnClaimQuests').onclick = async () => {
      const r = await api('/api/quests/claim', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      toast(r.summary || `تم استلام مكافآت المهام!`);
      refreshMe();
      loadQuestsTab();
    };

    $('btnClaimTitles').onclick = async () => {
      const r = await api('/api/titles/claim', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      toast(r.claimedCount ? `استلمت مكافآت ${r.claimedCount} ألقاب!` : 'لا توجد مكافآت ألقاب جديدة للاستلام.');
      refreshMe();
      loadTitlesTab();
    };

    $('btnWishAdd').onclick = async () => {
      const val = ($('wishInput').value || '').trim().toLowerCase();
      const card = state.allCards.find((c) => c.name.toLowerCase() === val || c.id.toLowerCase() === val)
        || state.allCards.find((c) => c.name.toLowerCase().includes(val));
      if (!card) return toast('لم يتم العثور على البطاقة.');
      const r = await api('/api/wishlist/add', { method: 'POST', body: JSON.stringify({ cardId: card.id }) });
      if (!r.ok) return toast(r.error || 'تعذر الإضافة.');
      $('wishInput').value = '';
      toast(`تمت إضافة ${card.name} لقائمة الأماني!`);
      loadWishlist();
    };

    const cardsRes = await api('/api/cards');
    if (cardsRes.ok) {
      state.allCards = cardsRes.cards || [];
      $('allCardsDatalist').innerHTML = state.allCards.map((c) => `<option value="${esc(c.name)}"></option>`).join('');
    }
    if ($('btnAdminReload')) $('btnAdminReload').onclick = async () => {
      const r = await api('/api/admin/reload', { method: 'POST' });
      if (!r.ok) return toast(r.error || 'تعذر إعادة التحميل.');
      toast(`تم إعادة تحميل ${r.cards} بطاقة و${r.packs} بكج.`);
      loadAdminTab();
    };
    if ($('btnAdminClearChat')) $('btnAdminClearChat').onclick = async () => {
      if (!confirm('سيتم مسح رسائل الدردشة المعروضة بالموقع. متابعة؟')) return;
      const r = await api('/api/admin/clear-chat', { method: 'POST' });
      if (!r.ok) return toast(r.error);
      toast('تم تنظيف الدردشة.');
      loadAdminTab();
    };
    if ($('btnAdminGive')) $('btnAdminGive').onclick = async () => {
      const r = await api('/api/admin/give', {
        method: 'POST',
        body: JSON.stringify({
          userId: ($('admTargetId').value || '').trim(),
          cookies: Number($('admCookies').value) || 0,
          shards: Number($('admShards').value) || 0,
          cardId: ($('admCardId').value || '').trim(),
        }),
      });
      if (!r.ok) return toast(r.error || 'فشل المنح.');
      toast(`تم المنح بنجاح${r.grantedCard ? ' (+بطاقة: ' + r.grantedCard + ')' : ''}!`);
      $('admCookies').value = '0';
      $('admShards').value = '0';
      $('admCardId').value = '';
    };
    if ($('btnAdminAnnounce')) $('btnAdminAnnounce').onclick = async () => {
      const text = ($('admAnnounceText').value || '').trim();
      if (!text) return toast('اكتب نص الإعلان أولاً.');
      const r = await api('/api/admin/announce', { method: 'POST', body: JSON.stringify({ text }) });
      if (!r.ok) return toast(r.error || 'فشل نشر الإعلان.');
      $('admAnnounceText').value = '';
      toast('تم نشر الإعلان في الموقع وديسكورد!');
    };
    if ($('btnAdminLookup')) $('btnAdminLookup').onclick = async () => {
      const uid = ($('admLookupId').value || '').trim();
      if (!uid) return toast('أدخل معرف اللاعب أولاً.');
      const r = await api('/api/admin/player?uid=' + encodeURIComponent(uid));
      const box = $('admPlayerResult');
      if (!r.ok) {
        if (box) box.textContent = r.error || 'تعذر العثور على اللاعب.';
        return toast(r.error || 'اللاعب غير موجود.');
      }
      const p = r.player;
      if (box) {
        box.innerHTML = `<strong>${esc(p.username || p.id)}</strong><br>الكوكيز: ${esc(String(p.cookies))} | الشظايا: ${esc(String(p.shards))}<br>الانتصارات/الهزائم: ${esc(String(p.wins))}/${esc(String(p.losses))} | أفضل طابق: ${esc(String(p.towerBest))} | البطاقات: ${esc(String(p.cardsCount))}`;
      }
      if ($('admTowerFloor')) $('admTowerFloor').value = String(p.towerBest || 1);
      if ($('admTargetId') && !$('admTargetId').value.trim()) $('admTargetId').value = p.id;
    };
    if ($('btnAdminTake')) $('btnAdminTake').onclick = async () => {
      const uid = ($('admLookupId').value || $('admTargetId').value || '').trim();
      if (!uid) return toast('أدخل معرف اللاعب أولاً.');
      const cookies = Number($('admTakeCookies').value) || 0;
      const shards = Number($('admTakeShards').value) || 0;
      if (cookies <= 0 && shards <= 0) return toast('أدخل كمية للسحب.');
      const r = await api('/api/admin/take', { method: 'POST', body: JSON.stringify({ userId: uid, cookies, shards }) });
      if (!r.ok) return toast(r.error || 'فشل السحب.');
      toast('تم سحب الموارد بنجاح.');
      $('admTakeCookies').value = '0';
      $('admTakeShards').value = '0';
      if ($('admLookupId').value.trim()) $('btnAdminLookup').click();
    };
    if ($('btnAdminSetTower')) $('btnAdminSetTower').onclick = async () => {
      const uid = ($('admLookupId').value || $('admTargetId').value || '').trim();
      const floor = Number($('admTowerFloor').value) || 1;
      if (!uid) return toast('أدخل معرف اللاعب أولاً.');
      const r = await api('/api/admin/set-tower', { method: 'POST', body: JSON.stringify({ userId: uid, floor }) });
      if (!r.ok) return toast(r.error || 'فشل تحديث الطابق.');
      toast(`تم تحديد الطابق ${r.floor} للاعب.`);
      if ($('admLookupId').value.trim()) $('btnAdminLookup').click();
    };
    if ($('btnAdminRefreshMatches')) $('btnAdminRefreshMatches').onclick = loadAdminMatches;
    if ($('btnNotifyToggle')) {
      const syncNotifBtn = () => {
        if (typeof Notification === 'undefined') { $('btnNotifyToggle').style.display = 'none'; return; }
        $('btnNotifyToggle').textContent = Notification.permission === 'granted' ? 'الإشعارات مفعلة' : 'تفعيل الإشعارات';
      };
      syncNotifBtn();
      $('btnNotifyToggle').onclick = async () => {
        if (typeof Notification === 'undefined') return toast('متصفحك لا يدعم الإشعارات.');
        const perm = await Notification.requestPermission();
        syncNotifBtn();
        toast(perm === 'granted' ? 'تم تفعيل إشعارات المتصفح.' : 'لم يتم منح إذن الإشعارات.');
      };
    }
    if ($('btnCreateAuctionTop')) $('btnCreateAuctionTop').onclick = async () => {
      if (!state.user) return toast('سجل الدخول بديسكورد أولاً.');
      const cardId = ($('aucCardInput').value || '').trim();
      const startPrice = Math.max(50, Number($('aucStartPrice').value) || 100);
      const minutes = Math.max(2, Math.min(60, Number($('aucMinutes').value) || 10));
      if (!cardId) return toast('اختر أو اكتب اسم البطاقة أولاً.');
      const r = await api('/api/auctions/create', {
        method: 'POST',
        body: JSON.stringify({ cardId, startPrice, minutes }),
      });
      if (!r.ok) return toast(r.error || 'تعذر بدء المزاد.');
      $('aucCardInput').value = '';
      toast('تم بدء المزاد بنجاح!');
      loadAuctions();
    };
    loadHomeExtras();
    loadBadges();
    initThemeAndNotif();
    initPwaSupport();
    initMdAudioUnlock();
    const _savedSiteBg = getSavedSiteBg();
    if (_savedSiteBg) applySiteBackground(_savedSiteBg);
    if ($('btnClearSiteBg')) $('btnClearSiteBg').onclick = () => {
      try { localStorage.removeItem('ccg_site_bg'); localStorage.setItem('ccg_site_bg_cleared', '1'); } catch {}
      applySiteBackground('');
      sfx('click');
      toast('تمت إزالة خلفية الموقع.');
      if (typeof renderBackgrounds === 'function' && bgCache.length) renderBackgrounds();
    };
    connectEventStream();
  } catch (err) {
    console.error('[BOOT ERROR]', err);
    toast('حدث خطأ جزئي في الواجهة: ' + (err?.message || ''), 5000);
  }
}

boot();

// v16: Global click-to-zoom full card image inside #cardModal
document.addEventListener('click', (e) => {
  const t = e.target;
  if (!t || t.tagName !== 'IMG') return;
  if (t.id === 'fullCardImg' || t.id === 'homeAvatar') return;
  if (t.closest('#cardModalBody') && t.src) {
    openFullCardImage(t.dataset?.cardId || '', t.alt || '', t.src);
  }
});
