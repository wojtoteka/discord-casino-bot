import {
  MessageFlags,
  MessageFlagsBitField,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { clockOffsetMs, describeRequests, findRequests, recentGatewayNote } from './discordNet';

/**
 * Discord drops a slash command that gets no answer within 3 s of being
 * created: the player sees "The application did not respond" and any later
 * reply fails with 10062 Unknown interaction (sometimes with a bare 503).
 *
 * guardSlashCommand() wraps one interaction so that:
 *  - a command that is still silent ~2 s after the click gets a deferReply()
 *    ("bot is thinking...") sent on its behalf, and its later reply() turns
 *    into editReply() - slow database or Discord calls no longer cost the
 *    answer;
 *  - a reply that carries a generated image, sent when the interaction is
 *    already old, goes out as deferReply() + editReply(): the small defer
 *    makes the 3 s deadline, the upload then has 15 minutes;
 *  - slow interactions are logged with where the time went: getting the
 *    interaction (gateway + this process's event loop) versus sending the
 *    answer (network to Discord: new or open connection, Discord's own time).
 */

export const INTERACTION_DEADLINE_MS = 3_000;

/** Answer on the command's behalf once the interaction is this old and still silent. */
const AUTO_DEFER_AGE_MS = 2_000;
/** ...but never later than this after we got it, whatever the server clock says. */
const AUTO_DEFER_MAX_WAIT_MS = 1_500;
/**
 * A reply with files sent this late defers first: an image upload can take a
 * second or two, the defer is a few hundred bytes.
 */
const UPLOAD_DEFER_AGE_MS = 1_200;
/** Log interactions whose first answer reached Discord later than this. */
const SLOW_ANSWER_MS = 1_500;
/** Mention the server clock in [LAG] reports when it is off by more than this. */
const CLOCK_NOTE_MS = 1_000;
/** Below this the server clock is behind Discord's - every age we compute is off. */
const CLOCK_SKEW_HINT_MS = -1_000;

const EPHEMERAL = MessageFlags.Ephemeral;

/** First answers the guard sent itself - always logged, the command was late. */
const AUTO_DEFER = 'auto-defer';
const UPLOAD_DEFER = 'deferReply przed grafiką';
const ON_BEHALF = new Set([AUTO_DEFER, UPLOAD_DEFER]);

/** Last resort when a handler returned without answering (language unknown here). */
const FALLBACK_TEXT = '❌ Coś poszło nie tak - spróbuj jeszcze raz. · Something went wrong - please try again.';

type Payload = Record<string, any>;

interface FirstAnswer {
  via: string;
  /** Date.now() when we handed it to discord.js. */
  sentAt: number;
  /** Interaction age (ms since the click, Discord clock) when we sent it. */
  sentAge: number;
  /** How long the HTTP call to Discord took. */
  restMs: number;
  error?: unknown;
}

let clockSkewReported = false;

function isPlainObject(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function hasFiles(payload: unknown): boolean {
  return isPlainObject(payload) && Array.isArray(payload.files) && payload.files.length > 0;
}

function hasEphemeralFlag(payload: Payload): boolean {
  if (payload.ephemeral === true) return true;
  try {
    return new MessageFlagsBitField(payload.flags ?? 0).has(EPHEMERAL);
  } catch {
    return false;
  }
}

/** Reply options that editReply() / followUp() do not take. */
function withoutReplyOnlyFields(payload: Payload): Payload {
  const { ephemeral: _ephemeral, fetchReply: _fetchReply, withResponse: _withResponse, ...rest } = payload;
  return rest;
}

function flagsWithout(payload: Payload, flag: number): number | undefined {
  if (payload.flags == null) return undefined;
  try {
    const bits = new MessageFlagsBitField(payload.flags);
    bits.remove(flag);
    return bits.bitfield;
  } catch {
    return undefined;
  }
}

function describeError(error: unknown): string {
  const e = error as { code?: unknown; status?: unknown; message?: unknown };
  const code = e?.code ?? e?.status;
  const message = typeof e?.message === 'string' ? e.message : String(error);
  return code != null ? `${code} ${message}` : message;
}

/**
 * The interaction is gone for good: expired (10062), answered elsewhere
 * (40060 - e.g. a second copy of the bot running on the same token), or
 * Discord's callback endpoint answered 5xx for it - which in practice is how
 * it reports an interaction that already timed out.
 */
export function isDeadInteractionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: unknown; status?: unknown; url?: unknown };
  if (e.code === 10062 || e.code === 40060 || e.code === 'InteractionAlreadyReplied') return true;
  const status = typeof e.status === 'number' ? e.status : 0;
  return status >= 500 && typeof e.url === 'string' && e.url.includes('/callback');
}

/** One line for the log: why the interaction could not be answered. */
export function explainDeadInteraction(error: unknown): string {
  const e = (error ?? {}) as { code?: unknown; status?: unknown };
  if (e.code === 10062) return '10062: wygasła - minęły 3 s, zanim bot odpowiedział';
  if (e.code === 40060 || e.code === 'InteractionAlreadyReplied') {
    return `${String(e.code)}: ktoś już na nią odpowiedział - czy na tym samym tokenie nie działa druga kopia bota (pm2 list, inny serwer)?`;
  }
  if (typeof e.status === 'number' && e.status >= 500) {
    return `${e.status}: Discord odrzucił odpowiedź - tak zwykle zgłasza interakcję, która już wygasła`;
  }
  return String(e.code ?? e.status ?? 'nieznany błąd');
}

/** True when it is too late to send a first answer to this interaction. */
export function isPastDeadline(interaction: { createdTimestamp: number }): boolean {
  return Date.now() - interaction.createdTimestamp >= INTERACTION_DEADLINE_MS;
}

export interface SlashGuard {
  /** Call once the command handler returned or threw. */
  done(): void;
}

export function guardSlashCommand(
  interaction: ChatInputCommandInteraction,
  options: {
    label: string;
    /** Defer privately (admin bot: every answer is private anyway). */
    ephemeralDefer?: boolean;
  },
): SlashGuard {
  const { label } = options;
  const name = interaction.commandName;
  const createdAt = interaction.createdTimestamp;
  const ageAtReceipt = Date.now() - createdAt;

  if (ageAtReceipt < CLOCK_SKEW_HINT_MS && !clockSkewReported) {
    clockSkewReported = true;
    console.warn(
      `⚠️  [${label}] Zegar serwera jest ~${Math.round(-ageAtReceipt / 1000)} s za zegarem Discorda `
      + '- czasy w logach [LAG] będą zaniżone. Sprawdź: timedatectl status (NTP powinien być "active").',
    );
  }

  const original = {
    reply: interaction.reply.bind(interaction),
    deferReply: interaction.deferReply.bind(interaction),
    showModal: interaction.showModal.bind(interaction),
    editReply: interaction.editReply.bind(interaction),
    fetchReply: interaction.fetchReply.bind(interaction),
    deleteReply: interaction.deleteReply.bind(interaction),
    followUp: interaction.followUp.bind(interaction),
  };

  /** Some first response (the command's or ours) is on its way. */
  let answering = false;
  let finished = false;
  let autoDefer: Promise<void> | null = null;
  /** The placeholder our deferReply() left is private. */
  let deferredEphemeral = !!options.ephemeralDefer;
  /** After a public auto-defer an ephemeral reply becomes a follow-up; later edits go there. */
  let redirectTo: string | null = null;
  let firstAnswer: FirstAnswer | null = null;

  const report = () => {
    const answer = firstAnswer;
    if (!answer) return;
    const reachedAge = answer.sentAge + answer.restMs;
    if (!answer.error && !ON_BEHALF.has(answer.via) && reachedAge < SLOW_ANSWER_MS) return;
    const ping = interaction.client.ws.ping;
    const network = describeRequests(findRequests(`/interactions/${interaction.id}/`, answer.sentAt), answer.sentAt);
    const clock = clockOffsetMs();
    const parts = [
      `dotarła do bota po ${Math.max(0, ageAtReceipt)} ms`,
      `odpowiedź (${answer.via}) wysłana po ${Math.max(0, answer.sentAge)} ms`,
      `Discord odpowiedział po ${answer.restMs} ms${network ? ` (${network})` : ''}`,
      `ping gatewaya ${ping >= 0 ? `${ping} ms` : '-'}`,
      recentGatewayNote(interaction.client),
      clock != null && Math.abs(clock) >= CLOCK_NOTE_MS
        ? `zegar serwera ${clock > 0 ? '+' : '-'}${(Math.abs(clock) / 1000).toFixed(1)} s względem Discorda`
        : '',
    ].filter(Boolean);
    // " → " marks an answer that failed; ownerAlerts sends those at once and
    // the merely slow ones in a daily summary.
    const outcome = answer.error ? ` → ${describeError(answer.error)}` : '';
    console.warn(`⏱️  [LAG] [${label}] /${name}: ${parts.join(' · ')}${outcome}`);
  };

  const track = async <T>(via: string, send: () => Promise<T>): Promise<T> => {
    const sentAt = Date.now();
    try {
      const result = await send();
      if (!firstAnswer) {
        firstAnswer = { via, sentAt, sentAge: sentAt - createdAt, restMs: Date.now() - sentAt };
        report();
      }
      return result;
    } catch (error) {
      if (!firstAnswer) {
        firstAnswer = { via, sentAt, sentAge: sentAt - createdAt, restMs: Date.now() - sentAt, error };
        report();
      }
      throw error;
    }
  };

  const replyAfterAutoDefer = async (replyOptions: unknown) => {
    if (typeof replyOptions === 'string') return original.editReply(replyOptions);
    if (!isPlainObject(replyOptions)) return original.editReply(replyOptions as any);

    if (hasEphemeralFlag(replyOptions) && !deferredEphemeral) {
      // A public "thinking..." placeholder cannot turn private: drop it and
      // answer with a private follow-up instead (errors, cooldowns...).
      await original.deleteReply().catch(() => {});
      const flags = new MessageFlagsBitField(replyOptions.flags ?? 0);
      flags.add(EPHEMERAL);
      const message = await original.followUp({ ...withoutReplyOnlyFields(replyOptions), flags: flags.bitfield } as any);
      redirectTo = message.id;
      return message;
    }

    const payload = withoutReplyOnlyFields(replyOptions);
    const flags = flagsWithout(payload, EPHEMERAL);
    if (flags === undefined) delete payload.flags;
    else payload.flags = flags;
    return original.editReply(payload as any);
  };

  /** Answer "thinking..." on the command's behalf; its reply() becomes an edit. */
  const deferOnBehalf = (via: string, ephemeral: boolean) => {
    answering = true;
    deferredEphemeral = ephemeral;
    autoDefer = track(via, () => original.deferReply(ephemeral ? { flags: EPHEMERAL } : {}))
      .then(() => undefined);
    // The command's own reply()/deferReply() awaits this and gets the error.
    autoDefer.catch(() => {});
    return autoDefer;
  };

  const timer = setTimeout(() => {
    if (finished || answering || interaction.deferred || interaction.replied) return;
    void deferOnBehalf(AUTO_DEFER, !!options.ephemeralDefer);
  }, Math.max(0, Math.min(AUTO_DEFER_MAX_WAIT_MS, AUTO_DEFER_AGE_MS - Math.max(0, ageAtReceipt))));

  const target = interaction as any;

  target.deferReply = async (deferOptions?: unknown) => {
    if (autoDefer) {
      await autoDefer;
      return undefined;
    }
    answering = true;
    return track('deferReply', () => original.deferReply(deferOptions as any));
  };

  target.reply = async (replyOptions: unknown) => {
    if (autoDefer) {
      await autoDefer;
      return replyAfterAutoDefer(replyOptions);
    }
    if (hasFiles(replyOptions) && Date.now() - createdAt >= UPLOAD_DEFER_AGE_MS) {
      // Too late to bet the deadline on an upload: placeholder first (as
      // private as the reply will be), then the image as its edit.
      const ephemeral = !!options.ephemeralDefer || hasEphemeralFlag(replyOptions as Payload);
      await deferOnBehalf(UPLOAD_DEFER, ephemeral);
      return replyAfterAutoDefer(replyOptions);
    }
    answering = true;
    return track('reply', () => original.reply(replyOptions as any));
  };

  target.showModal = async (modal: unknown, modalOptions?: unknown) => {
    if (autoDefer) {
      await autoDefer;
      throw new Error(`/${name}: okna (modala) nie da się pokazać po automatycznym deferReply`);
    }
    answering = true;
    return track('showModal', () => original.showModal(modal as any, modalOptions as any));
  };

  target.editReply = (editOptions: unknown) => {
    if (redirectTo) {
      if (typeof editOptions === 'string') return original.editReply({ content: editOptions, message: redirectTo });
      if (isPlainObject(editOptions) && !('message' in editOptions)) {
        return original.editReply({ ...editOptions, message: redirectTo } as any);
      }
    }
    return original.editReply(editOptions as any);
  };

  target.fetchReply = (message?: string) => original.fetchReply(message ?? redirectTo ?? undefined);
  target.deleteReply = (message?: unknown) => original.deleteReply((message ?? redirectTo ?? undefined) as any);

  return {
    done() {
      finished = true;
      clearTimeout(timer);
      if (answering || interaction.deferred || interaction.replied) return;
      // The handler returned without a word - say something rather than leave
      // the player with "The application did not respond".
      console.warn(`⚠️  [${label}] /${name} zakończyła się bez odpowiedzi - wysyłam graczowi komunikat o błędzie.`);
      answering = true;
      void track('fallback', () => original.reply({ content: FALLBACK_TEXT, flags: EPHEMERAL })).catch(() => {});
    },
  };
}
