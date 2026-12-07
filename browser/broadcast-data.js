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
const TABLEBASE = "https://tablebase.lichess.ovh";
const MIN_RETRY = 60_000;
// Stockfish Online accepts depths below 16.
const ONLINE_DEPTH = 15;
const ANALYSIS_INTERVAL = 12_000;
// Remote searches of the live position keep deepening, so check them again.
const LIVE_TTL = 30_000;
const ALTERNATIVE_PLIES = 10;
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
const tablebase = new Provider(TABLEBASE);
// Flagfall's Worker relays Sesse's championship analysis from the same origin.
const sesse = new Provider("");

export async function directory(page = 1) {
  return lichess.request(`/api/broadcast/top?page=${page}`, { ttl: 60_000 });
}

export async function getTour(id) {
  return lichess.request(`/api/broadcast/${id}`, { ttl: 60_000 });
}

export async function getRoundInfo(id) {
  return lichess.request(`/api/broadcast/-/-/${id}`, { ttl: 60_000 });
}

function snapshot({ headers, moves }, receivedAt, publicGameId, urlIds) {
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
    // The championship publisher keys games by their full URL.
    id: publicGameId ?? (urlIds ? url : url?.split("/").at(-1)) ??
      [headers.get("Round"), headers.get("White"), headers.get("Black")].join("/"),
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

export function parseGames(pgn, gameId, urlIds = false) {
  const games = new Map();
  const now = new Date().toISOString();
  new PgnParser((raw, error) => {
    if (error) throw error;
    const game = snapshot(raw, now, gameId, urlIds);
    if (game) games.set(game.id, game);
  }).parse(pgn);
  return games;
}

export async function getRoundGames(id, signal, { urlIds = false } = {}) {
  const pgn = await lichess.request(`/api/broadcast/round/${id}.pgn?clocks=true&comments=false`, { read: "text", signal });
  return parseGames(pgn, undefined, urlIds);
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

function moveUci(pos, move) {
  const side = castlingSide(pos, move);
  return makeUci(side ? { ...move, to: kingCastlesTo(pos.turn, side) } : move);
}

function variationLine(pos, variation, evaluation, depth) {
  if (!variation.length || !evaluation) return null;
  return {
    eval: evaluation, depth, move: makeSan(pos, variation[0]), uci: moveUci(pos, variation[0]),
    pv: makeSanVariation(pos, variation),
  };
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
  return variationLine(pos, variation, scoreText(mate, cp), depth);
}

function sanLine(pos, sans, evaluation, depth, moveLimit) {
  if (!Array.isArray(sans)) return null;
  const position = pos.clone();
  const variation = [];
  for (const san of sans.slice(0, moveLimit)) {
    const move = typeof san === "string" && parseSan(position, san);
    if (!move) break;
    variation.push(move);
    position.play(move);
  }
  return variationLine(pos, variation, evaluation, depth);
}

// Sesse reports White's view: M/m are mates for White/Black, T/t tablebase wins, d a tablebase draw.
function sesseEval([kind, value] = []) {
  if (kind === "cp" && Number.isFinite(value)) return scoreText(undefined, value);
  if ((kind === "M" || kind === "m") && Number.isFinite(value)) return `#${kind === "M" ? "+" : "-"}${value}`;
  if (kind === "T" || kind === "t") return kind === "T" ? "TB 1-0" : "TB 0-1";
  return kind === "d" ? "0.00" : null;
}

function sesseRank([kind, value] = []) {
  const scale = { M: 1e6, T: 1e5, m: -1e6, t: -1e5 }[kind];
  if (scale) return scale - Math.sign(scale) * value;
  return kind === "cp" ? value : 0;
}

const samePosition = (a, b) => a?.split(" ", 4).join(" ") === b?.split(" ", 4).join(" ");

async function sesseAnalysis(pos, game, signal) {
  let data;
  try {
    data = await sesse.request("/sesse", { ttl: 15_000, signal });
    if (!samePosition(data.fen, game.fen)) {
      // Sesse keeps its analysis of earlier positions under the move number and FEN.
      const query = new URLSearchParams({ ply: game.moves?.length ?? 0, fen: game.fen });
      data = await sesse.request(`/sesse?${query}`, { ttl: 600_000, signal });
    }
  } catch (error) {
    // The local viewer has no relay, and Sesse has no file for unanalysed positions.
    if (error.status === 404) return null;
    throw error;
  }
  if (!samePosition(data.fen, game.fen)) return null;
  const best = sanLine(pos, data.pv, sesseEval(data.score), data.depth);
  if (!best) return null;
  const side = pos.turn === "white" ? 1 : -1;
  const alternatives = data.lines
    .sort((a, b) => side * (sesseRank(b.score) - sesseRank(a.score)))
    .map((line) => sanLine(pos, line.pv, sesseEval(line.score), line.depth, ALTERNATIVE_PLIES))
    .filter(Boolean);
  return { provider: "Sesse", best, alternatives };
}

async function cloudAnalysis(pos, game, multiPv, signal) {
  const query = new URLSearchParams({ fen: game.fen, multiPv, variant: game.variant });
  let data;
  try {
    data = await lichess.request(`/api/cloud-eval?${query}`, { signal });
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
  const lines = [];
  for (const pv of data.pvs) {
    const line = formatLine(pos, pv, data.depth, lines.length ? ALTERNATIVE_PLIES : undefined);
    if (line) lines.push(line);
  }
  return lines.length ? { provider: "Lichess cloud", best: lines[0], alternatives: lines.slice(1) } : null;
}

const TB_OUTCOME = {
  win: 1, "syzygy-win": 1, "maybe-win": 1, loss: -1, "syzygy-loss": -1, "maybe-loss": -1,
  draw: 0, "cursed-win": 0, "blessed-loss": 0,
};

// Lichess's tablebase covers standard positions with up to seven pieces and no castling rights.
async function tablebaseAnalysis(pos, game, signal) {
  if (game.variant !== "standard" || pos.board.occupied.size() > 7 || !pos.castles.castlingRights.isEmpty()) return null;
  const data = await tablebase.request(`/standard?${new URLSearchParams({ fen: game.fen })}`, { signal });
  if (TB_OUTCOME[data.category] === undefined) return null;
  const lines = [];
  for (const entry of data.moves) {
    // Each move's category is from the opponent's side after the move.
    const outcome = -TB_OUTCOME[entry.category];
    const move = parseUci(entry.uci);
    if (Number.isNaN(outcome) || !move || !pos.isLegal(move)) continue;
    const white = (pos.turn === "white") === (outcome > 0);
    const evaluation = outcome === 0 ? "0.00" : Number.isFinite(entry.dtm)
      ? `#${white ? "+" : "-"}${Math.ceil((Math.abs(entry.dtm) + 1) / 2)}`
      : white ? "TB 1-0" : "TB 0-1";
    lines.push(variationLine(pos, [move], evaluation, null));
    if (lines.length === 3) break;
  }
  return lines.length ? { provider: "Lichess tablebase", best: lines[0], alternatives: lines.slice(1), exact: true } : null;
}

async function onlineAnalysis(pos, game, signal) {
  if (game.variant !== "standard") return null;
  const query = new URLSearchParams({ fen: game.fen, depth: ONLINE_DEPTH });
  const data = await stockfish.request(`/api/s/v2.php?${query}`, { signal });
  const cp = Number.isFinite(data.evaluation) ? data.evaluation * 100 : undefined;
  const best = data.success && formatLine(pos, { moves: data.continuation, mate: data.mate, cp }, ONLINE_DEPTH);
  return best ? { provider: "Stockfish Online", best, alternatives: [] } : null;
}

// Unless native analysis has priority, the deepest best line wins.
// Alternatives come from the deepest source that has any.
function combine(found, preferred) {
  const exact = found.find((entry) => entry.exact);
  if (exact) {
    const engine = found.filter((entry) => !entry.exact && entry.best.move === exact.best.move)
      .sort((a, b) => b.best.depth - a.best.depth)[0];
    const best = engine ? { ...exact.best, pv: engine.best.pv } : exact.best;
    return { lines: [best, ...exact.alternatives], provider: exact.provider };
  }
  const top = preferred ?? [...found].sort((a, b) => (b.best.depth ?? 0) - (a.best.depth ?? 0))[0];
  if (!top) return null;
  const depthOf = (entry) => Math.min(...entry.alternatives.map((line) => line.depth ?? 0));
  const others = found.filter((entry) => entry.alternatives.some((line) => line.move !== top.best.move))
    .sort((a, b) => depthOf(b) - depthOf(a))[0];
  const alternatives = (others?.alternatives ?? []).filter((line) => line.move !== top.best.move).slice(0, 2)
    .map((line) => (others.provider === top.provider ? line : { ...line, provider: others.provider }));
  return { lines: [top.best, ...alternatives], provider: top.provider };
}

const analyses = new Map();
let nextAnalysis = 0;

export function analysisKey(game) {
  return `${game.variant} ${game.fen}`;
}

function analysisCacheKey(game) {
  // A result combined with native lines depends on those lines and whether they have priority.
  const position = analysisKey(game);
  return game.local_lines?.length ? JSON.stringify([position, game.prefer_local === true, game.local_lines]) : position;
}

export function cachedAnalysis(game) {
  const cached = analyses.get(analysisCacheKey(game));
  return cached && !(cached.until <= Date.now()) ? cached : undefined;
}

export function analysisDelay() {
  return Math.max(0, nextAnalysis - Date.now());
}

// `fallback` asks Stockfish Online for one line. `deep` checks every free source, including Sesse
// and Flagfall's own saved lines, and falls back to Stockfish Online automatically.
export async function evaluate(game, signal, { fallback = false, deep = false } = {}) {
  const cached = cachedAnalysis(game);
  if (cached && (!fallback || cached.state !== "cloud_missing")) return cached;
  signal.throwIfAborted();
  nextAnalysis = Date.now() + ANALYSIS_INTERVAL;

  const pos = parseFen(game.fen).chain((setup) => setupPosition(lichessRules(game.variant), setup)).unwrap();
  const sources = fallback ? [onlineAnalysis(pos, game, signal)] : [
    tablebaseAnalysis(pos, game, signal),
    cloudAnalysis(pos, game, 3, signal),
    ...(deep ? [cloudAnalysis(pos, game, 1, signal), sesseAnalysis(pos, game, signal)] : []),
  ];
  const settled = await Promise.allSettled(sources);
  signal.throwIfAborted();
  const found = settled.map((entry) => entry.status === "fulfilled" && entry.value).filter(Boolean);
  const local = (game.local_lines ?? []).filter((line) => line?.move && line.eval);
  const native = deep && local.length ? { provider: "Flagfall Stockfish", best: local[0], alternatives: local.slice(1) } : null;
  const preferred = game.prefer_local ? native : null;
  if (native) found.push(native);
  const failures = settled.filter((entry) => entry.status === "rejected").map((entry) => entry.reason);
  if (deep && !preferred && !found.some((entry) => entry.exact || entry.best.depth >= ONLINE_DEPTH)) {
    try {
      const online = await onlineAnalysis(pos, game, signal);
      if (online) found.push(online);
    } catch (error) {
      if (signal.aborted) throw error;
      failures.push(error);
    }
  }
  const combined = combine(found, preferred);
  if (!combined && failures.length) throw failures.find((error) => error.status === 429) ?? failures[0];
  if (fallback && !combined) throw new Error("No Stockfish Online evaluation");

  const result = combined ? { state: "cloud_complete", ...combined } : { state: "cloud_missing", lines: [] };
  // A deep check of the live position is repeated, since the sources keep searching.
  if (deep && !game.reviewing) result.until = Date.now() + LIVE_TTL;
  analyses.set(analysisCacheKey(game), result);
  return result;
}
