import { DurableObject } from "cloudflare:workers";

const PUBLISH_TIMEOUT = 75_000;
const encoder = new TextEncoder();
const paused = { state: "publisher_offline", message: "Waiting for the local engine" };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/publish") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const received = encoder.encode(request.headers.get("Authorization") ?? "");
      const expected = encoder.encode(`Bearer ${env.PUBLISH_TOKEN}`);
      if (!env.PUBLISH_TOKEN || received.length !== expected.length ||
          !crypto.subtle.timingSafeEqual(received, expected)) {
        return new Response(null, { status: 401 });
      }
      return env.FEED.getByName("broadcast").fetch(request);
    }
    if (url.pathname === "/events") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return env.FEED.getByName("broadcast").fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

function event(name, value) {
  return `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
}

// Serialize each update once so every connected viewer reuses the same strings.
function frames(update) {
  const games = update?.games ?? [];
  return {
    received: update?.received ?? 0,
    status: update ? event("status", update.status) : null,
    games: games.map((game) => [game.id, event("game", game)]),
    roster: event("games", games.map((game) => game.id)),
  };
}

const pausedFrame = event("status", paused);

export class Feed extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.frames = frames(null);
    this.listeners = new Set();
    ctx.blockConcurrencyWhile(async () => {
      this.update = await ctx.storage.get("latest");
      this.frames = frames(this.update);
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
      const update = { status: payload.status, games, received: Date.now() };
      await this.ctx.storage.put("latest", update);
      this.update = update;
      this.frames = frames(update);
      for (const notify of this.listeners) notify();
      return new Response(null, { status: 204 });
    }

    let lastStatus;
    let lastRoster;
    const lastGames = new Map();
    const listeners = this.listeners;
    let resume;
    let timer;
    const wake = () => resume?.();
    return new Response(new ReadableStream({
      pull: async (controller) => {
        const current = this.frames;
        const stale = !current.status || Date.now() - current.received >= PUBLISH_TIMEOUT;
        const status = stale ? pausedFrame : current.status;
        let chunk = status === lastStatus ? "" : status;
        lastStatus = status;
        for (const [id, data] of current.games) {
          if (lastGames.get(id) !== data) chunk += data;
          lastGames.set(id, data);
        }
        if (current.roster !== lastRoster) {
          chunk += current.roster;
          lastRoster = current.roster;
          const ids = new Set(current.games.map(([id]) => id));
          for (const id of lastGames.keys()) {
            if (!ids.has(id)) lastGames.delete(id);
          }
        }
        if (!chunk) {
          await new Promise((resolve) => {
            resume = resolve;
            listeners.add(wake);
            timer = setTimeout(resolve, 15_000);
          });
          listeners.delete(wake);
          clearTimeout(timer);
          resume = null;
          chunk = ": keepalive\n\n";
        }
        if (controller.desiredSize !== null) controller.enqueue(encoder.encode(chunk));
      },
      cancel() {
        listeners.delete(wake);
        clearTimeout(timer);
        wake();
      },
    }), {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
    });
  }
}
