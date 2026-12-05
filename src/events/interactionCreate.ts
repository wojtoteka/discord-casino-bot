import { Interaction, Collection, ActionRowBuilder, ButtonBuilder, StringSelectMenuInteraction, ButtonInteraction, ChannelSelectMenuInteraction, ChatInputCommandInteraction } from 'discord.js';
import { CasinoBot, Command } from '../index';
import { EmbedHelper } from '../utils/helpers';
import { formatUsd, gameResultEmbed, pendingEmbed, pendingList, playAgainRow } from '../utils/embeds';
import { guardComponent, withOwner } from '../utils/components';
import { getUserLang, t, type Lang } from '../i18n';
import { COOLDOWNS, GAMES, MAX_BET } from '../config/constants';
import { withUserLock } from '../utils/moneyLock';
import { InsufficientFundsError } from '../database/Database';
import { readGuildSettings, restrictedCasinoChannelId } from '../utils/guildGate';
import { isUnknownInteractionError } from '../utils/interactions';
import { explainDeadInteraction, guardSlashCommand, isDeadInteractionError, isPastDeadline } from '../utils/interactionGuard';
import { runWithContext } from '../utils/requestContext';
import { gameView, settledOutcome } from '../utils/gameView';
import { renderMines, safeRender } from '../render';
import { maybeNotifyAdminAfterCommand } from '../utils/permissionCheck';

const MAINTENANCE_ALLOWED = new Set([
  'pomoc',
  'ustawienia',
  'zgłoszenie',
  'ustawienia-serwera',
]);

const FROZEN_COMMANDS = new Set([
  'blackjack', 'coinflip', 'dice', 'ruletka', 'crash', 'war', 'hilo',
  'slots', 'poker', 'miny', 'zdrapka', 'kolo', 'keno', 'plinko', 'limbo',
  'pojedynek', 'kup-kredyty', 'sprzedaj-kredyty',
]);

function formatLimitUntil(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '-';
  return `<t:${Math.floor(ms / 1000)}:R>`;
}

// Cooldown system: Map<commandName, Map<userId, timestamp>>
const cooldowns = new Collection<string, Collection<string, number>>();

type RepliableLike = {
  replied: boolean;
  deferred: boolean;
  reply: (options: any) => Promise<any>;
  followUp: (options: any) => Promise<any>;
};

async function safeReply(interaction: RepliableLike, payload: any): Promise<boolean> {
  try {
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload);
    } else {
      await interaction.reply(payload);
    }
    return true;
  } catch (error) {
    if (isUnknownInteractionError(error)) {
      return false;
    }
    throw error;
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<{ value: T; timedOut: boolean }> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise.then((value) => ({ value, timedOut: false })),
      new Promise<{ value: T; timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ value: fallback, timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * One private note the first time a player ever uses the bot: what they got
 * and where to go next. Gated in the DB, so it shows exactly once.
 */
async function sendFirstTimeWelcome(interaction: ChatInputCommandInteraction, client: CasinoBot): Promise<void> {
  try {
    if (!(await client.db.markTutorialDone(interaction.user.id))) return;
    if (!interaction.replied && !interaction.deferred) return;
    const lang = await getUserLang(client.db, interaction.user.id);
    const { cmd } = await import('../utils/commandMentions');
    await interaction.followUp({
      embeds: [EmbedHelper.goldEmbed(
        t(lang, 'tutorial_title'),
        t(lang, 'tutorial_desc')(cmd('kasyno'), cmd('crash-live'), cmd('daily'), cmd('ustawienia')),
      )],
      flags: 64,
    });
  } catch {
    // A welcome must never break a command.
  }
}

// ── Component interaction router ────────────────────────────────
async function handleComponentInteraction(
  interaction: ButtonInteraction | StringSelectMenuInteraction | ChannelSelectMenuInteraction,
  client: CasinoBot,
): Promise<void> {
  const lang = await getUserLang(client.db, interaction.user.id);
  const customId = interaction.customId;

  try {
    const gatedComponent =
      customId.startsWith('play_again:')
      || customId.startsWith('mines:')
      || customId.startsWith('duel:')
      || customId.startsWith('quest_claim:');
    if (gatedComponent) {
      try {
        if (await client.db.isMaintenance()) {
          await interaction.reply({
            embeds: [EmbedHelper.errorEmbed(t(lang, 'maintenance_title'), t(lang, 'maintenance'))],
            flags: 64,
          });
          return;
        }
      } catch {}
    }
    if (
      customId.startsWith('play_again:')
      || customId.startsWith('mines:')
      || customId.startsWith('duel:')
    ) {
      try {
        if (await client.db.isUserFrozen(interaction.user.id)) {
          await interaction.reply({
            embeds: [EmbedHelper.errorEmbed(t(lang, 'frozen_title'), t(lang, 'frozen'))],
            flags: 64,
          });
          return;
        }
      } catch {}
    }

    // play_again:<game>:<bet>[:extra]:<owner>:<ts> - re-run a game inline
    if (customId.startsWith('play_again:')) {
      const parts = customId.split(':');
      const game  = parts[1];
      const bet   = parseInt(parts[2], 10);
      const ts    = parseInt(parts[parts.length - 1], 10);

      // Duel rematch: play_again:pojedynek:<bet>:<opponentId>:<challengerId>:<ts>
      // Both players may click; extra becomes "the other person".
      if (game === 'pojedynek' && parts.length === 6) {
        const originalOpponent = parts[3];
        const originalChallenger = parts[4];
        if (!(await guardComponent(
          interaction as ButtonInteraction,
          `${originalChallenger},${originalOpponent}`,
          ts,
          lang,
        ))) return;
        const rematchTarget = interaction.user.id === originalChallenger
          ? originalOpponent
          : originalChallenger;
        await handlePlayAgain(interaction as ButtonInteraction, client, game, bet, rematchTarget);
        return;
      }

      const owner = parts[parts.length - 2];
      const extra = parts.length > 5 ? parts.slice(3, parts.length - 2).join(':') : undefined;

      if (!(await guardComponent(interaction as ButtonInteraction, owner, ts, lang))) return;
      await handlePlayAgain(interaction as ButtonInteraction, client, game, bet, extra);
      return;
    }

    // nav:<target>:<targetUserId>:<owner>:<ts> - navigation shortcut
    if (customId.startsWith('nav:')) {
      const parts    = customId.split(':');
      const target   = parts[1];
      const targetIdRaw = parts[2] || interaction.user.id;
      const owner    = parts[3];
      const ts       = parseInt(parts[4], 10);
      if (!(await guardComponent(interaction as ButtonInteraction, owner, ts, lang))) return;
      const targetId = targetIdRaw === 'self' ? interaction.user.id : targetIdRaw;
      await handleNavigation(interaction as ButtonInteraction, client, target, targetId);
      return;
    }

    // settings:lang|duel:<pl|en|0|1>:<owner>:<ts>
    if (customId.startsWith('settings:')) {
      const parts = customId.split(':');
      const action = parts[1];
      const value  = parts[2];
      const owner  = parts[3];
      const ts     = parseInt(parts[4], 10);
      const validLang = action === 'lang' && (value === 'pl' || value === 'en');
      const validDuel = (action === 'duel' || action === 'remind') && (value === '0' || value === '1');
      if (parts.length < 5 || (!validLang && !validDuel)) {
        return;
      }
      if (!(await guardComponent(interaction as ButtonInteraction, owner, ts, lang))) return;
      const { handleSettingsButton } = await import('../commands/ustawienia');
      await handleSettingsButton(interaction as ButtonInteraction, client, action, value);
      return;
    }

    // gset:channel|clear|duels|refresh:<value>:<owner>:<ts> - /ustawienia-serwera panel
    if (customId.startsWith('gset:')) {
      const parts  = customId.split(':');
      const action = parts[1];
      const value  = parts[2];
      const owner  = parts[3];
      const ts     = parseInt(parts[4], 10);
      const { handleGuildSettingsComponent, GSET_ACTIONS } = await import('../commands/ustawienia-serwera');
      if (parts.length < 5 || !GSET_ACTIONS.has(action)) return;
      if (!(await guardComponent(interaction, owner, ts, lang))) return;
      await handleGuildSettingsComponent(interaction, client, action, value);
      return;
    }

    // ── Public components: no owner, anyone who sees them may click ──
    // drop:<dropId>:<suit>
    if (customId.startsWith('drop:') && interaction.isButton()) {
      const { handleDropButton } = await import('../utils/drops');
      await handleDropButton(interaction, client);
      return;
    }

    // lc:bet|custom|cash:<roundId>[:amount] · lc:new
    if (customId.startsWith('lc:') && interaction.isButton()) {
      const { handleLiveCrashButton } = await import('../utils/liveCrash');
      await handleLiveCrashButton(interaction, client);
      return;
    }

    // jp:buy:<roundId>:<count>
    if (customId.startsWith('jp:') && interaction.isButton()) {
      const { handleJackpotButton } = await import('../utils/jackpot');
      await handleJackpotButton(interaction, client);
      return;
    }

    // gwel:lang:<pl|en> · gwel:setup - the welcome post after the bot joins
    if (customId.startsWith('gwel:') && interaction.isButton()) {
      const { handleWelcomeButton } = await import('./guildCreate');
      await handleWelcomeButton(interaction, client);
      return;
    }

    // vip:claim:<owner>:<ts>
    if (customId.startsWith('vip:') && interaction.isButton()) {
      const parts = customId.split(':');
      if (!(await guardComponent(interaction, parts[2], parseInt(parts[3], 10), lang))) return;
      const { handleVipButton } = await import('../commands/vip');
      await handleVipButton(interaction, client);
      return;
    }

    // shop:pick:<owner>:<ts> · shop:buy|equip:<theme>:<owner>:<ts>
    if (customId.startsWith('shop:') && (interaction.isButton() || interaction.isStringSelectMenu())) {
      const parts = customId.split(':');
      const owner = parts[parts.length - 2];
      const ts = parseInt(parts[parts.length - 1], 10);
      if (!(await guardComponent(interaction, owner, ts, lang))) return;
      const { handleShopComponent } = await import('../commands/sklep');
      await handleShopComponent(interaction, client);
      return;
    }

    // mines:<action>:<sessionId>[:pos]:<owner> - mines game tile reveal / cashout
    if (customId.startsWith('mines:')) {
      const parts = customId.split(':');
      const action    = parts[1];
      const sessionId = parts[2];
      const owner     = parts[parts.length - 1];
      const pos       = action === 'reveal' ? parseInt(parts[3], 10) : -1;
      // Sessions are short-lived and DB-validated against user_id, so no TTL here.
      if (!(await guardComponent(interaction as ButtonInteraction, owner, undefined, lang))) return;
      await handleMinesAction(interaction as ButtonInteraction, client, action, sessionId, pos, lang);
      return;
    }

    // duel:accept|decline|cancel:<challengeId>:<owner>:<ts>
    if (customId.startsWith('duel:')) {
      const parts = customId.split(':');
      const owner = parts[parts.length - 2];
      const ts    = parseInt(parts[parts.length - 1], 10);
      if (!(await guardComponent(interaction as ButtonInteraction, owner, ts, lang))) return;
      const { handleDuelButton } = await import('../utils/duel');
      await handleDuelButton(interaction as ButtonInteraction, client);
      return;
    }

    // quest_claim:<questId>:<owner>:<ts>
    if (customId.startsWith('quest_claim:')) {
      const parts   = customId.split(':');
      const questId = parseInt(parts[1], 10);
      const owner   = parts[2];
      const ts      = parseInt(parts[3], 10);
      if (!(await guardComponent(interaction as ButtonInteraction, owner, ts, lang))) return;
      const result  = await withUserLock(interaction.user.id, () =>
        client.db.claimQuestReward(questId, interaction.user.id),
      );
      if (!result) {
        await interaction.reply({
          embeds: [EmbedHelper.errorEmbed('❌ Błąd', t(lang, 'quests_claim_error'))],
          flags: 64,
        });
        return;
      }
      const embed = EmbedHelper.successEmbed(
        t(lang, 'quests_title'),
        t(lang, 'quests_claim_success')(result.money, result.xp),
      );
      await interaction.reply({ embeds: [embed], flags: 64 });
      return;
    }

    // top_menu:<owner>:<ts> - /top category picker
    if (customId.startsWith('top_menu') && interaction.isStringSelectMenu()) {
      const parts = customId.split(':');
      const owner = parts[1];
      const ts    = parseInt(parts[2], 10);
      if (!(await guardComponent(interaction, owner, ts, lang))) return;
      // Ranking needs every user row, so acknowledge before the query.
      await interaction.deferUpdate();
      const { buildTopPayload, parseTopCategory } = await import('../commands/top');
      const category = parseTopCategory(interaction.values[0]);
      await interaction.editReply(
        await buildTopPayload(client, interaction.user.id, lang, category),
      );
      return;
    }

    // report_type:<reportedId|->:<owner>:<ts> - /zgłoszenie type picker → modal
    if (customId.startsWith('report_type:') && interaction.isStringSelectMenu()) {
      const parts = customId.split(':');
      const reportedId = parts[1];
      const owner      = parts[2];
      const ts         = parseInt(parts[3], 10);
      if (!(await guardComponent(interaction, owner, ts, lang))) return;
      const { handleReportTypeSelect } = await import('../commands/zgloszenie');
      await handleReportTypeSelect(interaction, client, reportedId);
      return;
    }

    // help_menu:<owner>:<ts> - /pomoc select menu
    if (customId.startsWith('help_menu') && interaction.isStringSelectMenu()) {
      const parts = customId.split(':');
      const owner = parts[1];
      const ts    = parseInt(parts[2], 10);
      if (!(await guardComponent(interaction as StringSelectMenuInteraction, owner, ts, lang))) return;

      const { createMainEmbed, createGamesEmbed, createEconomyEmbed, createProgressEmbed, createSettingsEmbed, buildHelpSelectMenu } =
        await import('../commands/help');
      const { linkRow } = await import('../commands/kasyno');
      const value = (interaction as any).values[0] as string;
      let newEmbed;
      switch (value) {
        case 'games':    newEmbed = createGamesEmbed(lang); break;
        case 'economy':  newEmbed = createEconomyEmbed(lang); break;
        case 'progress': newEmbed = createProgressEmbed(lang); break;
        case 'settings': newEmbed = createSettingsEmbed(lang); break;
        default:         newEmbed = createMainEmbed(interaction.user.username, lang);
      }
      // Re-issue the menu with the same owner so it stays valid for its lifetime.
      await (interaction as any).update({ embeds: [newEmbed], components: [buildHelpSelectMenu(owner, lang), linkRow(lang)] });
      return;
    }

  } catch (err) {
    // Silently ignore expired/already-replied interactions
    if (isUnknownInteractionError(err)) return;
    console.error('[ROYALCASINO] Component interaction error:', err);
    const embed = EmbedHelper.errorEmbed('❌ Błąd', t(lang, 'error_generic'));
    try {
      await safeReply(interaction, { embeds: [embed], flags: 64 });
    } catch {}
  }
}

function gamesConfigKey(game: string): string {
  if (game === 'miny') return 'mines';
  if (game === 'ruletka') return 'roulette';
  return game;
}

const PLAY_AGAIN_FILES: Record<string, string> = {
  ruletka: 'roulette',
};

async function resolvePlayAgainCommand(client: CasinoBot, game: string): Promise<Command | null> {
  const existing = client.commands.get(game);
  if (existing) return existing;
  const file = PLAY_AGAIN_FILES[game] ?? game;
  try {
    const imported = await import(`../commands/${file}`);
    let resolved: any = imported;
    for (let i = 0; i < 3; i++) {
      if (resolved && typeof resolved === 'object' && 'default' in resolved) {
        resolved = resolved.default;
        continue;
      }
      break;
    }
    if (resolved && typeof resolved.execute === 'function') {
      client.commands.set(game, resolved);
      return resolved as Command;
    }
  } catch {
    // Command file may not be on disk yet.
  }
  return null;
}

function parseOptionInt(raw: string | undefined): number | null {
  if (raw == null) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

async function handlePlayAgain(
  interaction: ButtonInteraction,
  client: CasinoBot,
  game: string,
  bet: number,
  extra?: string,
): Promise<void> {
  const lang = await getUserLang(client.db, interaction.user.id);
  const userId = interaction.user.id;

  try {
    const { value: isBlocked, timedOut } = await withTimeout(
      client.db.isUserBlocked(userId),
      1500,
      false,
    );
    if (timedOut) {
      console.warn(`[ROYALCASINO] Timeout sprawdzania blokady (play_again) dla ${userId}`);
    }
    if (isBlocked) {
      const userData = await client.db.getUser(userId);
      await interaction.reply({
        embeds: [EmbedHelper.errorEmbed(
          t(lang, 'blocked_title'),
          t(lang, 'blocked')(userData.blocked_reason || ''),
        )],
        flags: 64,
      });
      return;
    }
  } catch (error) {
    console.error('[ROYALCASINO] Błąd sprawdzania blokady (play_again):', error);
  }

  try {
    if (await client.db.isMaintenance()) {
      await interaction.reply({
        embeds: [EmbedHelper.errorEmbed(t(lang, 'maintenance_title'), t(lang, 'maintenance'))],
        flags: 64,
      });
      return;
    }
    if (await client.db.isUserFrozen(userId)) {
      await interaction.reply({
        embeds: [EmbedHelper.errorEmbed(t(lang, 'frozen_title'), t(lang, 'frozen'))],
        flags: 64,
      });
      return;
    }
  } catch (error) {
    console.error('[ROYALCASINO] Błąd sprawdzania freeze/maintenance (play_again):', error);
  }

  if (interaction.inGuild() && interaction.guildId) {
    const guildSettings = await readGuildSettings(client.db, interaction.guildId);
    const requiredChannel = restrictedCasinoChannelId(game, guildSettings, interaction.channelId);
    if (requiredChannel) {
      await interaction.reply({
        embeds: [EmbedHelper.errorEmbed(
          t(lang, 'casino_channel_title'),
          t(lang, 'casino_channel_only')(`<#${requiredChannel}>`),
        )],
        flags: 64,
      });
      return;
    }
  }

  const cooldownKey = game;
  const cooldownAmount = (COOLDOWNS[cooldownKey] ?? 3) * 1000;
  if (!cooldowns.has(cooldownKey)) {
    cooldowns.set(cooldownKey, new Collection());
  }
  const timestamps = cooldowns.get(cooldownKey)!;
  const now = Date.now();
  if (timestamps.has(userId)) {
    const expirationTime = timestamps.get(userId)! + cooldownAmount;
    if (now < expirationTime) {
      const timeLeft = ((expirationTime - now) / 1000).toFixed(1);
      await interaction.reply({
        embeds: [EmbedHelper.warningEmbed(
          t(lang, 'cooldown_title'),
          t(lang, 'cooldown')(timeLeft, game),
        )],
        flags: 64,
      });
      return;
    }
  }

  if (!Number.isInteger(bet) || bet <= 0) {
    const embed = EmbedHelper.errorEmbed(t(lang, 'error_title'), t(lang, 'error_generic'));
    await interaction.reply({ embeds: [embed], flags: 64 });
    return;
  }
  if (bet > MAX_BET) {
    const embed = EmbedHelper.errorEmbed(
      t(lang, 'max_bet_title'),
      t(lang, 'max_bet')(MAX_BET),
    );
    await interaction.reply({ embeds: [embed], flags: 64 });
    return;
  }
  try {
    const limit = await client.db.getBetLimit(userId);
    if (limit.maxBet != null && bet > limit.maxBet) {
      await interaction.reply({
        embeds: [EmbedHelper.errorEmbed(
          t(lang, 'user_bet_limit_title'),
          t(lang, 'user_bet_limit')(limit.maxBet, formatLimitUntil(limit.until)),
        )],
        flags: 64,
      });
      return;
    }
  } catch (error) {
    console.error('[ROYALCASINO] Błąd limitu zakładu (play_again):', error);
  }

  if (game === 'slots' && bet > GAMES.slots.maxBet) {
    await interaction.reply({
      embeds: [EmbedHelper.errorEmbed(
        t(lang, 'max_bet_title'),
        t(lang, 'error_insufficient_credits')(bet, 0),
      )],
      flags: 64,
    });
    return;
  }

  const minBet = (GAMES as Record<string, { minBet?: number } | undefined>)[gamesConfigKey(game)]?.minBet;
  if (typeof minBet === 'number' && bet < minBet) {
    const embed = EmbedHelper.errorEmbed(
      t(lang, 'min_bet_title'),
      t(lang, 'min_bet')(minBet),
    );
    await interaction.reply({ embeds: [embed], flags: 64 });
    return;
  }

  const command = await resolvePlayAgainCommand(client, game);
  if (game === 'pojedynek' && !command) return;
  if (!command) {
    await interaction.reply({ content: t(lang, 'play_again_missing')(game), flags: 64 });
    return;
  }

  await interaction.deferReply();

  timestamps.set(userId, Date.now());
  setTimeout(() => timestamps.delete(userId), cooldownAmount);

  try {
    const funded = await withUserLock(userId, async () => {
      const userData = await client.db.getUser(userId);
      if (game === 'slots') {
        if (userData.credits < bet) {
          const embed = EmbedHelper.errorEmbed(
            t(lang, 'insufficient_credits_title'),
            t(lang, 'error_insufficient_credits')(bet, userData.credits),
          );
          await interaction.editReply({ embeds: [embed] });
          return false;
        }
      } else {
        const need = game === 'poker' ? bet * 2 : bet;
        if (userData.money < need) {
          const embed = EmbedHelper.errorEmbed(
            t(lang, 'insufficient_funds_title'),
            game === 'poker'
              ? t(lang, 'poker_need')(need, userData.money)
              : t(lang, 'error_insufficient_funds')(need, userData.money),
          );
          await interaction.editReply({ embeds: [embed] });
          return false;
        }
      }
      return true;
    });
    if (!funded) return;

    let opponentUser: any = null;
    if (game === 'pojedynek') {
      if (!extra) {
        await interaction.editReply({
          embeds: [EmbedHelper.errorEmbed(t(lang, 'duel_no_opponent_title'), t(lang, 'duel_no_opponent'))],
        });
        return;
      }
      opponentUser = await client.users.fetch(extra).catch(() => null);
      if (!opponentUser) {
        await interaction.editReply({
          embeds: [EmbedHelper.errorEmbed(t(lang, 'duel_no_opponent_title'), t(lang, 'duel_no_opponent_rematch'))],
        });
        return;
      }
    }

    const rouletteNumber = game === 'ruletka' && extra?.startsWith('number:')
      ? parseOptionInt(extra.slice('number:'.length))
      : null;

    const fakeInteraction = Object.create(interaction) as any;
    fakeInteraction.options = {
      getInteger: (name: string) => {
        if (name === 'zakład' || name === 'bet') return bet;
        if (game === 'limbo' && (name === 'liczba' || name === 'cel' || name === 'target')) {
          return parseOptionInt(extra);
        }
        if (name === 'liczba') {
          if (game === 'ruletka') return rouletteNumber;
          if (game === 'pojedynek' || game === 'plinko' || game === 'keno') return null;
          return parseOptionInt(extra);
        }
        if (name === 'miny') {
          return parseOptionInt(extra);
        }
        return null;
      },
      getNumber: (name: string) => {
        if (game === 'limbo' && (name === 'cel' || name === 'target' || name === 'mnożnik' || name === 'mnoznik')) {
          const encoded = parseOptionInt(extra);
          return encoded == null ? null : encoded / 100;
        }
        return null;
      },
      getString: (name: string) => {
        if (name === 'wybór' || name === 'typ') {
          if (game === 'ruletka') return extra?.startsWith('number:') ? 'number' : (extra ?? null);
          return extra ?? null;
        }
        if (name === 'liczby') return extra ?? null;
        return null;
      },
      getUser: (name: string) => {
        if ((name === 'użytkownik' || name === 'user') && opponentUser) return opponentUser;
        return null;
      },
    };
    fakeInteraction.isChatInputCommand = () => true;
    fakeInteraction.replied = false;
    fakeInteraction.deferred = true;
    fakeInteraction.deferReply = () => Promise.resolve(undefined);
    fakeInteraction.reply = (options: any) => interaction.editReply(options);

    await command.execute(fakeInteraction);
  } catch (err) {
    if (isUnknownInteractionError(err)) return;
    console.error('[ROYALCASINO] play_again error:', err);
    const insufficient = err instanceof InsufficientFundsError;
    let has = 0;
    if (insufficient) {
      const latest = await client.db.getUser(userId).catch(() => null);
      has = latest ? (game === 'slots' ? latest.credits : latest.money) : 0;
    }
    await interaction.editReply({
      embeds: [insufficient
        ? EmbedHelper.errorEmbed(
            game === 'slots' ? t(lang, 'insufficient_credits_title') : t(lang, 'insufficient_funds_title'),
            game === 'slots'
              ? t(lang, 'error_insufficient_credits')(bet, has)
              : t(lang, 'error_insufficient_funds')(bet, has),
          )
        : EmbedHelper.errorEmbed(t(lang, 'error_title'), t(lang, 'error_generic'))],
    });
  }
}

async function handleNavigation(
  interaction: ButtonInteraction,
  client: CasinoBot,
  target: string,
  targetUserId: string,
): Promise<void> {
  const command = client.commands.get(target);
  if (!command) {
    await interaction.reply({ content: `Unknown navigation target: ${target}`, flags: 64 });
    return;
  }
  if (await client.db.isUserBlocked(interaction.user.id)) {
    const lang = await getUserLang(client.db, interaction.user.id);
    await interaction.reply({
      embeds: [EmbedHelper.errorEmbed(t(lang, 'blocked_title'), t(lang, 'blocked')(''))],
      flags: 64,
    });
    return;
  }
  // Defer FIRST - before any API/DB work so Discord acknowledges immediately
  try {
    await interaction.deferReply();
  } catch (err) {
    if (isUnknownInteractionError(err)) return; // interaction expired, silently skip
    throw err;
  }
  const user = await client.users.fetch(targetUserId).catch(() => interaction.user);
  const fakeInteraction = Object.create(interaction) as any;
  fakeInteraction.options = {
    getUser: (name: string) => (name === 'użytkownik' || name === 'user') ? user : null,
    getString: () => null,
    getInteger: () => null,
  };
  fakeInteraction.isChatInputCommand = () => true;
  fakeInteraction.replied = false;
  fakeInteraction.deferred = true;
  // Prevent commands from double-deferring or calling reply() on an already-deferred interaction
  fakeInteraction.deferReply = () => Promise.resolve(undefined);
  fakeInteraction.reply = (options: any) => interaction.editReply(options);
  await command.execute(fakeInteraction);
}

/** "Play again" + "balance" row shown after a mines round ends. */
function buildMinesPlayAgainRow(
  ownerId: string,
  bet: number,
  minesCount: number,
  lang: Lang,
): ActionRowBuilder<ButtonBuilder> {
  return playAgainRow({
    customIdPlayAgain: withOwner(`play_again:miny:${bet}:${minesCount}`, ownerId),
    customIdBalance: withOwner(`nav:balance:${ownerId}`, ownerId),
    playAgainLabel: t(lang, 'btn_play_again'),
    balanceLabel: t(lang, 'btn_balance'),
  });
}

async function handleMinesAction(
  interaction: ButtonInteraction,
  client: CasinoBot,
  action: string,
  sessionId: string,
  position: number,
  lang: Lang,
): Promise<void> {
  const { buildMinesGrid } = await import('../commands/miny');

  if (action === 'cashout') {
    await interaction.deferUpdate();
    await withUserLock(interaction.user.id, async () => {
      // Read the session BEFORE cashing out so the result shows its real board and multiplier.
      const active  = await client.db.getActiveMinesSession(interaction.user.id);
      let payout: number;
      try {
        payout = await client.db.cashoutMines(sessionId, interaction.user.id);
      } catch {
        // Already cashed out or blown up - a re-press of a stale button.
        await interaction.followUp({
          embeds: [EmbedHelper.warningEmbed(t(lang, 'mines_title'), t(lang, 'mines_settled'))],
          flags: 64,
        });
        return;
      }
      const bet = active?.bet ?? 0;
      const minesCount = active?.mines_count ?? 3;
      const revealedCount = active?.revealed_positions.length ?? 0;
      const multi = client.db.calcMinesMultiplier(minesCount, revealedCount).toFixed(2);
      const balance = (await client.db.getUser(interaction.user.id)).money;
      const achievements = await client.db.checkAchievements(interaction.user.id);
      const image = active ? await safeRender('mines', () => renderMines({
        cols: 5,
        rows: GAMES.mines.gridSize / 5,
        mines: active.mines_positions,
        revealed: active.revealed_positions,
        revealAll: true,
        outcome: settledOutcome({
          lang,
          kind: 'win',
          net: payout - bet,
          bet,
          balance,
          rows: [
            [t(lang, 'card_mult'), `×${multi}`],
            [t(lang, 'card_revealed'), `${revealedCount}/${GAMES.mines.gridSize - minesCount}`],
          ],
        }),
      })) : null;
      await interaction.editReply(gameView({
        lang,
        title: t(lang, 'mines_title'),
        kind: 'win',
        image,
        imageName: 'mines',
        summary: t(lang, 'mines_cashed_out')(multi, payout),
        achievements,
        components: [buildMinesPlayAgainRow(interaction.user.id, bet, minesCount, lang)],
      }));
    });
    return;
  }

  if (action === 'reveal') {
    await interaction.deferUpdate();
    await withUserLock(interaction.user.id, async () => {
      let safe: boolean;
      let session: Awaited<ReturnType<CasinoBot['db']['revealMineTile']>>['session'];
      try {
        ({ safe, session } = await client.db.revealMineTile(sessionId, interaction.user.id, position));
      } catch {
        await interaction.followUp({
          embeds: [EmbedHelper.warningEmbed(t(lang, 'mines_title'), t(lang, 'mines_settled'))],
          flags: 64,
        });
        return;
      }

      if (!safe) {
        const balance = (await client.db.getUser(interaction.user.id)).money;
        const image = await safeRender('mines', () => renderMines({
          cols: 5,
          rows: GAMES.mines.gridSize / 5,
          mines: session.mines_positions,
          revealed: session.revealed_positions,
          hit: position,
          revealAll: true,
          outcome: settledOutcome({
            lang,
            kind: 'loss',
            net: -session.bet,
            bet: session.bet,
            balance,
            rows: [
              [t(lang, 'card_mines'), String(session.mines_count)],
              [t(lang, 'card_revealed'), `${session.revealed_positions.length}/${GAMES.mines.gridSize - session.mines_count}`],
            ],
          }),
        }));
        const view = gameView({
          lang,
          title: t(lang, 'mines_title'),
          kind: 'loss',
          image,
          imageName: 'mines',
          summary: t(lang, 'mines_exploded')(session.bet),
          components: [buildMinesPlayAgainRow(interaction.user.id, session.bet, session.mines_count, lang)],
        });
        // Without the picture, keep the revealed grid so the player still sees the board.
        if (!image) {
          const grid = buildMinesGrid(session, true, sessionId, interaction.user.id, true, lang);
          grid[0] = buildMinesPlayAgainRow(interaction.user.id, session.bet, session.mines_count, lang);
          view.components = grid;
        }
        await interaction.editReply(view);
        return;
      }

      const multi     = client.db.calcMinesMultiplier(session.mines_count, session.revealed_positions.length);
      const multiStr  = multi.toFixed(2);
      const potential = Math.floor(session.bet * multi);
      const components = buildMinesGrid(session, false, sessionId, interaction.user.id, false, lang);

      const embed = pendingEmbed(
        t(lang, 'mines_title'),
        pendingList(
          t(lang, 'mines_safe'),
          [
            [t(lang, 'label_bet'), formatUsd(session.bet)],
            [t(lang, 'mines_label_mines'), String(session.mines_count)],
            [t(lang, 'mines_label_multi'), `${multiStr}x`],
            [t(lang, 'mines_label_potential'), formatUsd(potential)],
            [t(lang, 'mines_label_revealed'), `${session.revealed_positions.length}/${GAMES.mines.gridSize - session.mines_count}`],
          ],
        ),
      );
      await interaction.editReply({ embeds: [embed], components });
    });
  }
}

export default {
  name: 'interactionCreate',
  async execute(interaction: Interaction) {
    // Every handler below runs inside this context, so recordGame and
    // getUserLang know which server the interaction came from.
    await runWithContext(
      { guildId: interaction.guildId ?? null, channelId: interaction.channelId ?? null },
      () => handleInteraction(interaction),
    );
  },
};

async function handleInteraction(interaction: Interaction): Promise<void> {
    const client = interaction.client as CasinoBot;

    // Set DEBUG_INTERACTIONS=1 in .env to confirm interactions reach the gateway
    // at all - silence here means Discord is delivering them somewhere else.
    if (process.env.DEBUG_INTERACTIONS === '1') {
      const kind = interaction.isChatInputCommand() ? `/${interaction.commandName}`
        : interaction.isButton() ? `button:${interaction.customId}`
        : interaction.type;
      console.log(`[DEBUG] Interakcja odebrana: ${kind} od ${interaction.user?.id}`);
    }

    // Nick and avatar for the website rankings. Throttled and fire-and-forget.
    if (interaction.user && !interaction.user.bot) {
      void client.db.syncUserProfile({
        id: interaction.user.id,
        username: interaction.user.username,
        globalName: interaction.user.globalName,
        avatar: interaction.user.avatar,
      });
    }

    try {
      // ── Modal submissions ───────────────────────────────────────
      if (interaction.isModalSubmit()) {
        if (interaction.customId.startsWith('report_form:')) {
          const { handleReportModal } = await import('../commands/zgloszenie');
          await handleReportModal(interaction, client);
        } else if (interaction.customId.startsWith('lc_modal:')) {
          const { handleLiveCrashModal } = await import('../utils/liveCrash');
          await handleLiveCrashModal(interaction, client);
        }
        return;
      }

      // ── Button / SelectMenu interactions ────────────────────────
      if (
        interaction.isButton()
        || interaction.isStringSelectMenu()
        || interaction.isChannelSelectMenu()
      ) {
        await handleComponentInteraction(interaction as any, client);
        return;
      }

      if (!interaction.isChatInputCommand()) return;
      const command = client.commands.get(interaction.commandName);

      if (!command) {
        // A command Discord still lists but this build no longer has (old
        // global registration, renamed file). Silence here = "did not respond".
        console.error(`[ROYALCASINO] Nie znaleziono komendy: ${interaction.commandName} - zarejestrowana w Discordzie, ale nie ma jej w kodzie (npm run deploy).`);
        await safeReply(interaction, {
          content: '❌ Tej komendy już nie ma - odśwież Discorda (Ctrl+R) i wybierz ją z listy jeszcze raz. · This command no longer exists - restart Discord and pick it from the list again.',
          flags: 64,
        }).catch(() => {});
        return;
      }

      // From here on the command is covered: if it is still silent ~2 s after
      // the click, the guard defers on its behalf (see interactionGuard.ts).
      const guard = guardSlashCommand(interaction, { label: 'ROYALCASINO' });
      try {
        await runSlashCommand(interaction, client, command);
      } finally {
        guard.done();
      }
    } catch (error) {
      if (isUnknownInteractionError(error) || isDeadInteractionError(error)) {
        console.warn(`[ROYALCASINO] Nie udało się odpowiedzieć na interakcję (${explainDeadInteraction(error)}).`);
        return;
      }

      console.error('[ROYALCASINO] Nieoczekiwany blad interactionCreate:', error);
    }
}

async function runSlashCommand(
  interaction: ChatInputCommandInteraction,
  client: CasinoBot,
  command: Command,
): Promise<void> {
  // Warm, in parallel, the caches every check below reads. On a cold cache
  // these were up to five database round trips in a row before the
  // command could even start (and defer).
  await Promise.all([
    MAINTENANCE_ALLOWED.has(interaction.commandName) ? null : client.db.isMaintenance().catch(() => false),
    interaction.inGuild() && interaction.guildId ? readGuildSettings(client.db, interaction.guildId) : null,
    client.db.getUserIfExists(interaction.user.id).catch(() => null),
  ]);

  try {
    if (
      !MAINTENANCE_ALLOWED.has(interaction.commandName)
      && await client.db.isMaintenance()
    ) {
      const lang = await getUserLang(client.db, interaction.user.id);
      await safeReply(interaction, {
        embeds: [EmbedHelper.errorEmbed(t(lang, 'maintenance_title'), t(lang, 'maintenance'))],
        flags: 64,
      });
      return;
    }
  } catch (error) {
    console.error('[ROYALCASINO] Błąd sprawdzania konserwacji:', error);
  }

  try {
    if (
      FROZEN_COMMANDS.has(interaction.commandName)
      && await client.db.isUserFrozen(interaction.user.id)
    ) {
      const lang = await getUserLang(client.db, interaction.user.id);
      await safeReply(interaction, {
        embeds: [EmbedHelper.errorEmbed(t(lang, 'frozen_title'), t(lang, 'frozen'))],
        flags: 64,
      });
      return;
    }
  } catch (error) {
    console.error('[ROYALCASINO] Błąd sprawdzania zamrożenia:', error);
  }

  if (interaction.inGuild() && interaction.guildId) {
    const guildSettings = await readGuildSettings(client.db, interaction.guildId);
    const requiredChannel = restrictedCasinoChannelId(
      interaction.commandName,
      guildSettings,
      interaction.channelId,
    );
    if (requiredChannel) {
      const lang = await getUserLang(client.db, interaction.user.id);
      await safeReply(interaction, {
        embeds: [EmbedHelper.errorEmbed(
          t(lang, 'casino_channel_title'),
          t(lang, 'casino_channel_only')(`<#${requiredChannel}>`),
        )],
        flags: 64,
      });
      return;
    }
  }

  // Hard bet ceiling. Enforced here rather than per-command so no game can
  // ever be played for an unbounded amount, whatever a payout bug does.
  // Wrapped so a resolver quirk on some command shape can never take down
  // dispatch for every command.
  let betOption: number | null = null;
  try {
    betOption = interaction.options.getInteger('zakład');
  } catch (error) {
    console.error('[ROYALCASINO] Nie udało się odczytać opcji zakładu:', error);
  }
  if (betOption !== null && betOption > MAX_BET) {
    const lang = await getUserLang(client.db, interaction.user.id);
    const embed = EmbedHelper.errorEmbed(
      t(lang, 'max_bet_title'),
      t(lang, 'max_bet')(MAX_BET),
    );
    await safeReply(interaction, { embeds: [embed], flags: 64 });
    return;
  }
  if (betOption !== null) {
    try {
      const limit = await client.db.getBetLimit(interaction.user.id);
      if (limit.maxBet != null && betOption > limit.maxBet) {
        const lang = await getUserLang(client.db, interaction.user.id);
        await safeReply(interaction, {
          embeds: [EmbedHelper.errorEmbed(
            t(lang, 'user_bet_limit_title'),
            t(lang, 'user_bet_limit')(limit.maxBet, formatLimitUntil(limit.until)),
          )],
          flags: 64,
        });
        return;
      }
    } catch (error) {
      console.error('[ROYALCASINO] Błąd limitu zakładu:', error);
    }
  }

  // Rate limiting / cooldown check
  const cooldownAmount = (COOLDOWNS[interaction.commandName] ?? 3) * 1000;

  if (!cooldowns.has(interaction.commandName)) {
    cooldowns.set(interaction.commandName, new Collection());
  }

  const timestamps = cooldowns.get(interaction.commandName)!;
  const now = Date.now();

  if (timestamps.has(interaction.user.id)) {
    const expirationTime = timestamps.get(interaction.user.id)! + cooldownAmount;
    if (now < expirationTime) {
      const timeLeft = ((expirationTime - now) / 1000).toFixed(1);
      const lang = await getUserLang(client.db, interaction.user.id);
      const embed = EmbedHelper.warningEmbed(
        t(lang, 'cooldown_title'),
        t(lang, 'cooldown')(timeLeft, interaction.commandName),
      );
      await safeReply(interaction, { embeds: [embed], flags: 64 });
      return;
    }
  }

  // Check if user is blocked
  try {
    const { value: isBlocked, timedOut } = await withTimeout(
      client.db.isUserBlocked(interaction.user.id),
      1500,
      false,
    );

    if (timedOut) {
      console.warn(`[ROYALCASINO] Timeout sprawdzania blokady dla ${interaction.user.id}; kontynuowanie.`);
    }

    if (isBlocked) {
      const userData = await client.db.getUser(interaction.user.id);
      const lang = await getUserLang(client.db, interaction.user.id);
      const embed = EmbedHelper.errorEmbed(
        t(lang, 'blocked_title'),
        t(lang, 'blocked')(userData.blocked_reason || ''),
      );
      await safeReply(interaction, { embeds: [embed], flags: 64 });
      return;
    }
  } catch (error) {
    console.error('[ROYALCASINO] Błąd sprawdzania blokady użytkownika:', error);
  }

  const appliedAt = Date.now();
  timestamps.set(interaction.user.id, appliedAt);
  setTimeout(() => timestamps.delete(interaction.user.id), cooldownAmount);

  try {
    await command.execute(interaction);
    void sendFirstTimeWelcome(interaction, client);
    void maybeNotifyAdminAfterCommand(interaction, client);
  } catch (error) {
    // Expired or already answered - nothing left to tell the player.
    if (isUnknownInteractionError(error) || isDeadInteractionError(error)) {
      console.warn(`[ROYALCASINO] /${interaction.commandName}: brak odpowiedzi (${explainDeadInteraction(error)}).`);
      return;
    }
    console.error(`[ROYALCASINO] Błąd komendy /${interaction.commandName}:`, error);
    // Unanswered and past Discord's 3 s: a reply can only fail (often 503 x4).
    if (!interaction.replied && !interaction.deferred && isPastDeadline(interaction)) return;

    const lang = await getUserLang(client.db, interaction.user.id);
    const embed = EmbedHelper.errorEmbed(
      t(lang, 'error_title'),
      t(lang, 'error_generic'),
    );

    try {
      await safeReply(interaction, { embeds: [embed], flags: 64 });
    } catch {}
  }
}