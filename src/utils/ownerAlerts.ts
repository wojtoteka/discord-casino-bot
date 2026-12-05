import { inspect } from 'util';
import { EmbedBuilder, escapeMarkdown, type Client } from 'discord.js';
import { BRAND, COLORS } from '../config/constants';
import { ADMIN_ID } from './adminShared';

/**
 * Problems reach the owner as a DM from the admin bot, not only `pm2 logs`.
 *
 * Every console.error in this code base is an error someone should look at;
 * on top of that a few console.warn lines mean a player was kept waiting
 * ([LAG], [ZDROWIE], an unanswered command). Both are captured here, grouped
 * by kind and sent as one message - ~15 s after the first one, then at most
 * once every 5 minutes - so an error storm is one DM with counts, not a
 * hundred. The full details stay in the pm2 log.
 *
 * Owner: ADMIN_USER_ID from .env (falls back to the admin ID in the code).
 * ADMIN_DM_ALERTS=off turns it off.
 */

/** console.warn lines that are worth a DM; everything else stays in the log only. */
const WARN_MARKERS = [
  '[LAG]',
  '[ZDROWIE]',
  'brak odpowiedzi',
  'bez odpowiedzi',
  'Nie udało się odpowiedzieć na interakcję',
  'Zegar serwera',
  'Timeout sprawdzania',
];

const GATHER_MS = 15_000;
const MIN_INTERVAL_MS = 5 * 60_000;
/** Distinct kinds kept between two DMs (the rest is only counted). */
const MAX_KINDS = 40;
const SHOWN_KINDS = 8;
const DETAIL_CHARS = 300;
const DESCRIPTION_CHARS = 3_900;

type Level = 'error' | 'warn';

interface Entry {
  level: Level;
  headline: string;
  detail: string;
  count: number;
  firstAt: number;
  lastAt: number;
}

let installed = false;
let client: Client | null = null;
let ownerId = ADMIN_ID;
let gatherMs = GATHER_MS;
let minIntervalMs = MIN_INTERVAL_MS;
const entries = new Map<string, Entry>();
let droppedKinds = 0;
let timer: NodeJS.Timeout | null = null;
let lastSentAt = 0;
let lastFailure = '';
/** Logs without going through the capture (our own messages never trigger a DM). */
let logWarn: (...args: unknown[]) => void = (...args) => console.warn(...args);

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (n === 1) return `${n} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} ${few}`;
  return `${n} ${many}`;
}

function isErrorLike(value: unknown): value is { name?: unknown; message?: unknown; stack?: unknown; code?: unknown; status?: unknown } {
  return value instanceof Error
    || (typeof value === 'object' && value !== null && 'message' in value && 'stack' in value);
}

/** First frame of our own code, with the path cut down to dist/... */
function ourFrame(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const frame = stack
    .split('\n')
    .map(line => line.trim())
    .find(line => line.startsWith('at ') && !line.includes('node_modules') && /[\\/](dist|src)[\\/]/.test(line));
  return frame?.replace(/[^\s(]*[\\/](?=(?:dist|src)[\\/])/, '');
}

function describe(args: unknown[]): { headline: string; detail: string } {
  const text = args.find((arg): arg is string => typeof arg === 'string');
  const error = args.find(isErrorLike);
  let headline = (text ?? '').trim().split('\n')[0].trim();
  let detail = '';

  if (error) {
    const message = typeof error.message === 'string' ? error.message : String(error);
    const code = error.code ?? error.status;
    const summary = code != null && !message.includes(String(code)) ? `[${String(code)}] ${message}` : message;
    detail = [summary.split('\n')[0], ourFrame(error.stack)].filter(Boolean).join('\n');
    if (!headline) headline = `${typeof error.name === 'string' ? error.name : 'Error'}: ${message}`;
  } else {
    detail = args
      .filter(arg => arg !== text)
      .map(arg => (typeof arg === 'string' ? arg : inspect(arg, { depth: 2, breakLength: Infinity })))
      .join(' ');
  }

  if (!headline) headline = detail || '(pusty komunikat)';
  return { headline: clip(headline, 250), detail: clip(detail.trim(), DETAIL_CHARS) };
}

/** Same kind of problem = same text once the numbers (ids, ms, counts) are blanked out. */
function kindKey(level: Level, headline: string, detail: string): string {
  const blank = (s: string) => s.replace(/\d+/g, '#');
  return `${level}|${blank(headline)}|${blank(detail.split('\n')[0] ?? '')}`;
}

function record(level: Level, args: unknown[]): void {
  if (args.length === 0) return;
  const { headline, detail } = describe(args);
  const key = kindKey(level, headline, detail);
  const now = Date.now();
  const entry = entries.get(key);
  if (entry) {
    entry.count++;
    entry.lastAt = now;
    entry.headline = headline; // keep the latest numbers
    if (detail) entry.detail = detail;
  } else if (entries.size >= MAX_KINDS) {
    droppedKinds++;
  } else {
    entries.set(key, { level, headline, detail, count: 1, firstAt: now, lastAt: now });
  }
  schedule();
}

function isAlertWarning(args: unknown[]): boolean {
  const text = args.find((arg): arg is string => typeof arg === 'string');
  return !!text && WARN_MARKERS.some(marker => text.includes(marker));
}

function schedule(): void {
  if (timer) return;
  const wait = Math.max(gatherMs, lastSentAt + minIntervalMs - Date.now());
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, wait);
  timer.unref?.();
}

function buildEmbed(batch: Entry[], dropped: number, header?: string): EmbedBuilder {
  const errors = batch.filter(e => e.level === 'error').reduce((n, e) => n + e.count, 0);
  const warnings = batch.filter(e => e.level === 'warn').reduce((n, e) => n + e.count, 0);
  const counts = [
    errors > 0 ? plural(errors, 'błąd', 'błędy', 'błędów') : '',
    warnings > 0 ? plural(warnings, 'ostrzeżenie', 'ostrzeżenia', 'ostrzeżeń') : '',
  ].filter(Boolean).join(', ');

  const lines: string[] = [];
  if (header) lines.push(header);
  if (batch.length > 0) {
    const from = Math.floor(Math.min(...batch.map(e => e.firstAt)) / 1000);
    const to = Math.floor(Math.max(...batch.map(e => e.lastAt)) / 1000);
    if (header) lines.push('');
    lines.push(from === to ? `O <t:${from}:T>:` : `Od <t:${from}:T> do <t:${to}:T>:`);

    const sorted = [...batch].sort((a, b) =>
      a.level === b.level ? b.count - a.count : a.level === 'error' ? -1 : 1);
    for (const entry of sorted.slice(0, SHOWN_KINDS)) {
      lines.push(`**${entry.count}×** ${escapeMarkdown(entry.headline)}`);
      for (const line of entry.detail.split('\n').filter(Boolean)) {
        lines.push(`> ${escapeMarkdown(line)}`);
      }
    }
    const hidden = Math.max(0, sorted.length - SHOWN_KINDS) + dropped;
    if (hidden > 0) {
      lines.push(`…i ${plural(hidden, 'inny rodzaj', 'inne rodzaje', 'innych rodzajów')} - pełna lista w \`pm2 logs casinobot\`.`);
    }
  }

  const title = batch.length === 0
    ? '🟢 Boty wystartowały'
    : `${errors > 0 ? '❌' : '⚠️'} RoyalCasino: ${counts}`;
  return new EmbedBuilder()
    .setColor(batch.length === 0 ? COLORS.success : errors > 0 ? COLORS.error : COLORS.warning)
    .setTitle(title)
    .setDescription(clip(lines.join('\n'), DESCRIPTION_CHARS))
    .setFooter({ text: `${BRAND.footerText} · kolejne zgłoszenie najwcześniej za ${Math.round(minIntervalMs / 60_000)} min` })
    .setTimestamp();
}

async function send(embed: EmbedBuilder): Promise<void> {
  if (!client) return;
  try {
    const owner = await client.users.fetch(ownerId);
    await owner.send({ embeds: [embed] });
    lastFailure = '';
  } catch (error) {
    const e = error as { code?: unknown; message?: unknown };
    const reason = e?.code === 50007
      ? 'Discord nie pozwala Admin Botowi do Ciebie napisać (50007) - musisz mieć z nim wspólny serwer i włączone wiadomości prywatne od członków tego serwera'
      : `${String(e?.code ?? '')} ${typeof e?.message === 'string' ? e.message : String(error)}`.trim();
    // Once per distinct reason - a closed DM must not fill the log every 5 minutes.
    if (reason !== lastFailure) {
      lastFailure = reason;
      logWarn(`🔕 [ALERTY] Nie udało się wysłać DM do admina (${ownerId}): ${reason}.`);
    }
  }
}

async function flush(header?: string): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!client) {
    // Admin bot not up yet (errors during startup): try again shortly.
    if (entries.size > 0) schedule();
    return;
  }
  const batch = [...entries.values()];
  const dropped = droppedKinds;
  entries.clear();
  droppedKinds = 0;
  if (batch.length === 0 && !header) return;
  lastSentAt = Date.now();
  await send(buildEmbed(batch, dropped, header));
}

function resolveOwnerId(): string {
  const fromEnv = (process.env.ADMIN_USER_ID ?? '').trim();
  if (/^\d{17,20}$/.test(fromEnv)) return fromEnv;
  if (fromEnv) {
    logWarn(`🔕 [ALERTY] ADMIN_USER_ID w .env ("${fromEnv}") nie wygląda na ID Discorda - DM-y pójdą do ${ADMIN_ID}.`);
  }
  return ADMIN_ID;
}

/**
 * Start capturing errors. Call as early as possible - errors logged before
 * the admin bot is online wait and go out with the first DM.
 */
export function installOwnerAlerts(options: { gatherMs?: number; minIntervalMs?: number } = {}): void {
  if (installed) return;
  if (/^(0|off|false|no|nie)$/i.test((process.env.ADMIN_DM_ALERTS ?? '').trim())) {
    console.log('🔕 [ALERTY] Powiadomienia DM do admina wyłączone (ADMIN_DM_ALERTS).');
    return;
  }
  installed = true;
  gatherMs = options.gatherMs ?? GATHER_MS;
  minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;

  const previousError = console.error;
  const previousWarn = console.warn;
  logWarn = (...args) => previousWarn.apply(console, args);
  ownerId = resolveOwnerId();

  console.error = (...args: unknown[]) => {
    previousError.apply(console, args);
    try {
      record('error', args);
    } catch {
      // A broken alert must never break logging.
    }
  };
  console.warn = (...args: unknown[]) => {
    previousWarn.apply(console, args);
    try {
      if (isAlertWarning(args)) record('warn', args);
    } catch {
      // As above.
    }
  };
}

/** The admin bot is online: say so, with anything that went wrong while starting. */
export function startOwnerAlerts(adminClient: Client): void {
  if (!installed) return;
  client = adminClient;
  const memory = Math.round(process.memoryUsage().rss / 1024 / 1024);
  const header = [
    `🟢 **RoyalCasino i Admin Bot działają** (Node ${process.version}, ${memory} MB).`,
    'Jeśli nie restartowałeś ich sam, proces padł i PM2 go podniósł - przyczyna będzie w `pm2 logs casinobot --lines 200`.',
  ].join('\n');
  void flush(header);
  console.log(`🔔 [ALERTY] Błędy i lagi komend będą wysyłane DM-em przez Admin Bota do ${ownerId}.`);
}
