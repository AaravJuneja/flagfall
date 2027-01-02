import { makeSan } from "chessops/san";
import { parseUci } from "chessops/util";
import { formatLine, formatReviewLine } from "./engine-lines.js";

const workerUrl = "/assets/stockfish/19.0.2/stockfish-19-lite-single.js";

function candidateCount(position, limit) {
  let count = 0;
  for (const [from, squares] of position.allDests()) {
    for (const to of squares) {
      count += position.board.pawn.has(from) && (to < 8 || to >= 56) ? 4 : 1;
      if (count >= limit) return limit;
    }
  }
  return count;
}

function browserLine(position, depth, line, includeMoves) {
  const white = position.turn === "white";
  const score = Number(line.score) * (white ? 1 : -1);
  const format = includeMoves ? formatReviewLine : formatLine;
  const parsed = format(position, { moves: line.moves, [line.kind]: score }, depth);
  const wdl = line.wdl && (white ? line.wdl : line.wdl.slice().reverse());
  if (parsed) parsed.wdl = wdl;
  return parsed;
}

export function createBrowserEngine({ onUpdate, onError }) {
  const worker = new Worker(workerUrl);
  let ready = false;
  let closed = false;
  let requested;
  let active;
  let stopping = false;
  let clearRequested = false;
  let configured;
  let timeout = setTimeout(fail, 30_000);
  const send = (command) => worker.postMessage(command);

  function close() {
    closed = true;
    clearTimeout(timeout);
    worker.terminate();
  }

  function fail() {
    if (closed) return;
    close();
    onError();
  }

  function search() {
    if (closed || !ready || active) return;
    if (clearRequested) {
      send("setoption name Clear Hash");
      clearRequested = false;
    }
    if (!requested) return;
    const { options, position, fen, moves, searchMoves } = requested;
    const count = searchMoves ? Math.min(searchMoves.length, options.lines) : candidateCount(position, options.lines);
    if (configured !== options) {
      if (configured?.hash !== options.hash) send(`setoption name Hash value ${options.hash}`);
      send(`setoption name MultiPV value ${options.lines}`);
      send(`setoption name Skill Level value ${options.skill}`);
      send(`setoption name UCI_Elo value ${options.elo}`);
      send(`setoption name UCI_LimitStrength value ${options.limitStrength}`);
      send(`setoption name UCI_ShowWDL value ${options.wdl}`);
      configured = options;
    }
    active = { request: requested, count, depth: 0, batch: [] };
    send(`position fen ${fen}${moves.length ? ` moves ${moves.join(" ")}` : ""}`);
    const limits = [options.time && `movetime ${Math.round(options.time * 1000)}`, options.depth && `depth ${options.depth}`];
    // Stockfish reads all remaining tokens after searchmoves as moves.
    send(`go ${limits.filter(Boolean).join(" ") || "infinite"}${searchMoves ? ` searchmoves ${searchMoves.join(" ")}` : ""}`);
    onUpdate(requested, "searching");
  }

  worker.addEventListener("message", ({ data }) => {
    if (closed || typeof data !== "string") return;
    if (data === "uciok") send("isready");
    else if (data === "readyok") {
      clearTimeout(timeout);
      ready = true;
      search();
    } else if (data.startsWith("info string CRITICAL ERROR")) fail();
    else if (data.startsWith("bestmove ") && active) {
      clearTimeout(timeout);
      const { request } = active;
      active = null;
      if (!stopping && requested === request) {
        requested = null;
        const move = parseUci(data.split(/\s+/)[1]);
        const pick = move && request.position.isLegal(move) ? makeSan(request.position, move) : null;
        onUpdate(request, "complete", undefined, pick);
      }
      stopping = false;
      search();
    } else if (active && !stopping) {
      const info = data.match(/^info depth (\d+) .*?\bmultipv (\d+) score (cp|mate) (-?\d+) (.*?)\bpv (.+)$/);
      if (!info) return;
      const [, rawDepth, rawRank, kind, score, rest, pv] = info;
      const depth = Number(rawDepth);
      const rank = Number(rawRank);
      if (rank < 1 || rank > active.count || depth < active.depth) return;
      if (depth > active.depth || rank === 1) {
        active.depth = depth;
        active.batch = [];
      }
      if (rank !== active.batch.length + 1 || /\b(?:upperbound|lowerbound)\b/.test(rest)) return;
      const wdl = rest.match(/\bwdl (\d+) (\d+) (\d+)/)?.slice(1).map(Number);
      active.batch.push({ kind, score, moves: pv, wdl });
      if (active.batch.length === active.count) {
        const { position, includeMoves } = active.request;
        const lines = active.batch.map((line) => browserLine(position, depth, line, includeMoves));
        if (lines.every(Boolean) && new Set(lines.map(({ uci }) => uci)).size === active.count) {
          onUpdate(active.request, "searching", lines);
        }
      }
    }
  });
  worker.addEventListener("error", fail);
  send("uci");

  return {
    close,
    setPosition(request) {
      if (requested === request) return;
      requested = request;
      if (active && !stopping) {
        // UCI search output has no request ID. Wait for bestmove before switching positions.
        stopping = true;
        send("stop");
        timeout = setTimeout(fail, 5_000);
      }
      search();
    },
    clearHash() {
      clearRequested = true;
      if (!active && ready) search();
    },
  };
}
