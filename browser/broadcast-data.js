import { castlingSide } from "chessops/chess";
import { lichessRules, lichessVariant } from "chessops/compat";
import { INITIAL_FEN, makeFen, parseBoardFen, parseFen } from "chessops/fen";
import { PgnParser, parseComment, startingPosition } from "chessops/pgn";
import { makeSan, makeSanVariation, parseSan } from "chessops/san";
import { SquareSet } from "chessops/squareSet";
import { kingCastlesTo, makeUci, parseUci } from "chessops/util";
import { setupPosition } from "chessops/variant";

const LICHESS = "https://lichess.org";
const STOCKFISH_ONLINE = "https://stockfish.online";
const MIN_RETRY = 60_000;
const ONLINE_DEPTH = 12;
const ANALYSIS_INTERVAL = 12_000;
const ID = /^[A-Za-z0-9]{8}$/;

export function publicId(value) {
  return ID.test(value ?? "") ? value : null;
}

export function parseSource(value) {
  const input = value.trim();
  if (publicId(input)) return { id: input };
  try {
    const url = new URL(input.startsWith("lichess.org/") ? `https://${input}` : input);
    if (url.origin !== LICHESS) return null;
    const [first, second, third, fourth, fifth, extra] = url.pathname.split("/").filter(Boolean);
    if (first === "broadcast" && second && !extra) {
      if (publicId(fourth)) return { round: fourth, board: publicId(fifth) };
      if (publicId(third) && !fourth) return { tour: third };
    }
    if (!third && (second === undefined || second === "white" || second === "black")) {
      const id = publicId(first?.match(/^([A-Za-z0-9]{8})(?:[A-Za-z0-9]{4})?$/)?.[1]);
      if (id) return { game: id };
    }
  } catch {
    return null;
  }
  return null;
}

function retryDelay(retryAfter) {
  if (!retryAfter) return MIN_RETRY;
  const seconds = Number(retryAfter);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
  return Math.max(MIN_RETRY, delay || 0);
}

class Provider {
  constructor(origin) {
    this.origin = origin;
    this.queue = Promise.resolve();
    this.pending = new Map();
    this.cache = new Map();
    this.retryAt = Number(globalThis.sessionStorage?.getItem(`flagfall.retry.${this.origin}`)) || 0;
  }

  request(path, { read = "json", ttl = 0, signal } = {}) {
    const cached = this.cache.get(path);
    if (cached?.until > Date.now()) return Promise.resolve(cached.value);
    // Requests tied to a selection can be cancelled without cancelling other readers.
    if (!signal && this.pending.has(path)) return this.pending.get(path);
    const task = this.queue.then(async () => {
      signal?.throwIfAborted();
      const cached = this.cache.get(path);
      if (cached?.until > Date.now()) return cached.value;
      if (this.retryAt > Date.now()) throw this.limited();

      const timeout = AbortSignal.timeout(12_000);
      const response = await fetch(this.origin + path, {
        credentials: "omit",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.status === 429) {
        this.retryAt = Date.now() + retryDelay(response.headers.get("Retry-After"));
        globalThis.sessionStorage?.setItem(`flagfall.retry.${this.origin}`, String(this.retryAt));
        await response.body?.cancel();
        throw this.limited();
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      }
      const value = await response[read]();
      if (ttl) this.cache.set(path, { value, until: Date.now() + ttl });
      return value;
    });
    this.queue = task.catch(() => {});
    if (!signal) {
      this.pending.set(path, task);
      const clear = () => this.pending.delete(path);
      task.then(clear, clear);
    }
    return task;
  }

  limited() {
    return Object.assign(new Error("Rate limited"), { status: 429, retryAt: this.retryAt });
  }
}

const lichess = new Provider(LICHESS);
const stockfish = new Provider(STOCKFISH_ONLINE);

export async function directory(page = 1) {
  return lichess.request(`/api/broadcast/top?page=${page}`, { ttl: 60_000 });
}

export async function getTour(id) {
  return lichess.request(`/api/broadcast/${id}`, { ttl: 60_000 });
}

export async function getRoundInfo(id) {
  return lichess.request(`/api/broadcast/-/-/${id}`, { ttl: 60_000 });
}

function snapshot({ headers, moves }, receivedAt, publicGameId) {
  const start = startingPosition(headers);
  if (start.isErr || headers.get("White") === "?" || headers.get("Black") === "?") return null;
  const pos = start.unwrap();
  const startingTurn = pos.turn;
  const firstMove = pos.fullmoves;
  const startingFen = makeFen(pos.toSetup());
  const clocks = { white: null, black: null };
  const moveClocks = [];
  const played = [];
  const evals = [null];
  let lastMove = null;
  let lastUci = null;
  for (const node of moves.mainline()) {
    const move = parseSan(pos, node.san);
    if (!move) break; // Keep the last legal position if a live feed publishes a bad move.
    let evaluation = null;
    let moveClock = null;
    for (const comment of node.comments ?? []) {
      const { clock, evaluation: score } = parseComment(comment);
      if (clock !== undefined) clocks[pos.turn] = moveClock = clock;
      if (score) evaluation = scoreText(score.mate, score.pawns * 100);
    }
    const side = castlingSide(pos, move);
    lastUci = makeUci(side ? { ...move, to: kingCastlesTo(pos.turn, side) } : move);
    lastMove = `${pos.fullmoves}${pos.turn === "white" ? ". " : "..."}${node.san}`;
    played.push(node.san);
    evals.push(evaluation && [evaluation, null, null]);
    moveClocks.push(moveClock);
    pos.play(move);
  }

  const name = headers.get("Variant") ?? "";
  const variant = /960|fischer|^wild\//i.test(name) ? "chess960" : lichessVariant(pos.rules);
  const url = headers.get("GameURL");
  return {
    id: publicGameId ?? url?.split("/").at(-1) ?? [headers.get("Round"), headers.get("White"), headers.get("Black")].join("/"),
    event: headers.get("BroadcastName") ?? headers.get("Event"),
    round: headers.get("Round"),
    white: headers.get("White"),
    black: headers.get("Black"),
    titles: { white: headers.get("WhiteTitle"), black: headers.get("BlackTitle") },
    ratings: { white: headers.get("WhiteElo"), black: headers.get("BlackElo") },
    opening: headers.get("Opening"),
    result: headers.get("Result"),
    fen: makeFen(pos.toSetup()),
    variant,
    last_move: lastMove,
    last_move_uci: lastUci,
    moves: played,
    starting_turn: startingTurn,
    first_move: firstMove,
    clocks,
    move_clocks: moveClocks,
    evals,
    ...(startingFen === INITIAL_FEN ? {} : { starting_fen: startingFen }),
    received_at: receivedAt,
    terminal: pos.isEnd(),
    public_game: Boolean(publicGameId),
    lines: [],
  };
}

export function parseGames(pgn, gameId) {
  const games = new Map();
  const now = new Date().toISOString();
  new PgnParser((raw, error) => {
    if (error) throw error;
    const game = snapshot(raw, now, gameId);
    if (game) games.set(game.id, game);
  }).parse(pgn);
  return games;
}

export async function getRoundGames(id, signal) {
  const pgn = await lichess.request(`/api/broadcast/round/${id}.pgn?clocks=true&comments=false`, { read: "text", signal });
  return parseGames(pgn);
}

export async function getPublicGame(id, signal) {
  const pgn = await lichess.request(`/game/export/${id}?clocks=true&evals=true&opening=true`, { read: "text", signal });
  return parseGames(pgn, id);
}

// Positions along a game's main line, so earlier moves can be shown and analysed.
export function replayGame({ starting_fen: start, moves = [], variant = "standard" }) {
  const pos = parseFen(start ?? INITIAL_FEN).chain((setup) => setupPosition(lichessRules(variant), setup)).unwrap();
  const plies = [{ fen: makeFen(pos.toSetup()), uci: null, label: null, terminal: pos.isEnd() }];
  for (const san of moves) {
    const move = parseSan(pos, san);
    if (!move) break;
    const side = castlingSide(pos, move);
    const uci = makeUci(side ? { ...move, to: kingCastlesTo(pos.turn, side) } : move);
    const label = `${pos.fullmoves}${pos.turn === "white" ? ". " : "..."}${san}`;
    pos.play(move);
    plies.push({ fen: makeFen(pos.toSetup()), uci, label, terminal: pos.isEnd() });
  }
  return plies;
}

// Scalachess's Divider scores each 2×2 region by its rank and piece counts.
// Rows count White's pieces; columns count Black's.
const mixingScores = Array.from({ length: 7 }, (_, row) => {
  const rank = row + 1;
  const advancedWhite = rank > 1 ? rank + 2 : 0;
  const advancedBlack = rank < 7 ? 10 - rank : 0;
  return [
    [0, 1 + rank, rank < 6 ? 8 - rank : 0, advancedBlack, advancedBlack],
    [9 - rank, 5 + Math.abs(4 - rank), 11 - rank, 12 - rank, 0],
    [rank > 2 ? rank : 0, rank + 3, 7, 0, 0],
    [advancedWhite, rank + 4, 0, 0, 0],
    [advancedWhite, 0, 0, 0, 0],
  ];
});
const phaseRegions = Array.from({ length: 49 }, (_, index) =>
  new SquareSet(0x0303, 0).shl64(index % 7 + 8 * Math.floor(index / 7)));

function mixedness(board) {
  return phaseRegions.reduce((total, region, index) => {
    const white = region.intersect(board.white).size();
    const black = region.intersect(board.black).size();
    return total + mixingScores[Math.floor(index / 7)][white][black];
  }, 0);
}

export function phaseStarts(plies) {
  const starts = [["Opening", 0]];
  for (let ply = 1; ply < plies.length; ply++) {
    const board = parseBoardFen(plies[ply].fen.split(" ", 1)[0]).unwrap();
    const pieces = board.occupied.diff(board.king.union(board.pawn)).size();
    if (pieces <= 6) {
      starts.push(["Endgame", ply]);
      break;
    }
    if (starts.length !== 1) continue;
    if (pieces <= 10 || board.white.intersect(SquareSet.backrank("white")).size() < 4 ||
        board.black.intersect(SquareSet.backrank("black")).size() < 4 || mixedness(board) > 150) {
      starts.push(["Middlegame", ply]);
    }
  }
  return starts;
}

function scoreText(mate, cp) {
  if (Number.isFinite(mate)) return `#${mate >= 0 ? "+" : ""}${mate}`;
  return Number.isFinite(cp) ? `${cp >= 0 ? "+" : ""}${(cp / 100).toFixed(2)}` : null;
}

function formatLine(pos, { moves, mate, cp }, depth, moveLimit) {
  if (typeof moves !== "string" || (!Number.isFinite(mate) && !Number.isFinite(cp))) return null;
  const position = pos.clone();
  const variation = [];
  for (const uci of moves.trim().split(/\s+/, moveLimit)) {
    const move = parseUci(uci);
    if (!move || !position.isLegal(move)) break;
    variation.push(move);
    position.play(move);
  }
  if (!variation.length) return null;
  return { eval: scoreText(mate, cp), depth, move: makeSan(pos, variation[0]), pv: makeSanVariation(pos, variation) };
}

const analyses = new Map();
let nextAnalysis = 0;

export function analysisKey(game) {
  return `${game.variant} ${game.fen}`;
}

export function cachedAnalysis(game) {
  return analyses.get(analysisKey(game));
}

export function analysisDelay() {
  return Math.max(0, nextAnalysis - Date.now());
}

export async function evaluate(game, signal, fallback = false) {
  const key = analysisKey(game);
  const cached = analyses.get(key);
  if (cached && (!fallback || cached.state !== "cloud_missing")) return cached;
  signal.throwIfAborted();
  nextAnalysis = Date.now() + ANALYSIS_INTERVAL;

  const pos = parseFen(game.fen).chain((setup) => setupPosition(lichessRules(game.variant), setup)).unwrap();
  let result;
  if (fallback && game.variant === "standard") {
    const query = new URLSearchParams({ fen: game.fen, depth: ONLINE_DEPTH });
    const data = await stockfish.request(`/api/s/v2.php?${query}`, { signal });
    const cp = Number.isFinite(data.evaluation) ? data.evaluation * 100 : undefined;
    const line = data.success && formatLine(pos, { moves: data.continuation, mate: data.mate, cp }, ONLINE_DEPTH);
    if (!line) throw new Error("No Stockfish Online evaluation");
    result = { state: "cloud_complete", lines: [line], provider: "Stockfish Online" };
  } else {
    const query = new URLSearchParams({ fen: game.fen, multiPv: 3, variant: game.variant });
    try {
      const data = await lichess.request(`/api/cloud-eval?${query}`, { signal });
      const lines = [];
      for (const pv of data.pvs) {
        const line = formatLine(pos, pv, data.depth, lines.length ? 10 : undefined);
        if (line) lines.push(line);
      }
      if (lines.length) result = { state: "cloud_complete", lines, provider: "Lichess cloud" };
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    result ??= { state: "cloud_missing", lines: [] };
  }
  analyses.set(key, result);
  return result;
}
