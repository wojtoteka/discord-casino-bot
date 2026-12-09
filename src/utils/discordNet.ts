import { subscribe } from 'diagnostics_channel';
import { lookup as dnsLookup } from 'dns';
import { performance } from 'perf_hooks';
import { Agent, buildConnector } from 'undici';
import { Events, Routes, type Client } from 'discord.js';

/**
 * The network between this server and Discord's API.
 *
 * 1. One shared, long-lived connection. discord.js sends its HTTP requests
 *    through undici's default agent, which closes a connection after 4 s of
 *    silence. With a few commands an hour that means nearly every answer to a
 *    player starts with a DNS lookup, a TCP handshake and a TLS handshake -
 *    three extra round trips, and a lost packet during the handshake costs a
 *    full second or three. Here both bots share one agent that keeps
 *    connections open for a minute, and two tiny requests every 25 s keep the
 *    connections a command uses open for good, so its answer goes out on a
 *    ready connection.
 *
 * 2. Where the time went. Every request to discord.com is timed through
 *    undici's diagnostics channels: was the connection new (and how long DNS
 *    and the handshakes took) or already open, and how long Discord took to
 *    answer once the request was out. A [LAG] report quotes this for the
 *    request that answered the interaction, so a slow answer says whether
 *    the server's network or Discord was slow.
 *
 * 3. The gateway and the clock. Reconnects and resumes of the gateway
 *    connection are remembered (an interaction that arrives late right after
 *    one is explained by it), and the clock is compared with the Date header
 *    of Discord's answers - a server clock that runs ahead makes every
 *    interaction look old on arrival.
 */

/** Idle connections stay open this long on our side (undici's default is 4 s). */
const KEEP_ALIVE_MS = 60_000;
/** Upper bound if Discord ever announces its own keep-alive timeout. */
const KEEP_ALIVE_MAX_MS = 10 * 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** Interval of the request that keeps one connection open (well under KEEP_ALIVE_MS). */
const WARM_EVERY_MS = 25_000;
/**
 * A probe without an answer by then is cut off. Aborting a request in flight
 * destroys its socket, so a connection that died silently (network reset,
 * no RST) is replaced here rather than under a player's answer.
 */
const WARM_TIMEOUT_MS = 5_000;
/** Requests remembered for [LAG] reports - a few minutes' worth. */
const RECENT_LIMIT = 300;
/** Date headers kept for the clock estimate. */
const CLOCK_SAMPLES = 15;
/** Gateway events mentioned in a [LAG] report for this long. */
const GATEWAY_NOTE_MS = 60_000;

let trackedOrigin = /^https:\/\/(?:[a-z0-9-]+\.)*discord\.com(?::\d+)?\/?$/i;

/* ------------------------------------------------------------------------ */
/* Connections                                                              */
/* ------------------------------------------------------------------------ */

interface SocketInfo {
  /** DNS + TCP + TLS, until the socket was ready for the first request. */
  connectMs: number;
  dnsMs?: number;
  /** Addresses tried before one answered (IPv6 first, then IPv4...). */
  attempts: number;
  /** Requests sent on this socket so far. */
  requests: number;
}

const socketInfo = new WeakMap<object, SocketInfo>();
/** The connection being opened right now (the lookup runs synchronously inside it). */
let connecting: SocketInfo | null = null;

function timedLookup(hostname: string, options: any, callback: (...args: any[]) => void): void {
  const info = connecting;
  const startedAt = performance.now();
  dnsLookup(hostname, options, (error: any, address: any, family: any) => {
    if (info) info.dnsMs = Math.round(performance.now() - startedAt);
    callback(error, address, family);
  });
}

type ConnectOptions = Record<string, unknown>;

function timedConnector(extra: ConnectOptions = {}): buildConnector.connector {
  const base = buildConnector({ timeout: CONNECT_TIMEOUT_MS, ...extra, lookup: timedLookup } as buildConnector.BuildOptions);
  return (options, callback) => {
    const info: SocketInfo = { connectMs: 0, attempts: 1, requests: 0 };
    const startedAt = performance.now();
    connecting = info;
    try {
      base(options, ((error: Error | null, socket: any) => {
        info.connectMs = Math.round(performance.now() - startedAt);
        if (socket) {
          const tried = socket.autoSelectFamilyAttemptedAddresses;
          if (Array.isArray(tried) && tried.length > 0) info.attempts = tried.length;
          socketInfo.set(socket, info);
          minute.connections++;
        } else {
          minute.connectErrors++;
        }
        (callback as any)(error, socket);
      }) as buildConnector.Callback);
    } finally {
      connecting = null;
    }
  };
}

let sharedAgent: Agent | null = null;

/** The agent both bots send their API requests through. */
export function createDiscordAgent(connect: ConnectOptions = {}, keepAliveMs = KEEP_ALIVE_MS): Agent {
  return new Agent({
    keepAliveTimeout: keepAliveMs,
    keepAliveMaxTimeout: KEEP_ALIVE_MAX_MS,
    connect: timedConnector(connect),
  });
}

/** Send this client's API requests through the shared, long-lived connections. */
export function useSharedDiscordAgent(client: Client): void {
  sharedAgent ??= createDiscordAgent();
  client.rest.setAgent(sharedAgent);
}

/* ------------------------------------------------------------------------ */
/* Requests                                                                 */
/* ------------------------------------------------------------------------ */

export interface RequestTiming {
  method: string;
  path: string;
  /** Date.now() when undici got the request from discord.js. */
  createdAt: number;
  /** Headers written to the socket - connection ready. */
  headersSentAt?: number;
  /** Body handed to the socket. */
  bodySentAt?: number;
  /** Status line and headers of Discord's answer arrived. */
  responseAt?: number;
  status?: number;
  error?: string;
  /** Opened for this request (true), already open (false), unknown (undefined). */
  newConnection?: boolean;
  connectMs?: number;
  dnsMs?: number;
  addressesTried?: number;
}

const timings = new WeakMap<object, RequestTiming>();
const recent: RequestTiming[] = [];
const clockSamples: number[] = [];

/** Counters for the health monitor, reset every time it reads them. */
const minute = {
  requests: 0,
  connections: 0,
  connectErrors: 0,
  pings: [] as number[],
  pingFailures: [] as string[],
};

function isTracked(origin: unknown): boolean {
  return origin != null && trackedOrigin.test(String(origin));
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!Array.isArray(headers)) return undefined;
  for (let i = 0; i + 1 < headers.length; i += 2) {
    if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
  }
  return undefined;
}

function noteServerDate(headers: unknown): void {
  const value = headerValue(headers, 'date');
  if (!value) return;
  const server = Date.parse(value);
  if (Number.isNaN(server)) return;
  clockSamples.push(Date.now() - server);
  if (clockSamples.length > CLOCK_SAMPLES) clockSamples.shift();
}

let watching = false;

function watchRequests(): void {
  if (watching) return;
  watching = true;

  subscribe('undici:request:create', (message: any) => {
    const request = message?.request;
    if (!request || !isTracked(request.origin)) return;
    const timing: RequestTiming = {
      method: String(request.method ?? ''),
      path: String(request.path ?? ''),
      createdAt: Date.now(),
    };
    timings.set(request, timing);
    recent.push(timing);
    if (recent.length > RECENT_LIMIT) recent.shift();
    minute.requests++;
  });

  subscribe('undici:client:sendHeaders', (message: any) => {
    const timing = timings.get(message?.request);
    if (!timing) return;
    timing.headersSentAt = Date.now();
    const info = message?.socket ? socketInfo.get(message.socket) : undefined;
    if (!info) return;
    timing.newConnection = info.requests === 0;
    if (timing.newConnection) {
      timing.connectMs = info.connectMs;
      timing.dnsMs = info.dnsMs;
      timing.addressesTried = info.attempts;
    }
    info.requests++;
  });

  subscribe('undici:request:bodySent', (message: any) => {
    const timing = timings.get(message?.request);
    if (timing) timing.bodySentAt = Date.now();
  });

  subscribe('undici:request:headers', (message: any) => {
    const timing = timings.get(message?.request);
    if (!timing) return;
    timing.responseAt = Date.now();
    timing.status = message?.response?.statusCode;
    noteServerDate(message?.response?.headers);
  });

  subscribe('undici:request:error', (message: any) => {
    const timing = timings.get(message?.request);
    if (!timing) return;
    const error = message?.error as { code?: unknown; message?: unknown } | undefined;
    timing.error = String(error?.code ?? error?.message ?? 'błąd');
  });
}

watchRequests();

/**
 * The requests discord.js made for one call: those whose path contains
 * `pathPart`, created at or after `since` (Date.now()).
 */
export function findRequests(pathPart: string, since: number): RequestTiming[] {
  return recent.filter(t => t.createdAt >= since - 5 && t.path.includes(pathPart));
}

/**
 * "nowe połączenie 1830 ms, w tym DNS 4 ms; odpowiedź 470 ms po wysłaniu" -
 * where one call to Discord spent its time. `startedAt` is when our code
 * called discord.js; empty when nothing was recorded.
 */
export function describeRequests(requests: RequestTiming[], startedAt: number): string {
  if (requests.length === 0) return '';
  const last = requests[requests.length - 1];
  const parts: string[] = [];
  if (requests.length > 1) parts.push(`${requests.length} ${requests.length < 5 ? 'próby' : 'prób'}`);

  const queued = requests[0].createdAt - startedAt;
  if (queued >= 100) parts.push(`czekała w discord.js ${queued} ms`);

  if (last.newConnection === true) {
    const details = [
      last.dnsMs != null && last.dnsMs >= 20 ? `w tym DNS ${last.dnsMs} ms` : '',
      (last.addressesTried ?? 1) > 1 ? `próbowano ${last.addressesTried} adresów (IPv6?)` : '',
    ].filter(Boolean);
    parts.push(`nowe połączenie ${last.connectMs ?? '?'} ms${details.length ? `, ${details.join(', ')}` : ''}`);
  } else if (last.newConnection === false) {
    parts.push('połączenie było już otwarte');
    if (last.headersSentAt != null && last.headersSentAt - last.createdAt >= 100) {
      parts.push(`czekała na wolne połączenie ${last.headersSentAt - last.createdAt} ms`);
    }
  }

  const sentAt = last.bodySentAt ?? last.headersSentAt;
  if (last.responseAt != null && sentAt != null) {
    parts.push(`odpowiedź ${last.responseAt - sentAt} ms po wysłaniu`);
  } else if (last.error) {
    parts.push(`błąd sieci: ${last.error}`);
  } else if (sentAt == null) {
    parts.push('nie zdążyła wyjść z serwera');
  }
  return parts.join('; ');
}

/* ------------------------------------------------------------------------ */
/* Clock                                                                    */
/* ------------------------------------------------------------------------ */

/**
 * How far this server's clock is ahead of Discord's (negative: behind), from
 * the Date headers of recent answers; null until there are enough of them.
 * The header has whole seconds, so this is good to about half a second.
 */
export function clockOffsetMs(): number | null {
  if (clockSamples.length < 5) return null;
  const sorted = [...clockSamples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  // The header drops the milliseconds: on average the true time was 500 ms later.
  return median - 500;
}

/* ------------------------------------------------------------------------ */
/* Keeping a connection open                                                */
/* ------------------------------------------------------------------------ */

let warming = false;

/** One GET /gateway, timed for the health monitor. */
async function probeOnce(rest: Pick<Client['rest'], 'get'>, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  try {
    await rest.get(Routes.gateway(), { auth: false, signal: AbortSignal.timeout(timeoutMs) });
    minute.pings.push(Date.now() - startedAt);
    return true;
  } catch (error) {
    const e = error as { name?: unknown; code?: unknown; status?: unknown; message?: unknown };
    minute.pingFailures.push(
      e?.name === 'AbortError' || e?.name === 'TimeoutError'
        ? `brak odpowiedzi w ${Math.round(timeoutMs / 1000)} s`
        : String(e?.code ?? e?.status ?? e?.message ?? error),
    );
    return false;
  }
}

/**
 * Two probes back to back. A request sent the moment the previous answer
 * arrived (deferReply, then editReply at once) finds that connection still
 * marked busy for an instant and goes out on a second one; the second probe
 * lands there in the same way, so both stay open.
 */
export async function probeApi(client: { rest: Pick<Client['rest'], 'get'> }, timeoutMs = WARM_TIMEOUT_MS): Promise<void> {
  if (await probeOnce(client.rest, timeoutMs)) await probeOnce(client.rest, timeoutMs);
}

/**
 * Small requests (GET /gateway) every 25 s, so connections to the API stay
 * open and the next answer to a player does not have to open one. The bots
 * share the agent, so one client's requests keep them open for both. The
 * round trips double as a probe of the API's speed for the health monitor.
 */
export function startDiscordWarmup(client: { rest: Pick<Client['rest'], 'get'> }, everyMs = WARM_EVERY_MS, timeoutMs = WARM_TIMEOUT_MS): void {
  if (warming) return;
  warming = true;
  void probeApi(client, timeoutMs);
  setInterval(() => { void probeApi(client, timeoutMs); }, everyMs).unref();
}

export interface ApiMinute {
  requests: number;
  connections: number;
  connectErrors: number;
  pings: number[];
  pingFailures: string[];
}

/** What happened on the API connection since the last call (health monitor, once a minute). */
export function takeApiMinute(): ApiMinute {
  const snapshot: ApiMinute = {
    requests: minute.requests,
    connections: minute.connections,
    connectErrors: minute.connectErrors,
    pings: minute.pings,
    pingFailures: minute.pingFailures,
  };
  minute.requests = 0;
  minute.connections = 0;
  minute.connectErrors = 0;
  minute.pings = [];
  minute.pingFailures = [];
  return snapshot;
}

/* ------------------------------------------------------------------------ */
/* Gateway                                                                  */
/* ------------------------------------------------------------------------ */

interface GatewayEvent {
  at: number;
  what: string;
}

const gatewayEvents = new WeakMap<Client, GatewayEvent>();

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/**
 * Log reconnects and resumes of a client's gateway connection, and remember
 * the last one for [LAG] reports. Discord asks bots to reconnect every few
 * hours; that is normal and only logged, never sent as an alert.
 */
export function watchGateway(client: Client, label: string): void {
  let downSince = 0;
  let ready = false;
  const note = (what: string) => gatewayEvents.set(client, { at: Date.now(), what });

  client.on(Events.ShardDisconnect, (event, shardId) => {
    downSince ||= Date.now();
    note('rozłączył się');
    console.log(`🔌 [GATEWAY] [${label}] Shard ${shardId}: rozłączony (kod ${event?.code ?? '?'}) - łączę ponownie.`);
  });
  client.on(Events.ShardReconnecting, shardId => {
    downSince ||= Date.now();
    note('łączył się ponownie');
    console.log(`🔌 [GATEWAY] [${label}] Shard ${shardId}: ponowne łączenie z Discordem...`);
  });
  client.on(Events.ShardResume, (shardId, replayed) => {
    const took = downSince ? ` po ${seconds(Date.now() - downSince)}` : '';
    downSince = 0;
    note(`wznowił połączenie${took}`);
    console.log(`🔌 [GATEWAY] [${label}] Shard ${shardId}: połączenie wznowione${took} (${replayed} zaległych zdarzeń).`);
  });
  client.on(Events.ShardReady, shardId => {
    if (!ready) {
      ready = true;
      return;
    }
    const took = downSince ? ` po ${seconds(Date.now() - downSince)}` : '';
    downSince = 0;
    note(`połączył się od nowa${took} (bez wznowienia sesji)`);
    console.log(`🔌 [GATEWAY] [${label}] Shard ${shardId}: nowa sesja${took} - zdarzenia z przerwy przepadły.`);
  });
}

/** "gateway 12 s temu wznowił połączenie po 2.1 s" when that happened in the last minute. */
export function recentGatewayNote(client: Client): string {
  const event = gatewayEvents.get(client);
  if (!event) return '';
  const ago = Date.now() - event.at;
  return ago <= GATEWAY_NOTE_MS ? `gateway ${seconds(ago)} temu ${event.what}` : '';
}

/** Tests only: time requests to another origin (a local server). */
export function trackOriginForTests(origin: RegExp): void {
  trackedOrigin = origin;
}
