require('dotenv').config();
const path = require('node:path');
const {
  Client,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

const { validateContent } = require('../loaders/validator');
const { GameDatabase } = require('../db/database');
const { EconomyService } = require('../services/economyService');
const { PackService } = require('../services/packService');
const { FusionService } = require('../services/fusionService');
const { DeckService } = require('../services/deckService');
const { BackgroundService } = require('../services/backgroundService');
const { TradeService } = require('../services/tradeService');
const { AuctionService } = require('../services/auctionService');
const { QuestService } = require('../services/questService');
const { TitleService } = require('../services/titleService');
const { ProgressionService } = require('../services/progressionService');
const { ExtraFeaturesService } = require('../services/extraFeaturesService');
const { findBestCard } = require('../services/smartFeatures');
const { CardRenderer } = require('../render/cardRenderer');
const { DiscordNotifier } = require('../services/discordNotifier');
const { startApiServer } = require('../server/apiServer');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const ADMIN_IDS = new Set(
  (process.env.ADMIN_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const validation = validateContent(ROOT_DIR);
if (!validation.ok) {
  console.error('Content validation failed:');
  for (const e of validation.errors) console.error(' -', e);
  process.exit(1);
}

const loader = validation.loader;
const db = new GameDatabase(ROOT_DIR, loader.config);
const economy = new EconomyService(loader, db);
const packs = new PackService(loader, db);
const fusion = new FusionService(loader, db);
const decks = new DeckService(loader, db);
const backgrounds = new BackgroundService(ROOT_DIR, loader, db);
const trades = new TradeService(loader, db);
const auctions = new AuctionService(loader, db);
const quests = new QuestService(ROOT_DIR, db);
const titles = new TitleService(loader);
const progression = new ProgressionService(ROOT_DIR);
const extra = new ExtraFeaturesService(ROOT_DIR);
const renderer = new CardRenderer(ROOT_DIR);

const activeMatches = new Map();
const playerMatchMap = new Map();
const dailyCooldowns = new Map();

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

const notifier = new DiscordNotifier({
  client,
  db,
  getLoader: () => loader,
  getExtra: () => extra,
  rootDir: ROOT_DIR,
});

async function resolveDiscordUser(uid) {
  if (!uid || String(uid).startsWith('BOT')) return null;
  try {
    const cached = client.users.cache.get(String(uid));
    if (cached) return { id: cached.id, username: cached.globalName || cached.username, avatar: cached.displayAvatarURL?.({ size: 128 }) || '' };
    const u = await client.users.fetch(String(uid));
    if (u) return { id: u.id, username: u.globalName || u.username, avatar: u.displayAvatarURL?.({ size: 128 }) || '' };
  } catch {}
  return null;
}

function isAdmin(interaction) {
  if (ADMIN_IDS.has(interaction.user.id)) return true;
  return Boolean(interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator));
}

client.once('ready', () => {
  console.log(`[NOTIFY BOT] Logged in as ${client.user.tag} (notifications-only mode)`);
  notifier.startShopWatcher(60_000);
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== 'notify') return;

  const sub = interaction.options.getSubcommand();
  const uid = interaction.user.id;

  try {
    if (sub === 'add') {
      const q = interaction.options.getString('card', true).trim();
      const card = loader.cards.get(q) || findBestCard(loader, q);
      if (!card) {
        return interaction.reply({ content: `لم يتم العثور على بطاقة مطابقة لـ "${q}".`, flags: MessageFlags.Ephemeral });
      }
      const res = db.addWishlistItem(uid, card.id, 10);
      if (!res.ok) {
        return interaction.reply({ content: res.error, flags: MessageFlags.Ephemeral });
      }
      return interaction.reply({
        content: `تمت إضافة البطاقة **${card.name}** [${card.rank}] إلى إشعاراتك. سيصلك منشن عند توفرها في المتجر أو المزاد أو السوق.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'remove') {
      const q = interaction.options.getString('card', true).trim();
      const card = loader.cards.get(q) || findBestCard(loader, q);
      const targetId = card ? card.id : q;
      const removed = db.removeWishlistItem(uid, targetId);
      if (!removed) {
        return interaction.reply({ content: 'هذه البطاقة غير موجودة في قائمة إشعاراتك.', flags: MessageFlags.Ephemeral });
      }
      return interaction.reply({
        content: `تمت إزالة البطاقة **${card?.name || targetId}** من قائمة إشعاراتك.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'list') {
      const items = db.getWishlist(uid) || [];
      if (!items.length) {
        return interaction.reply({
          content: 'قائمة إشعاراتك فارغة حالياً. استخدم `/notify add <اسم البطاقة>` للمتابعة.',
          flags: MessageFlags.Ephemeral,
        });
      }
      const lines = items.map((r, i) => {
        const c = loader.cards.get(r.card_id);
        return `${i + 1}. **${c?.name || r.card_id}** ${c?.rank ? `[${c.rank}]` : ''}`;
      });
      return interaction.reply({
        content: `**بطاقاتك المراقبة (${items.length}/10):**\n${lines.join('\n')}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'channel') {
      if (!isAdmin(interaction)) {
        return interaction.reply({ content: 'هذا الأمر للمشرفين فقط.', flags: MessageFlags.Ephemeral });
      }
      const ch = interaction.options.getChannel('channel', true);
      notifier.setChannelId(ch.id);
      return interaction.reply({
        content: `تم تعيين قناة إشعارات البطاقات إلى <#${ch.id}>.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'test') {
      if (!isAdmin(interaction)) {
        return interaction.reply({ content: 'هذا الأمر للمشرفين فقط.', flags: MessageFlags.Ephemeral });
      }
      const chId = notifier.getChannelId();
      if (!chId) {
        return interaction.reply({ content: 'لم يتم تحديد قناة إشعارات بعد. استخدم `/notify channel` أولاً.', flags: MessageFlags.Ephemeral });
      }
      const ch = client.channels.cache.get(chId) || (await client.channels.fetch(chId).catch(() => null));
      if (!ch || typeof ch.send !== 'function') {
        return interaction.reply({ content: 'تعذر الوصول إلى قناة الإشعارات المحددة.', flags: MessageFlags.Ephemeral });
      }
      await ch.send({
        content: `<@${uid}>\nرسالة اختبار من نظام إشعارات CCG v2. كل شيء يعمل بشكل سليم.`,
        allowedMentions: { users: [uid] },
      });
      return interaction.reply({ content: `تم إرسال إشعار الاختبار في <#${chId}>.`, flags: MessageFlags.Ephemeral });
    }
  } catch (e) {
    console.error('[NOTIFY BOT] Command error:', e.message);
    if (!interaction.replied && !interaction.deferred) {
      return interaction.reply({ content: 'حدث خطأ أثناء تنفيذ الأمر.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }
});

// Start API Server (serves the game backend for the standalone .exe / .apk apps and card-image lazy downloads)
const appEnabled = String(process.env.APP_ENABLED ?? 'true').toLowerCase() !== 'false';
if (appEnabled) {
  startApiServer({
    rootDir: ROOT_DIR,
    getLoader: () => loader,
    db,
    getTitles: () => titles,
    getServices: () => ({ packs, economy, decks, titles, backgrounds, quests, auctions, progression, extra, fusion, trades }),
    dailyCooldowns,
    port: Number(process.env.APP_PORT || 3000),
    bridge: {
      activeMatches,
      playerMatchMap,
      resolveUser: resolveDiscordUser,
      notifier,
      getRenderer: () => renderer,
    },
  });
}

if (process.env.DISCORD_TOKEN) {
  client.login(process.env.DISCORD_TOKEN).catch((err) => {
    console.error('[NOTIFY BOT] Discord login failed (API server stays running):', err.message);
  });
} else {
  console.warn('[NOTIFY BOT] DISCORD_TOKEN not set — running API server only without Discord notifications.');
}
