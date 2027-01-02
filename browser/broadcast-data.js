import { castlingSide } from "chessops/chess";
import { lichessRules, lichessVariant } from "chessops/compat";
import { INITIAL_FEN, makeFen, parseBoardFen, parseFen } from "chessops/fen";
import { PgnParser, parseComment, startingPosition } from "chessops/pgn";
import { parseSan } from "chessops/san";
import { SquareSet } from "chessops/squareSet";
import { kingCastlesTo, makeUci, parseUci } from "chessops/util";
import { setupPosition } from "chessops/variant";
import { connectRelay } from "../web/assets/relay.js";
import { ALTERNATIVE_PLIES, formatLine, scoreText, variationLine } from "./engine-lines.js";

const LICHESS = "https://lichess.org";
const STOCKFISH_ONLINE = "https://stockfish.online";
const TABLEBASE = "https://tablebase.lichess.ovh";
const MIN_RETRY = 60_000;
// Stockfish Online accepts depths below 16.
const ONLINE_DEPTH = 15;
const ANALYSIS_INTERVAL = 12_000;
const ROUND_PGN_OPTIONS = "clocks=true&comments=false";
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

      const timeout = AbortSignal.timeout(12_000);
      const response = await this.open(path, signal ? AbortSignal.any([signal, timeout]) : timeout);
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

  async open(path, signal) {
    if (this.retryAt > Date.now()) throw this.limited();
    const response = await fetch(this.origin + path, { credentials: "omit", signal });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status !== 429) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    this.retryAt = Date.now() + retryDelay(response.headers.get("Retry-After"));
    globalThis.sessionStorage?.setItem(`flagfall.retry.${this.origin}`, String(this.retryAt));
    throw this.limited();
  }

  limited() {
    return Object.assign(new Error("Rate limited"), { status: 429, retryAt: this.retryAt });
  }
}

const lichess = new Provider(LICHESS);
const explorer = new Provider("https://explorer.lichess.org");
const stockfish = new Provider(STOCKFISH_ONLINE);
const tablebase = new Provider(TABLEBASE);
// Flagfall's Worker relays Sesse's analysis from the same origin.
const sesse = new Provider("");

export async function directory(page = 1) {
  return lichess.request(`/api/broadcast/top?page=${page}`, { ttl: 60_000 });
}

const DAY = 86_400_000;
const RECENT = 14 * DAY;
const RECHECK = 10 * 60_000;
const featuredKey = "flagfall.featured";
// Used until a newer major event appears, or when Lichess can't be reached.
const DEFAULT_EVENT = { id: "PVuyLaQd", name: "FIDE World Rapid & Blitz Championships 2026 Blitz | Stage 2 | Open", tier: 5, end: 1798641120000 };

// Lichess ranks events by tier. A running event wins within its tier, then a recent world title, then the newest.
function prominence({ name, tier, end, running }, now) {
  const recent = running || now - end < RECENT;
  return [recent, recent ? tier : 0, running, recent && /\bworld\b.*\bchampionship/i.test(name), running ? 0 : end].map(Number);
}

export function biggestEvent(events, now = Date.now()) {
  const ranked = events.map((event) => ({ event, rank: prominence(event, now) }));
  ranked.sort((a, b) => {
    const index = a.rank.findIndex((value, place) => value !== b.rank[place]);
    return index === -1 ? 0 : b.rank[index] - a.rank[index];
  });
  return ranked[0]?.event;
}

function eventSummary({ tour, round }, active, now) {
  const { id, name, tier = 0, dates = [], createdAt = 0 } = tour;
  const start = dates[0] ?? round?.startsAt ?? createdAt;
  return { id, name, tier, end: dates.at(-1) ?? start, running: active && Boolean(round?.ongoing || start <= now) };
}

export function savedFeaturedEvent() {
  try {
    const saved = JSON.parse(localStorage.getItem(featuredKey));
    if (publicId(saved?.id) && saved.name && Number.isFinite(saved.end)) return saved;
  } catch {}
  return DEFAULT_EVENT;
}

// The biggest event running now or finished recently.
export async function featuredEvent() {
  const now = Date.now();
  const saved = savedFeaturedEvent();
  if (Math.abs(now - saved.checkedAt) < RECHECK) return saved;
  const events = [];
  try {
    for (let page = 1; page <= 4; page++) {
      const { active = [], past } = await directory(page);
      if (page === 1) events.push(...active.map((entry) => eventSummary(entry, true, now)));
      const finished = (past?.currentPageResults ?? []).map((entry) => eventSummary(entry, false, now));
      events.push(...finished);
      // Earlier pages only matter until they reach an event that is already known.
      const best = biggestEvent(events, now);
      if (best?.running && best.tier >= 5 || !past?.nextPage || finished.some(({ end }) => end <= saved.end)) break;
    }
  } catch (error) {
    if (!events.length) return saved;
  }
  const known = events.some(({ id }) => id === saved.id) ? [] : [{ ...saved, running: false }];
  const event = biggestEvent([...events, ...known], now);
  try { localStorage.setItem(featuredKey, JSON.stringify({ ...event, checkedAt: now })); } catch {}
  return event;
}

export function tvChannels(signal) {
  return lichess.request("/api/tv/channels", { ttl: 60_000, signal });
}

export function broadcastPlayers(id, signal) {
  return lichess.request(`/broadcast/${id}/players`, { ttl: 60_000, signal });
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
    id: publicGameId ?? (urlIds ? url : url?.split("/").at(-1)) ??
      [headers.get("Round"), headers.get("White"), headers.get("Black")].join("/"),
    publisher_id: url ?? (publicGameId ? `${LICHESS}/${publicGameId}` :
      ["Event", "Round", "White", "Black"].map((key) => headers.get(key) ?? "?").join("/")),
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
  const pgn = await lichess.request(`/api/broadcast/round/${id}.pgn?${ROUND_PGN_OPTIONS}`, { read: "text", signal });
  return parseGames(pgn, undefined, urlIds);
}

export async function* streamRoundGames(id, controller, { urlIds = false } = {}) {
  // Lichess sends full PGNs separated by two blank lines and a space every minute when idle.
  let timer = setTimeout(() => controller.abort(new Error("Lichess stream did not open")), 12_000);
  const resetIdleTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error("Lichess stream went quiet")), 75_000);
  };
  try {
    const response = await lichess.open(`/api/stream/broadcast/round/${id}.pgn?${ROUND_PGN_OPTIONS}`, controller.signal);
    resetIdleTimeout();
    let buffer = "";
    const text = response.body.pipeThrough(new TextDecoderStream());
    for await (const chunk of text) {
      resetIdleTimeout();
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n\n\n")) !== -1) {
        if (end > 1024 * 1024) throw new Error("Live PGN frame exceeded 1 MiB");
        const pgn = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 3);
        if (pgn) yield parseGames(pgn, undefined, urlIds);
      }
      buffer = buffer.trimStart();
      if (buffer.length > 1024 * 1024) throw new Error("Live PGN frame exceeded 1 MiB");
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function getPublicGame(id, signal) {
  const pgn = await lichess.request(`/game/export/${id}?clocks=true&evals=true&opening=true`, { read: "text", signal });
  return parseGames(pgn, id);
}

export function getDailyPuzzle() {
  return lichess.request("/api/puzzle/daily", { ttl: 30 * 60_000 });
}

export async function publicGameHistory(user, since, until, signal) {
  const query = new URLSearchParams({ ongoing: "false", finished: "true", clocks: "true", evals: "true", opening: "true" });
  if (since) query.set("since", since);
  if (until) query.set("until", until);
  return (await lichess.open(`/api/games/user/${encodeURIComponent(user)}?${query}`, signal)).body;
}

export async function publicStudyPgn(study, chapter, signal) {
  if (!publicId(study) || (chapter && !publicId(chapter))) throw new Error("Invalid Lichess study link");
  return (await lichess.open(`/api/study/${study}${chapter ? `/${chapter}` : ""}.pgn?clocks=true&comments=true&variations=true`, signal)).body;
}

export function fidePlayers(query, signal) {
  return lichess.request(`/api/fide/player?${new URLSearchParams({ q: query })}`, { ttl: 60_000, signal });
}

export function openingMoves(source, fen, signal) {
  if (!["masters", "lichess", "broadcasts"].includes(source)) throw new Error("Unknown opening database");
  const params = new URLSearchParams({ fen, topGames: "0" });
  return explorer.request(`/${source}?${params}`, { ttl: 60_000, signal });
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
function sesseEval(score) {
  const [kind, raw] = score ?? [];
  const value = raw == null ? NaN : Number(raw);
  if (kind === "cp" && Number.isFinite(value)) return scoreText(undefined, value);
  if ((kind === "M" || kind === "m") && Number.isFinite(value)) return `#${kind === "M" ? "+" : "-"}${value}`;
  if (kind === "T" || kind === "t") return kind === "T" ? "TB 1-0" : "TB 0-1";
  return kind === "d" ? "0.00" : null;
}

function sesseRank(score) {
  const [kind, value] = score ?? [];
  const scale = { M: 1e6, T: 1e5, m: -1e6, t: -1e5 }[kind];
  if (scale) return scale - Math.sign(scale) * value;
  return kind === "cp" ? value : 0;
}

function playerMatches(a, b) {
  // Broadcasts may list the full name, surname first, or just the surname.
  const words = (name) => String(name ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const [short, long] = [words(a), words(b)].sort((left, right) => left.length - right.length);
  return short.length > 0 && short.every((word) => long.includes(word));
}

const samePlayers = (a, b) => playerMatches(a.white, b.white) && playerMatches(a.black, b.black);
const normalFen = (fen, variant) => parseFen(fen).chain((setup) => setupPosition(lichessRules(variant), setup))
  .unwrap((pos) => makeFen(pos.toSetup()), () => null);
const normalSan = (san) => san.replace(/0/g, "O").replace(/[+#]$/, "");

function sameSesseGame(data, game) {
  if (!data || !Array.isArray(data.moves) || !samePlayers(data, game)) return false;
  // Sesse can flag an orthodox game as Chess960. The starting board and legal position determine the match.
  if (normalFen(data.starting_fen ?? INITIAL_FEN, game.variant) !== (game.starting_fen ?? INITIAL_FEN)) return false;
  const count = Math.min(data.moves.length, game.moves.length);
  return data.moves.slice(0, count).every((san, ply) => typeof san === "string" && normalSan(san) === normalSan(game.moves[ply]));
}

function sesseLine(pos, game, data) {
  if (data.moves.length !== game.moves.length || typeof data.fen !== "string" ||
      normalFen(data.fen, game.variant) !== makeFen(pos.toSetup())) return null;
  const best = sanLine(pos, data.pv, sesseEval(data.score), data.depth);
  if (!best) return null;
  const side = pos.turn === "white" ? 1 : -1;
  const alternatives = [...data.lines]
    .sort((a, b) => side * (sesseRank(b.score) - sesseRank(a.score)))
    .map((line) => sanLine(pos, line.pv, sesseEval(line.score), line.depth, ALTERNATIVE_PLIES))
    .filter(Boolean);
  return { provider: "Sesse", best, alternatives };
}

async function sesseLookup(path, ttl, signal) {
  try {
    return await sesse.request(path, { ttl, signal });
  } catch {
    // Missing archives and relay failures should not block other providers.
    signal.throwIfAborted();
    return null;
  }
}

async function sesseArchive(game, signal) {
  const lookup = (fen) => sesseLookup(`/sesse?${new URLSearchParams({ ply: game.moves.length, fen })}`, 600_000, signal);
  const result = await lookup(game.fen);
  if (result) return result;
  // Some archives include the en passant square after every double pawn move, even if no capture is legal.
  const doublePush = /^([a-h])([27])\1[45]$/.exec(game.last_move_uci ?? "");
  if (!doublePush || !/^[a-h][45]$/.test(game.moves.at(-1) ?? "")) return null;
  const fields = game.fen.split(" ");
  if (fields[3] !== "-") return null;
  fields[3] = doublePush[1] + (doublePush[2] === "2" ? "3" : "6");
  return lookup(fields.join(" "));
}

async function sesseAnalysis(pos, game, signal) {
  if (!["standard", "chess960"].includes(game.variant)) return null;
  const main = await sesseLookup("/sesse", 15_000, signal);
  const boardPaths = (main?.boards ?? []).filter((board) => samePlayers(board, game)).map(({ path }) => path);
  const others = await Promise.all(boardPaths.map((path) => sesseLookup(`/sesse?${new URLSearchParams({ board: path })}`, 15_000, signal)));
  const live = [main, ...others].filter((data) => sameSesseGame(data, game));
  const archive = await sesseArchive(game, signal);
  const reports = sameSesseGame(archive, game) ? [...live, archive] : live;
  const lines = reports.map((data) => sesseLine(pos, game, data)).filter(Boolean);
  return live.length || lines.length ? lines : null;
}

export function followsSesse(game, disabled) {
  return game.result === "*" && !game.terminal && !game.reviewing && !game.public_game && !game.published_analysis &&
    !disabled.includes("sesse") && ["standard", "chess960"].includes(game.variant);
}

async function* sesseSocket(query, signal) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 12_000);
  const connected = AbortSignal.any([signal, controller.signal]);
  const reports = [];
  let wake;
  let retryAt;
  const notify = () => wake?.();
  connected.addEventListener("abort", notify, { once: true });
  try {
    connectRelay(`/sesse/live${query}`, {
      signal: connected, reconnect: false,
      onOpen() { clearTimeout(deadline); },
      onMessage(update) {
        if (update.report) reports.push(update.report);
        if (Number.isFinite(update.retryAt)) retryAt = update.retryAt;
        notify();
      },
      onClose() { controller.abort(); },
    });
    while (!connected.aborted) {
      if (reports.length) yield reports.shift();
      else await new Promise((resolve) => { wake = resolve; });
    }
    signal.throwIfAborted();
    throw Object.assign(new Error("Sesse relay closed"), { retryAt });
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

export async function* liveSesse(game, signal) {
  let board;
  while (!signal.aborted) {
    const query = board ? `?${new URLSearchParams({ board })}` : "";
    try {
      for await (const report of sesseSocket(query, signal)) {
        const other = !board && !sameSesseGame(report, game) && report.boards.find((entry) => samePlayers(entry, game));
        if (other) {
          board = other.path;
          break;
        }
        yield report;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!error.retryAt) {
        const report = await sesseLookup(`/sesse${query}`, 15_000, signal);
        if (report) yield report;
        else board = undefined;
      }
      const wait = Math.max(30_000, (error.retryAt ?? 0) - Date.now());
      await new Promise((resolve) => {
        const stop = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, Math.min(wait, 2_147_483_647));
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
    }
  }
}

export function acceptLiveSesse(game, disabled, report) {
  if (!sameSesseGame(report, game) || report.moves.length !== game.moves.length) return;
  const pos = parseFen(game.fen).chain((setup) => setupPosition(lichessRules(game.variant), setup)).unwrap();
  const key = analysisCacheKey(game, disabled);
  const line = sesseLine(pos, game, report);
  if (!line || (liveReports.get(key)?.best.depth ?? -1) >= (line.best.depth ?? 0)) return;
  liveReports.set(key, line);
  const previous = analyses.get(key);
  const found = [...(previous?.found ?? []).filter((entry) => entry !== previous?.live), line];
  const result = { state: "cloud_complete", ...combine(found, previous?.preferred) };
  if (previous) analyses.set(key, { ...result, found, preferred: previous.preferred, live: line });
  return result;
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
  win: 1, loss: -1, draw: 0, "cursed-win": 0, "blessed-loss": 0,
};
const TB_VARIANTS = { standard: ["standard", 8], chess960: ["standard", 8], atomic: ["atomic", 6], antichess: ["antichess", 6] };

export function mayHaveTablebase(game) {
  const [board, , castling] = game.fen.split(" ", 4);
  const limit = TB_VARIANTS[game.variant ?? "standard"]?.[1] ?? 0;
  return castling === "-" && board.replace(/[^a-z]/gi, "").length <= limit;
}

export async function tablebaseDetails(game, signal) {
  if (!mayHaveTablebase(game)) return null;
  const [path] = TB_VARIANTS[game.variant ?? "standard"];
  try {
    return await tablebase.request(`/${path}?${new URLSearchParams({ fen: game.fen })}`, { ttl: 60_000, signal });
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function tablebaseAnalysis(pos, game, signal) {
  const data = await tablebaseDetails(game, signal);
  if (!data) return null;
  // Ambiguous categories do not prove the result under the game's move-count rule.
  const bestOutcome = TB_OUTCOME[data.category];
  if (bestOutcome === undefined) return null;
  const lines = [];
  for (const entry of data.moves) {
    // Each move's category is from the opponent's side after the move.
    const outcome = -TB_OUTCOME[entry.category];
    const move = parseUci(entry.uci);
    if (Number.isNaN(outcome) || (!lines.length && outcome !== bestOutcome) || !move || !pos.isLegal(move)) continue;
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
const liveReports = new Map();
let nextAnalysis = 0;

export function analysisKey(game) {
  return JSON.stringify([game.variant ?? "standard", game.fen, game.moves]);
}

function analysisCacheKey(game, disabled) {
  if (game.published_analysis) return `tablebase ${game.variant} ${game.fen}`;
  // Sesse and native results depend on the game, not just the board position.
  return JSON.stringify([game.id, analysisKey(game), game.local_lines, game.prefer_local === true, disabled]);
}

export function cachedAnalysis(game, disabled = []) {
  if (game.published_analysis && disabled.includes("tablebase")) return undefined;
  return analyses.get(analysisCacheKey(game, disabled));
}

export function analysisDelay() {
  return Math.max(0, nextAnalysis - Date.now());
}

// The home event and other games covered by Sesse use both cloud searches and automatic fallback.
export async function evaluate(game, signal, { fallback = false, championship = false, disabled = [], onExact } = {}) {
  const cached = cachedAnalysis(game, disabled);
  if (cached && (!fallback || cached.state !== "cloud_missing")) return cached;
  signal.throwIfAborted();
  nextAnalysis = Date.now() + ANALYSIS_INTERVAL;

  const pos = parseFen(game.fen).chain((setup) => setupPosition(lichessRules(game.variant), setup)).unwrap();
  if (game.published_analysis) {
    const exact = disabled.includes("tablebase") ? null : await tablebaseAnalysis(pos, game, signal);
    const result = exact ? { state: "cloud_complete", ...combine([exact]) } : { state: "cloud_missing", lines: [] };
    signal.throwIfAborted();
    if (!disabled.includes("tablebase")) analyses.set(analysisCacheKey(game, disabled), result);
    return result;
  }
  const useCloud = !fallback && !disabled.includes("cloud");
  const useOnline = !disabled.includes("online");
  const key = analysisCacheKey(game, disabled);
  const initialLive = liveReports.get(key);
  const coverage = !fallback && !disabled.includes("sesse") ?
    (initialLive ? [initialLive] : sesseAnalysis(pos, game, signal)) : null;
  const sources = [];
  if (fallback && useOnline) sources.push(onlineAnalysis(pos, game, signal));
  if (!fallback && !disabled.includes("tablebase")) sources.push(tablebaseAnalysis(pos, game, signal).then((exact) => {
    if (exact && !signal.aborted) onExact?.({ state: "cloud_complete", ...combine([exact]) });
    return exact;
  }));
  if (useCloud) sources.push(cloudAnalysis(pos, game, 3, signal));
  if (useCloud && championship) sources.push(cloudAnalysis(pos, game, 1, signal));
  const [settled, coverageResult] = await Promise.all([Promise.allSettled(sources), coverage]);
  const deep = !fallback && (championship || coverageResult !== null);
  if (useCloud && deep && !championship) settled.push(...await Promise.allSettled([cloudAnalysis(pos, game, 1, signal)]));
  signal.throwIfAborted();
  const found = [...(coverageResult ?? []), ...settled.map((entry) => entry.status === "fulfilled" && entry.value).filter(Boolean)];
  const local = (game.local_lines ?? []).filter((line) => line?.move && line.eval);
  const native = !fallback && local.length ? { provider: "Flagfall Stockfish", best: local[0], alternatives: local.slice(1) } : null;
  const preferred = game.prefer_local ? native : null;
  if (native) found.push(native);
  const failures = settled.filter((entry) => entry.status === "rejected").map((entry) => entry.reason);
  const sufficient = (entry) => entry?.exact || entry?.best.depth >= ONLINE_DEPTH;
  if (useOnline && deep && !preferred && !sufficient(liveReports.get(key)) && !found.some(sufficient)) {
    try {
      const online = await onlineAnalysis(pos, game, signal);
      if (online) found.push(online);
    } catch (error) {
      if (signal.aborted) throw error;
      failures.push(error);
    }
  }
  const live = liveReports.get(key);
  if (live && !found.includes(live)) found.push(live);
  const combined = combine(found, preferred);
  if (!combined && failures.length) throw failures.find((error) => error.status === 429) ?? failures[0];
  if (fallback && !combined) throw new Error("No Stockfish Online evaluation");

  const result = combined ? { state: "cloud_complete", ...combined } : { state: "cloud_missing", lines: [] };
  analyses.set(key, { ...result, found, preferred, live });
  return result;
}
