import { DurableObject } from "cloudflare:workers";

const REVISION = /^[0-9a-f-]{36}$/;
const FEN = /^[1-8pnbrqkPNBRQK/]{15,71} [wb] (?:-|[KQkq]{1,4}) (?:-|[a-h][36]) \d{1,3} \d{1,4}$/;
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

const send = (socket, value) => socket.send(JSON.stringify(value));

export class AnalysisSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  sockets(tag) {
    return this.ctx.getWebSockets(tag).filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  fetch(request) {
    const engine = new URL(request.url).pathname === "/analysis/engine";
    const [client, server] = Object.values(new WebSocketPair());
    if (engine) {
      for (const socket of this.sockets("engine")) socket.close(1000, "Engine reconnected");
    }
    this.ctx.acceptWebSocket(server, [engine ? "engine" : "board"]);
    if (engine) {
      const threads = Number(request.headers.get("X-Flagfall-Threads"));
      const hash_mib = Number(request.headers.get("X-Flagfall-Hash"));
      if ([threads, hash_mib].every((number) => Number.isSafeInteger(number) && number > 0)) {
        const predictor = request.headers.get("X-Flagfall-Predictor");
        server.serializeAttachment({ threads, hash_mib, ...(/^[ -~]{1,60}$/.test(predictor ?? "") && { predictor }) });
      }
    }
    const boards = engine ? this.sockets("board") : [server];
    const native = this.sockets("engine")[0];
    for (const board of boards) send(board, { connected: Boolean(native), engine: native?.deserializeAttachment() });
    return new Response(null, { status: 101, webSocket: client,
      headers: engine ? undefined : { "Sec-WebSocket-Protocol": "flagfall" } });
  }

  webSocketMessage(socket, message) {
    const engine = this.ctx.getTags(socket).includes("engine");
    if (typeof message !== "string" || message.length > (engine ? 32_768 : 8_192)) return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof data?.id !== "string" || !REVISION.test(data.id)) return;
    const boards = this.sockets("board");
    // The attachment survives hibernation, so a late result can only reach the board that asked for it.
    if (engine) {
      if (this.sockets("engine")[0] !== socket || !Array.isArray(data.lines)) return;
      const board = boards.find((board) => board.deserializeAttachment() === data.id);
      if (board) board.send(message);
      return;
    }
    const { id, fen, moves, guess } = data;
    if (typeof fen !== "string" || !FEN.test(fen) || !Array.isArray(moves) || moves.length > 1000 ||
        moves.some((move) => typeof move !== "string" || !UCI.test(move))) return;
    const native = this.sockets("engine")[0];
    if (!native) return;
    for (const board of boards) {
      if (board === socket) continue;
      // Notify other boards even if they haven't replied to the initial connection message yet.
      board.serializeAttachment(null);
      send(board, { displaced: true });
    }
    socket.serializeAttachment(id);
    send(socket, { active: id });
    send(native, { id, fen, moves, ...(guess === true && { guess }) });
  }

  webSocketClose(socket) {
    if (this.ctx.getTags(socket).includes("engine")) {
      if (!this.sockets("engine").some((engine) => engine !== socket)) {
        for (const board of this.sockets("board")) send(board, { connected: false });
      }
    } else if (socket.deserializeAttachment()) {
      const engine = this.sockets("engine")[0];
      if (engine) send(engine, { id: null });
    }
  }
}
