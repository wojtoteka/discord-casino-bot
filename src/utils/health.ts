import { monitorEventLoopDelay } from 'perf_hooks';
import { promises as dns } from 'dns';
import type { Client } from 'discord.js';
import { clockOffsetMs, takeApiMinute } from './discordNet';

/**
 * Both bots share one Node process, so one event loop: while it is busy, no
 * interaction from either bot is even read. This monitor says so in the log
 * when it happens, together with the gateway ping and how fast discord.com
 * resolves - the three usual reasons for "The application did not respond"
 * on a machine that otherwise looks idle. It also reads the API probe of
 * discordNet.ts (a small request every 25 s) and the server clock as Discord
 * sees it.
 */

const WINDOW_MS = 60_000;
/** Longest acceptable event loop stall within a window. */
const STALL_WARN_MS = 300;
/** Gateway heartbeat round trip considered unhealthy. */
const PING_WARN_MS = 800;
/** A lookup this slow makes every fresh connection to Discord's API late. */
const DNS_WARN_MS = 300;
const DNS_CHECK_EVERY_MS = 10 * 60_000;
/** An API probe this slow (or failing) is worth a line: answers to players were late too. */
const API_SLOW_MS = 1_500;
/** Clock off by this much skews every interaction age (auto-defer, 3 s checks). */
const CLOCK_WARN_MS = 2_000;
const CLOCK_WARN_EVERY_MS = 6 * 60 * 60_000;

let clockWarnedAt = 0;

let started = false;

function mb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

async function checkDns(): Promise<void> {
  const startedAt = Date.now();
  try {
    await dns.lookup('discord.com');
  } catch (error) {
    const code = (error as { code?: string })?.code ?? String(error);
    console.warn(`🩺 [ZDROWIE] DNS: discord.com się nie rozwiązuje (${code}) - bot nie połączy się z API Discorda. Sprawdź /etc/resolv.conf.`);
    return;
  }
  const ms = Date.now() - startedAt;
  if (ms >= DNS_WARN_MS) {
    console.warn(
      `🩺 [ZDROWIE] DNS wolny: discord.com rozwiązany w ${ms} ms. Każde nowe połączenie z API Discorda `
      + 'tyle czeka, zanim bot w ogóle wyśle odpowiedź na komendę. Sprawdź /etc/resolv.conf (pierwszy serwer DNS).',
    );
  }
}

function checkApi(): void {
  const api = takeApiMinute();
  const worst = api.pings.length > 0 ? Math.max(...api.pings) : 0;
  if (worst < API_SLOW_MS && api.pingFailures.length === 0 && api.connectErrors === 0) return;

  const sorted = [...api.pings].sort((a, b) => a - b);
  const parts = [
    sorted.length > 0
      ? `najwolniejsza odpowiedź kontrolna ${worst} ms (mediana ${sorted[Math.floor(sorted.length / 2)]} ms z ${sorted.length})`
      : '',
    api.pingFailures.length > 0
      ? `nieudane zapytania kontrolne: ${api.pingFailures.length} (${[...new Set(api.pingFailures)].join(', ')})`
      : '',
    api.connectErrors > 0 ? `nieudane próby połączenia: ${api.connectErrors}` : '',
    `nowe połączenia: ${api.connections} na ${api.requests} zapytań`,
  ].filter(Boolean);
  console.warn(`🌐 [SIEĆ] API Discorda w ostatniej minucie: ${parts.join(' · ')} - odpowiedzi graczom też mogły się spóźniać.`);
}

function checkClock(): void {
  const offset = clockOffsetMs();
  if (offset == null || Math.abs(offset) < CLOCK_WARN_MS) return;
  if (Date.now() - clockWarnedAt < CLOCK_WARN_EVERY_MS) return;
  clockWarnedAt = Date.now();
  const seconds = (Math.abs(offset) / 1000).toFixed(1);
  const effect = offset > 0
    ? 'interakcje wyglądają na starsze, niż są: bot robi defer za wcześnie, a te "po terminie" pomija'
    : 'czasy w logach [LAG] są zaniżone';
  console.warn(
    `🩺 [ZDROWIE] Zegar serwera ${offset > 0 ? 'spieszy się' : 'spóźnia się'} o ~${seconds} s względem Discorda - ${effect}. `
    + 'Sprawdź: timedatectl status (NTP powinien być "active").',
  );
}

export function startHealthMonitor(clients: Array<{ label: string; client: Client }>): void {
  if (started) return;
  started = true;

  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();

  setInterval(() => {
    checkApi();
    checkClock();

    const maxMs = Math.round(loop.max / 1e6);
    const p99Ms = Math.round(loop.percentile(99) / 1e6);
    loop.reset();

    const pings = clients.map(({ label, client }) => ({ label, ping: client.ws.ping }));
    const worstPing = Math.max(...pings.map(p => p.ping));
    if (maxMs < STALL_WARN_MS && worstPing < PING_WARN_MS) return;

    const memory = process.memoryUsage();
    const parts = [
      `event loop najdłużej stał ${maxMs} ms (p99 ${p99Ms} ms)`,
      `ping gatewaya: ${pings.map(p => `${p.label} ${p.ping >= 0 ? `${p.ping} ms` : '-'}`).join(', ')}`,
      `pamięć ${mb(memory.rss)} (heap ${mb(memory.heapUsed)})`,
    ];
    const hint = maxMs >= STALL_WARN_MS
      ? ' - w tym czasie żaden z botów nie odbierał komend.'
      : ' - wolne połączenie z gatewayem Discorda (sieć serwera).';
    console.warn(`🩺 [ZDROWIE] Ostatnia minuta: ${parts.join(' · ')}${hint}`);
  }, WINDOW_MS).unref();

  void checkDns();
  setInterval(() => { void checkDns(); }, DNS_CHECK_EVERY_MS).unref();

  console.log(
    `🩺 [ZDROWIE] Monitor aktywny (Node ${process.version}): ostrzeżenia, gdy event loop stoi > ${STALL_WARN_MS} ms, `
    + `ping > ${PING_WARN_MS} ms, DNS > ${DNS_WARN_MS} ms, API Discorda > ${API_SLOW_MS} ms albo zegar rozjedzie się o > ${CLOCK_WARN_MS / 1000} s.`,
  );
}
