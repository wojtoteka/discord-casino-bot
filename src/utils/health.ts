import { monitorEventLoopDelay } from 'perf_hooks';
import { promises as dns } from 'dns';
import type { Client } from 'discord.js';

/**
 * Both bots share one Node process, so one event loop: while it is busy, no
 * interaction from either bot is even read. This monitor says so in the log
 * when it happens, together with the gateway ping and how fast discord.com
 * resolves - the three usual reasons for "The application did not respond"
 * on a machine that otherwise looks idle.
 */

const WINDOW_MS = 60_000;
/** Longest acceptable event loop stall within a window. */
const STALL_WARN_MS = 300;
/** Gateway heartbeat round trip considered unhealthy. */
const PING_WARN_MS = 800;
/** A lookup this slow makes every fresh connection to Discord's API late. */
const DNS_WARN_MS = 300;
const DNS_CHECK_EVERY_MS = 10 * 60_000;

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

export function startHealthMonitor(clients: Array<{ label: string; client: Client }>): void {
  if (started) return;
  started = true;

  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();

  setInterval(() => {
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

  console.log(`🩺 [ZDROWIE] Monitor aktywny (Node ${process.version}): ostrzeżenia, gdy event loop stoi > ${STALL_WARN_MS} ms, ping > ${PING_WARN_MS} ms albo DNS > ${DNS_WARN_MS} ms.`);
}
