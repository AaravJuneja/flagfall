import { DurableObject } from "cloudflare:workers";
export { AnalysisSession } from "./analysis-session.js";

const PUBLISH_TIMEOUT = 75_000;
const encoder = new TextEncoder();
const paused = { state: "publisher_offline", message: "Waiting for the local engine" };

function publisherAuthorized(request, env) {
  const received = encoder.encode(request.headers.get("Authorization") ?? "");
  const expected = encoder.encode(`Bearer ${env.PUBLISH_TOKEN}`);
  return env.PUBLISH_TOKEN && received.length === expected.length && crypto.subtle.timingSafeEqual(received, expected);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/publish") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      if (!publisherAuthorized(request, env)) return new Response(null, { status: 401 });
      return env.FEED.getByName("broadcast").fetch(request);
    }
    if (url.pathname === "/analysis/position" || url.pathname === "/analysis/engine") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
      const engine = url.pathname === "/analysis/engine";
      const [protocol, boardSession] = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(/,\s*/);
      const session = engine ? request.headers.get("X-Flagfall-Session") : protocol === "flagfall" ? boardSession : null;
      if (!/^[A-Za-z0-9_-]{32}$/.test(session ?? "") || (engine && !publisherAuthorized(request, env))) {
        return new Response(null, { status: 401 });
      }
      return env.ANALYSIS.getByName(session).fetch(request);
    }
    if (url.pathname === "/events") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
      return env.FEED.getByName("broadcast").fetch(request);
    }
    if (url.pathname === "/sesse") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return sesse(url, ctx);
    }
    if (url.pathname === "/sesse/live") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
      const path = url.searchParams.get("board") ?? SESSE_MAIN;
      if (!SESSE_FEED.test(path)) return new Response(null, { status: 400 });
      if (path !== SESSE_MAIN) {
        const main = await sesseReport(SESSE_MAIN, 15, url.origin, ctx);
        if (!main.ok) return main;
        if (!(await main.json()).boards.some((board) => board.path === path)) return new Response(null, { status: 404 });
      }
      return env.SESSE_LIVE.getByName(path).fetch(new Request(`${SESSE}${path}`, request));
    }
    return env.ASSETS.fetch(request);
  },
};

const SESSE = "https://analysis.sesse.net";
const SESSE_MAIN = "/analysis.pl";
const SESSE_FEED = /^\/(?:[\w-]+\/)*[\w-]+\.(?:pl|json)$/;
const SESSE_HEADERS = { "User-Agent": "Flagfall (+https://github.com/AaravJuneja/flagfall)" };
const FEN = /^[1-8pnbrqkPNBRQK/]{15,71} [wb] (?:-|[KQkqA-Ha-h]{1,4}) (?:-|[a-h][36]) \d{1,3} \d{1,4}$/;

async function sesse(url, ctx) {
  const ply = url.searchParams.get("ply");
  const fen = url.searchParams.get("fen");
  const board = url.searchParams.get("board");
  if (board !== null && !SESSE_FEED.test(board)) return new Response(null, { status: 400 });
  if (ply !== null || fen !== null) {
    if (board !== null || !/^\d{1,4}$/.test(ply ?? "") || !FEN.test(fen ?? "")) return new Response(null, { status: 400 });
    const path = `/history/move${Number(ply)}-${fen.replaceAll(" ", "_").replaceAll("/", "-")}.json`;
    return sesseReport(path, 600, url.origin, ctx);
  }
  const main = await sesseReport(SESSE_MAIN, 15, url.origin, ctx);
  if (!main.ok || board === null) return main;
  // A secondary feed must be advertised by Sesse's main feed.
  const { boards } = await main.json();
  if (!boards.some(({ path }) => path === board)) return new Response(null, { status: 404 });
  return sesseReport(board, 15, url.origin, ctx);
}

function sesseBoards(games) {
  return (Array.isArray(games) ? games : []).flatMap((game) => {
    const { url, name } = game ?? {};
    const resource = typeof url === "string" && URL.parse(url, SESSE);
    const [white, black] = typeof name === "string" ? name.split("–") : [];
    if (resource?.origin !== SESSE || resource.search || resource.hash || !white || !black ||
        resource.pathname === SESSE_MAIN || !SESSE_FEED.test(resource.pathname)) return [];
    return [{ path: resource.pathname, white, black }];
  });
}

function sesseBody(data, path) {
  return {
    fen: data.position?.fen ?? null,
    starting_fen: data.position?.start_fen ?? null,
    white: data.position?.player_w ?? null,
    black: data.position?.player_b ?? null,
    moves: data.position?.history ?? null,
    boards: path === SESSE_MAIN ? sesseBoards(data.games) : [],
    depth: Number(data.depth) || null,
    score: data.score ?? null,
    pv: data.pv ?? [],
    lines: Object.values(data.refutation_lines ?? {}).map(({ depth, score, pv }) => ({ depth: Number(depth) || null, score, pv })),
    engine: data.engine?.name ?? null,
  };
}

// Cache the shared feeds at the edge and relay only what the viewer uses.
async function sesseReport(path, ttl, origin, ctx) {
  const key = new Request(`${origin}/sesse-cache/v2${path}`);
  const cached = await caches.default.match(key);
  if (cached) return cached;

  let upstream;
  try {
    upstream = await fetch(SESSE + path, {
      headers: SESSE_HEADERS,
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
    });
  } catch {
    return new Response(null, { status: 502 });
  }
  let response;
  if (upstream.status === 404) {
    await upstream.body?.cancel();
    response = new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=60" } });
  } else if (upstream.status === 429) {
    await upstream.body?.cancel();
    return new Response(null, { status: 429, headers: { "Retry-After": upstream.headers.get("Retry-After") ?? "60" } });
  } else if (upstream.ok) {
    let data;
    try {
      data = sesseBody(await upstream.json(), path);
    } catch {
      return new Response(null, { status: 502 });
    }
    response = Response.json(data, { headers: { "Cache-Control": `public, max-age=${ttl}` } });
  } else {
    await upstream.body?.cancel();
    return new Response(null, { status: 502 });
  }
  ctx.waitUntil(caches.default.put(key, response.clone()));
  return response;
}

// Sesse sends ordered JSON deltas against X-RGLM, or a full report if its base is gone.
function applySesseDelta(previous, delta) {
  let report = structuredClone(previous);
  for (const [keys, value] of delta) {
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "number" &&
        (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key)))) throw new Error("Invalid Sesse delta");
    if (!keys.length) {
      report = value;
      continue;
    }
    let target = report;
    for (const key of keys.slice(0, -1)) {
      if (!Object.hasOwn(target, key)) throw new Error("Sesse delta base is missing");
      target = target[key];
    }
    const key = keys.at(-1);
    if (value !== undefined) target[key] = value;
    else if (Array.isArray(target)) target.splice(key, 1);
    else delete target[key];
  }
  return report;
}

export class SesseLive extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  fetch(request) {
    const path = new URL(request.url).pathname;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    if (this.update) server.send(this.update);
    if (!this.watch || this.watch.signal.aborted) {
      const watch = new AbortController();
      this.watch = watch;
      this.ctx.waitUntil(this.follow(path, watch).finally(() => {
        if (this.watch === watch) this.watch = null;
      }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketClose(socket) {
    if (!this.ctx.getWebSockets().some((peer) => peer !== socket && peer.readyState === WebSocket.OPEN)) this.watch?.abort();
  }

  async follow(path, watch) {
    while (!watch.signal.aborted) {
      const previous = this.update;
      // A new viewer joining this feed shares this upstream loop.
      const status = this.retryAt > Date.now() ? 429 : await this.poll(path, watch.signal);
      if (watch.signal.aborted) return;
      if (status !== 200 && status !== 204) {
        for (const socket of this.ctx.getWebSockets()) {
          if (socket.readyState !== WebSocket.OPEN) continue;
          if (status === 429) socket.send(JSON.stringify({ retryAt: this.retryAt }));
          socket.close(1013, "Sesse unavailable");
        }
        return;
      }
      if (previous === this.update) continue;
      for (const socket of this.ctx.getWebSockets()) {
        if (socket.readyState === WebSocket.OPEN) socket.send(this.update);
      }
    }
  }

  async poll(path, signal) {
    const delay = (this.polledAt ?? 0) + 500 - Date.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (signal.aborted) return 204;
    this.polledAt = Date.now();
    const version = this.resyncAt > Date.now() ? this.version : null;
    const url = new URL(path, SESSE);
    if (version) url.searchParams.set("ims", version);
    const timeout = AbortSignal.timeout(version ? 55_000 : 8_000);
    try {
      const response = await fetch(url, { headers: SESSE_HEADERS, signal: AbortSignal.any([signal, timeout]), redirect: "manual" });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) {
          const retry = response.headers.get("Retry-After");
          const delay = /^\d+$/.test(retry ?? "") ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
          this.retryAt = Date.now() + Math.max(60_000, delay || 0);
          return 429;
        }
        return 502;
      }
      const revision = response.headers.get("X-RGLM");
      const data = await response.json();
      if (signal.aborted) return 204;
      if (!/^\d{1,16}$/.test(revision ?? "")) throw new Error("Sesse version missing");
      const report = Array.isArray(data) ? applySesseDelta(this.report, data) : data;
      const body = sesseBody(report, path);
      const key = JSON.stringify([body.white, body.black, body.starting_fen, body.moves, body.fen, body.depth, Boolean(body.pv.length), body.boards]);
      if (this.key !== key) this.update = JSON.stringify({ report: body });
      this.key = key;
      this.report = report;
      this.version = revision;
      if (!version) this.resyncAt = Date.now() + 5 * 60_000;
      return 200;
    } catch {
      if (signal.aborted || (timeout.aborted && version)) return 204;
      this.resyncAt = 0;
      return 502;
    }
  }
}

export class Feed extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.update = await ctx.storage.get("latest");
    });
  }

  async fetch(request) {
    if (request.method === "POST") {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return new Response(null, { status: 400 });
      }
      if (typeof payload?.status?.state !== "string" || typeof payload.status.message !== "string" ||
          !Array.isArray(payload.games) || payload.games.some((game) => typeof game?.id !== "string")) {
        return new Response(null, { status: 400 });
      }
      const starting = payload.games.length === 0 && payload.status.state !== "offline";
      const games = starting ? (this.update?.games ?? []).map((game) => (
        ["searching", "restoring"].includes(game.analysis_state) ? { ...game, analysis_state: "paused" } : game
      )) : payload.games;
      const { threads, hash_mib } = payload.engine ?? {};
      const engine = [threads, hash_mib].every((number) => Number.isSafeInteger(number) && number > 0)
        ? { threads, hash_mib } : null;
      const update = { status: payload.status, games, engine, received: Date.now() };
      const previous = new Map((this.update?.games ?? []).map((game) => [game.id, JSON.stringify(game)]));
      const storageStarted = Date.now();
      await this.ctx.storage.put("latest", update);
      const storageTime = Date.now() - storageStarted;
      this.update = update;
      const frame = this.frame(games.filter((game) => previous.get(game.id) !== JSON.stringify(game)));
      for (const socket of this.ctx.getWebSockets()) {
        if (socket.readyState === WebSocket.OPEN) socket.send(frame);
      }
      return new Response(null, { status: 204, headers: { "Server-Timing": `feed-storage;dur=${storageTime}` } });
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(this.frame(this.update?.games ?? []));
    return new Response(null, { status: 101, webSocket: client });
  }

  frame(games) {
    const expiresIn = Math.max(0, (this.update?.received ?? 0) + PUBLISH_TIMEOUT - Date.now());
    return JSON.stringify({ expiresIn, status: expiresIn > 0 ? this.update.status : paused,
      engine: expiresIn > 0 ? this.update.engine : null, games, ids: (this.update?.games ?? []).map((game) => game.id) });
  }
}
