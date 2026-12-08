import { DurableObject } from "cloudflare:workers";

const WAIT_MS = 20_000;
const ENGINE_TIMEOUT = 50_000;
const REVISION = /^[0-9a-f-]{36}$/;
const FEN = /^[1-8pnbrqkPNBRQK/]{15,71} [wb] (?:-|[KQkq]{1,4}) (?:-|[a-h][36]) \d{1,3} \d{1,4}$/;
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

const empty = (status) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const json = (value) => Response.json(value, { headers: { "Cache-Control": "no-store" } });

// A session only lives in memory. The browser can resend its position if the relay restarts.
export class AnalysisSession extends DurableObject {
  position = null;
  result = null;
  engineUntil = 0;
  waiters = new Set();

  async fetch(request) {
    const url = new URL(request.url);
    const engine = url.pathname === "/analysis/engine";
    const connected = () => Date.now() < this.engineUntil;

    if (request.method === "GET") {
      if (!engine) return json({ connected: connected(), position: this.position?.id, result: this.result });
      this.engineUntil = Date.now() + ENGINE_TIMEOUT;
      const after = url.searchParams.get("after");
      if (!this.position || this.position.id === after) {
        await new Promise((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            this.waiters.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, WAIT_MS);
          this.waiters.add(wake);
        });
      }
      return this.position && this.position.id !== after ? json(this.position) : empty(204);
    }

    if (engine && request.method === "DELETE") {
      this.engineUntil = 0;
      this.position = this.result = null;
      for (const wake of this.waiters) wake();
      return empty(204);
    }
    if (request.method !== "PUT") return empty(405);
    if (!engine && !connected()) return empty(409);

    let data;
    try {
      const limit = engine ? 32_768 : 8_192;
      if (!request.body || Number(request.headers.get("Content-Length")) > limit) return empty(413);
      const reader = request.body.getReader();
      const buffer = new Uint8Array(limit);
      let length = 0;
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        if (length + chunk.value.length > limit) {
          await reader.cancel();
          return empty(413);
        }
        buffer.set(chunk.value, length);
        length += chunk.value.length;
      }
      data = JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)));
    } catch {
      return empty(400);
    }
    if (typeof data?.id !== "string" || !REVISION.test(data.id)) return empty(400);
    if (engine) {
      if (!connected() || this.position?.id !== data.id) return empty(409);
      this.result = data;
    } else {
      const { id, fen, moves } = data;
      if (typeof fen !== "string" || !FEN.test(fen) || !Array.isArray(moves) || moves.length > 1000 ||
          moves.some((move) => typeof move !== "string" || !UCI.test(move))) return empty(400);
      if (!connected()) return empty(409);
      if (this.position?.id !== id) {
        this.position = { id, fen, moves };
        this.result = null;
        for (const wake of this.waiters) wake();
      }
    }
    return empty(204);
  }
}
