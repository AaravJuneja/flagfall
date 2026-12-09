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
    return env.ASSETS.fetch(request);
  },
};

const SESSE = "https://analysis.sesse.net";
const SESSE_MAIN = "/analysis.pl";
const SESSE_FEED = /^\/(?:[\w-]+\/)*[\w-]+\.(?:pl|json)$/;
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

// Cache the shared feeds at the edge and relay only what the viewer uses.
async function sesseReport(path, ttl, origin, ctx) {
  const key = new Request(`${origin}/sesse-cache/v2${path}`);
  const cached = await caches.default.match(key);
  if (cached) return cached;

  let upstream;
  try {
    upstream = await fetch(SESSE + path, {
      headers: { "User-Agent": "Flagfall (+https://github.com/AaravJuneja/flagfall)" },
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
      data = await upstream.json();
    } catch {
      return new Response(null, { status: 502 });
    }
    const body = {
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
    response = Response.json(body, { headers: { "Cache-Control": `public, max-age=${ttl}` } });
  } else {
    await upstream.body?.cancel();
    return new Response(null, { status: 502 });
  }
  ctx.waitUntil(caches.default.put(key, response.clone()));
  return response;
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
      await this.ctx.storage.put("latest", update);
      this.update = update;
      const frame = this.frame(games.filter((game) => previous.get(game.id) !== JSON.stringify(game)));
      for (const socket of this.ctx.getWebSockets()) {
        if (socket.readyState === WebSocket.OPEN) socket.send(frame);
      }
      return new Response(null, { status: 204 });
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
