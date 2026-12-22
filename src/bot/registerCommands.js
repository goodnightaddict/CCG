require('dotenv').config();
const { REST, Routes, SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');

/**
 * Notifications-only Discord commands for CCG v2.
 * All gameplay/trading/duel commands have been moved to the standalone app.
 */
function buildCommands() {
  return [
    new SlashCommandBuilder()
      .setName('notify')
      .setDescription('إدارة إشعارات توفر البطاقات في المتجر والمزاد والسوق.')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('إضافة بطاقة لتلقي إشعار عند توفرها في المتجر أو المزاد أو السوق.')
          .addStringOption((o) =>
            o.setName('card').setDescription('اسم البطاقة أو معرفها').setRequired(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('إزالة بطاقة من قائمة إشعاراتك.')
          .addStringOption((o) =>
            o.setName('card').setDescription('اسم البطاقة أو معرفها').setRequired(true)
          )
      )
      .addSubcommand((sub) =>
        sub.setName('list').setDescription('عرض قائمة البطاقات التي تتابع إشعاراتها.')
      )
      .addSubcommand((sub) =>
        sub
          .setName('channel')
          .setDescription('تحديد قناة إرسال إشعارات البطاقات (للمشرفين فقط).')
          .addChannelOption((o) =>
            o.setName('channel').setDescription('القناة النصية للإشعارات').setRequired(true)
          )
      )
      .addSubcommand((sub) =>
        sub.setName('test').setDescription('إرسال رسالة اختبار إلى قناة الإشعارات (للمشرفين فقط).')
      ),
  ];
}

async function registerCommands() {
  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.DISCORD_CLIENT_ID;
  const guildId = process.env.DISCORD_GUILD_ID;

  if (!token || !clientId) {
    console.error('Missing DISCORD_TOKEN or DISCORD_CLIENT_ID in .env');
    process.exit(1);
  }

  const rest = new REST({ version: '10' }).setToken(token);
  const body = buildCommands().map((c) => c.toJSON());

  if (guildId) {
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body });
    console.log(`[COMMANDS] Registered ${body.length} notification-only command(s) for guild ${guildId}.`);
  } else {
    await rest.put(Routes.applicationCommands(clientId), { body });
    console.log(`[COMMANDS] Registered ${body.length} global notification-only command(s).`);
  }
}

if (require.main === module) {
  registerCommands().catch((err) => {
    console.error('[COMMANDS] Registration failed:', err);
    process.exit(1);
  });
}

module.exports = { buildCommands, registerCommands };
