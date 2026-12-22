'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Notifications-only Discord notifier for CCG v2.
 * Mentions players (<@userId>) when watched/wishlisted cards appear
 * in the rotating shop, auctions, or market.
 */
class DiscordNotifier {
  constructor({ client, db, getLoader, getExtra, rootDir }) {
    this.client = client;
    this.db = db;
    this.getLoader = getLoader;
    this.getExtra = getExtra;
    this.rootDir = rootDir;
    this.settingsPath = path.join(rootDir, 'data', 'notify_settings.json');
    this.channelId = this._loadChannelId();
    this.lastShopWindowId = null;
    this.notifiedKeys = new Set();
    this._timer = null;
  }

  _loadChannelId() {
    if (process.env.DISCORD_NOTIFY_CHANNEL_ID) {
      return String(process.env.DISCORD_NOTIFY_CHANNEL_ID).trim();
    }
    try {
      if (fs.existsSync(this.settingsPath)) {
        const raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        if (raw && raw.channelId) return String(raw.channelId).trim();
      }
    } catch {}
    return '';
  }

  setChannelId(channelId) {
    this.channelId = String(channelId || '').trim();
    try {
      fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
      fs.writeFileSync(
        this.settingsPath,
        JSON.stringify({ channelId: this.channelId, updatedAt: new Date().toISOString() }, null, 2),
        'utf8'
      );
    } catch (e) {
      console.error('[NOTIFIER] Failed to save channelId:', e.message);
    }
    return this.channelId;
  }

  getChannelId() {
    return this.channelId || process.env.DISCORD_NOTIFY_CHANNEL_ID || '';
  }

  async _resolveChannel() {
    const cid = this.getChannelId();
    if (!cid || !this.client?.channels) return null;
    try {
      const ch = this.client.channels.cache.get(cid) || (await this.client.channels.fetch(cid).catch(() => null));
      if (ch && typeof ch.send === 'function') return ch;
    } catch {}
    return null;
  }

  /**
   * Sends a Discord mention notification to all players watching `card.id` in their wishlist.
   * @param {object} opts
   * @param {'shop'|'auction'|'market'} opts.source
   * @param {object} opts.card
   * @param {number} [opts.price]
   * @param {string} [opts.sellerName]
   * @param {string} [opts.excludeUserId]
   * @param {string} [opts.dedupeKey]
   */
  async notifyCardAvailable({ source, card, price, sellerName, excludeUserId, dedupeKey }) {
    if (!card || !card.id || !this.db?.getUsersWantingCard) return { sent: 0 };

    if (dedupeKey) {
      if (this.notifiedKeys.has(dedupeKey)) return { sent: 0, deduped: true };
      this.notifiedKeys.add(dedupeKey);
      if (this.notifiedKeys.size > 1000) {
        const first = this.notifiedKeys.values().next().value;
        this.notifiedKeys.delete(first);
      }
    }

    let watchers = [];
    try {
      watchers = this.db.getUsersWantingCard(card.id) || [];
    } catch (e) {
      console.error('[NOTIFIER] getUsersWantingCard error:', e.message);
      return { sent: 0 };
    }

    const targets = [...new Set(watchers.map(String))].filter((uid) => uid && uid !== String(excludeUserId || ''));
    if (!targets.length) return { sent: 0 };

    const sourceLabel =
      source === 'shop'
        ? 'المتجر المحدث'
        : source === 'auction'
          ? 'المزاد'
          : 'السوق';

    const mentions = targets.map((id) => `<@${id}>`).join(' ');
    const priceText = Number.isFinite(Number(price)) ? ` بسعر **${Number(price)}** كوكيز` : '';
    const sellerText = sellerName ? ` (من **${sellerName}**)` : '';
    const rankText = card.rank ? ` [${card.rank}]` : '';

    const content = `${mentions}\nالبطاقة **${card.name || card.id}**${rankText} أصبحت متوفرة الآن في **${sourceLabel}**${priceText}${sellerText}.`;

    const channel = await this._resolveChannel();
    if (channel) {
      try {
        await channel.send({
          content,
          allowedMentions: { users: targets },
        });
        return { sent: targets.length, mode: 'channel' };
      } catch (e) {
        console.error('[NOTIFIER] Channel send failed:', e.message);
      }
    }

    // Fallback to safe DMs if no channel is configured
    let dmSent = 0;
    for (const uid of targets) {
      try {
        const user = await this.client.users.fetch(uid);
        if (user) {
          await user.send({
            content: `البطاقة **${card.name || card.id}**${rankText} أصبحت متوفرة الآن في **${sourceLabel}**${priceText}${sellerText}.`,
          });
          dmSent++;
        }
      } catch {}
    }
    return { sent: dmSent, mode: 'dm' };
  }

  async checkShopRefresh() {
    try {
      const loader = this.getLoader ? this.getLoader() : null;
      const extra = this.getExtra ? this.getExtra() : null;
      if (!loader) return;
      const smartMod = require('./smartFeatures');
      if (!smartMod?.getCurrentShopItems) return;
      const shopData = smartMod.getCurrentShopItems(loader, extra);
      if (!shopData || !Array.isArray(shopData.items)) return;
      const winId = String(shopData.windowId || '');
      if (!winId || winId === this.lastShopWindowId) return;
      this.lastShopWindowId = winId;

      for (const item of shopData.items) {
        const card = item.card || item;
        if (!card?.id) continue;
        await this.notifyCardAvailable({
          source: 'shop',
          card,
          price: item.price,
          dedupeKey: `shop:${winId}:${card.id}`,
        });
      }
    } catch (e) {
      console.error('[NOTIFIER] Shop check error:', e.message);
    }
  }

  startShopWatcher(intervalMs = 60_000) {
    if (this._timer) clearInterval(this._timer);
    // Run initial check shortly after bot is ready
    setTimeout(() => this.checkShopRefresh(), 10_000).unref?.();
    this._timer = setInterval(() => this.checkShopRefresh(), intervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = { DiscordNotifier };
