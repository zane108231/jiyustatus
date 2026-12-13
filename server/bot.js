// linolyum — the jiyustats Discord bot. Runs in-process with the site so it
// works on localhost too (gateway-delivered slash commands, no public
// interactions endpoint needed). Dev-only commands are gated by DEV_USER_IDS
// (comma-separated) or the guild owner's id.
const TOKEN = process.env.LINOLYUM_TOKEN || '';
const GUILD_ID = process.env.JIYUSTATS_GUILD_ID || '';
const DEV_IDS = new Set((process.env.DEV_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean));

const state = { client: null, ready: false };

function isDev(user, interaction) {
  return DEV_IDS.has(String(user.id)) || (!!interaction.guild && String(user.id) === String(interaction.guild.ownerId));
}

async function isMember(discordId) {
  const c = state.client;
  if (!c || !c.isReady()) return false;
  try {
    const guild = GUILD_ID ? c.guilds.cache.get(GUILD_ID) : c.guilds.cache.first();
    if (!guild) return false;
    const m = await guild.members.fetch(String(discordId));
    return !!m;
  } catch { return false; }
}

function userLine(u) {
  let st = '';
  try {
    const s = JSON.parse(u.status || '{}');
    const types = ['Playing', 'Streaming', 'Listening', 'Watching', '', 'Competing'];
    st = s.name ? ` — ${types[s.type] || 'Activity'} "${s.name}"` : ' — no status set';
  } catch { st = ' — no status'; }
  return `\`${u.discord_id}\` **${u.global_name || u.username || '?'}**${u.active ? ' 🟢' : ''}${st}`;
}

async function setup() {
  if (!TOKEN) { console.log('[bot] LINOLYUM_TOKEN not set — bot disabled'); return; }
  const {
    Client, GatewayIntentBits, REST, Routes,
    SlashCommandBuilder, ChannelType, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ActivityType,
  } = require('discord.js');
  const events = require('./events');
  const hover = require('./hover');
  const db = require('./db');

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      // privileged — only request if explicitly enabled in the dev portal
      ...(process.env.LINOLYUM_MEMBERS_INTENT === '1' ? [GatewayIntentBits.GuildMembers] : []),
    ],
  });
  state.client = client;

  const commands = [
    new SlashCommandBuilder().setName('setup-logs').setDescription('Set the logs channel (dev only)')
      .addChannelOption(o => o.setName('channel').setDescription('Logs channel').addChannelTypes(ChannelType.GuildText).setRequired(true)),
    new SlashCommandBuilder().setName('users').setDescription('List jiyustats users (dev only)'),
    new SlashCommandBuilder().setName('user').setDescription('Show one user\'s status (dev only)')
      .addUserOption(o => o.setName('target').setDescription('User').setRequired(true)),
    new SlashCommandBuilder().setName('grant').setDescription('Unlock custom hover text for a user (dev only)')
      .addUserOption(o => o.setName('target').setDescription('User').setRequired(true)),
    new SlashCommandBuilder().setName('revoke').setDescription('Re-lock hover text for a user (dev only)')
      .addUserOption(o => o.setName('target').setDescription('User').setRequired(true)),
    new SlashCommandBuilder().setName('locks').setDescription('List manually granted hover unlocks (dev only)'),
    new SlashCommandBuilder().setName('ping').setDescription('Ping linolyum'),
  ].map(c => c.toJSON());

  client.once('clientReady', async () => {
    state.ready = true;
    console.log(`[bot] linolyum online as ${client.user.tag}`);
    try {
      const rest = new REST().setToken(TOKEN);
      if (GUILD_ID) await rest.put(Routes.applicationGuildCommands(client.user.id, GUILD_ID), { body: commands });
      else await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
    } catch (e) { console.warn('[bot] command register failed:', e.message); }
    events.emit(`🟢 **linolyum** is online`).catch(() => {});

    // rotating presence: Watching jiyustats <-> Watching N active users, every 10s
    const countActive = () => db.db.prepare('SELECT COUNT(*) c FROM users WHERE active = 1').get().c;
    let flip = false;
    const loop = () => {
      flip = !flip;
      const n = countActive();
      const text = flip ? `${n} active user${n === 1 ? '' : 's'}` : 'jiyustats';
      try { client.user.setActivity(text, { type: ActivityType.Watching }); } catch {}
    };
    loop();
    setInterval(loop, 10000).unref();
  });

  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const cmd = interaction.commandName;
    try {
      if (cmd === 'ping') {
        return interaction.reply({ content: `pong — ${client.ws.ping}ms`, ephemeral: true });
      }
      if (!isDev(interaction.user, interaction)) {
        return interaction.reply({ content: 'dev only', ephemeral: true });
      }
      if (cmd === 'setup-logs') {
        const ch = interaction.options.getChannel('channel');
        const hook = await ch.createWebhook({ name: 'linolyum logs' });
        events.setWebhook(hook.url);
        db.setKv.run('jiyu_webhook', hook.url);
        return interaction.reply({ content: `logs will be sent to ${ch}`, ephemeral: true });
      }
      if (cmd === 'users') {
        const rows = db.db.prepare('SELECT discord_id, username, global_name, avatar, active, status FROM users ORDER BY updated_at DESC LIMIT 100').all();
        if (!rows.length) return interaction.reply({ content: 'no users yet', ephemeral: true });
        const text = rows.map(userLine).join('\n');
        if (text.length < 1900) return interaction.reply({ content: text.slice(0, 1900), ephemeral: true });
        return interaction.reply({ content: `${rows.length} users — too many for chat, check the site admin`, ephemeral: true });
      }
      if (cmd === 'user') {
        const t = interaction.options.getUser('target');
        const u = db.getByDiscordId.get(t.id);
        if (!u) return interaction.reply({ content: `${t.username} has never used jiyustats`, ephemeral: true });
        const emb = new EmbedBuilder()
          .setTitle(`${u.global_name || u.username} (${u.discord_id})`)
          .setThumbnail(u.avatar ? `https://cdn.discordapp.com/avatars/${u.discord_id}/${u.avatar}.png` : null)
          .addFields(
            { name: 'active', value: u.active ? 'yes' : 'no', inline: true },
            { name: 'hover text', value: hover.unlockedCached(u.discord_id) ? '🔓 unlocked' : `🔒 ${hover.LOCKED}`, inline: true },
            { name: 'status', value: '```json\n' + String(u.status || '{}').slice(0, 1000) + '\n```' },
          );
        return interaction.reply({ embeds: [emb], ephemeral: true });
      }
      if (cmd === 'grant' || cmd === 'revoke') {
        const t = interaction.options.getUser('target');
        if (cmd === 'grant') hover.grant(t.id); else hover.revoke(t.id);
        return interaction.reply({ content: `${cmd === 'grant' ? '🔓 unlocked' : '🔒 locked'} hover text for **${t.username}**`, ephemeral: true });
      }
      if (cmd === 'locks') {
        const list = hover.grantedList();
        return interaction.reply({ content: list.length ? list.map(id => `\`${id}\``).join(' ') : 'no manual grants', ephemeral: true });
      }
    } catch (e) {
      console.warn('[bot] interaction error:', e);
      if (!interaction.replied && !interaction.deferred) interaction.reply({ content: 'error: ' + e.message, ephemeral: true }).catch(() => {});
    }
  });

  if (process.env.LINOLYUM_MEMBERS_INTENT === '1') {
    client.on('guildMemberAdd', m => events.emit(`📥 **${m.user.tag}** joined the server`).catch(() => {}));
    client.on('guildMemberRemove', m => events.emit(`📤 **${m.user.tag}** left the server`).catch(() => {}));
  }

  client.login(TOKEN).catch(e => console.warn('[bot] login failed:', e.message));
}

module.exports = { setup, isMember, isReady: () => !!(state.client && state.client.isReady()) };
