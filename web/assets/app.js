import { createBoard, displayEval, el, parseFen, showEngineLimits, TABLEBASE_WIN, whiteShare } from "./board.js";
import { connectRelay } from "./relay.js";

const LOW_TIME_SECONDS = 300;
const params = new URLSearchParams(location.search);
const browseMode = ["broadcast", "round", "game"].some((name) => params.has(name));
const hosted = !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
// "offline" means an intentional one-off snapshot (a finished fetch or a local PGN), not a fault.
const STATUS_TITLES = {
  connecting: "Connecting",
  connected: "Live",
  reconnecting: "Reconnecting",
  publisher_offline: "Engine offline",
  offline: "Snapshot",
  upcoming: "Upcoming",
  unavailable: "Unavailable",
};
const RESULT_TEXT = { "1-0": "White won", "0-1": "Black won", "1/2-1/2": "Draw" };

const $ = (id) => document.getElementById(id);
const sourceInputs = [...$("analysis-sources").querySelectorAll("input")];
const sourcePreference = "flagfall.disabledSources";
const savedSources = localStorage.getItem(sourcePreference)?.split(",") ?? [];
let disabledSources = sourceInputs.filter(({ value }) => savedSources.includes(value)).map(({ value }) => value);
for (const input of sourceInputs) input.checked = !disabledSources.includes(input.value);
const evaluationSources = { "Lichess tablebase": "tablebase", Sesse: "sesse", "Lichess cloud": "cloud", "Stockfish Online": "online" };

const state = {
  games: new Map(),
  selectedId: null,
  pinned: false,
  status: { state: "connecting", message: "Waiting for the broadcast." },
  link: "connecting",
  clock: null,
  context: {},
  // Index of the position being reviewed (0 is the start), or null to follow the game.
  ply: null,
  review: null,
  history: null,
};
const cloudEvals = new Map();
const exactEvals = new Map();
const cloudViews = new Map();
const cloudKey = (game) => `${game.id} ${game.fen}`;
const exactKey = (game, fen = game.fen) => `${game.variant ?? "standard"} ${fen}`;
let broadcastApi = null;
// The hosted championship board follows Lichess. The relay supplements its exact position.
const mirror = { active: false, starting: false, online: false, retained: new Map(), games: new Map() };
const publisherOffline = () => mirror.active || state.status.state === "publisher_offline";
const browsePublisher = { online: false, games: new Map() };

/* Formatting */

function formatClock(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function spokenClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const parts = [];
  if (h) parts.push(`${h} hour${h === 1 ? "" : "s"}`);
  if (m || h) parts.push(`${m} minute${m === 1 ? "" : "s"}`);
  if (!h) parts.push(`${total % 60} seconds`);
  return parts.join(" ");
}

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ${m % 60} min ago`;
}

const timeFormat = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function clockTime(date) {
  return timeFormat.format(date);
}

/* Move review: Lichess's published formulas (lichess.org/page/accuracy and lila's Advice.scala) */

const JUDGEMENTS = {
  inaccuracy: { glyph: "?!", name: "Inaccuracy" },
  mistake: { glyph: "?", name: "Mistake" },
  blunder: { glyph: "??", name: "Blunder" },
};

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const winningChances = (cp) => 2 / (1 + Math.exp(-0.00368208 * cp)) - 1;

// "#+3" means White mates; "#-0" means White has been mated.
function parseScore(text) {
  const raw = String(text ?? "");
  // Treat a tablebase win as decisive, like the ±10 pawn cap Lichess applies to scores.
  const won = raw.match(TABLEBASE_WIN);
  if (won) return { cp: won[1] === "1-0" ? 1000 : -1000, tablebase: true };
  const mate = raw.match(/^#([+-]?)(\d+)$/);
  if (mate) return { mate: Number(mate[2]), white: mate[1] !== "-" };
  const pawns = Number.parseFloat(raw);
  return Number.isFinite(pawns) ? { cp: Math.round(pawns * 100) } : null;
}

function winPercent(score) {
  const cp = score.mate === undefined ? score.cp : score.white ? 1000 : -1000;
  return 50 + 50 * winningChances(clamp(cp, -1000, 1000));
}

function judgement(before, after, white) {
  const sign = white ? 1 : -1;
  if (before.cp !== undefined && after.cp !== undefined) {
    const drop = winningChances(before.cp * sign) - winningChances(after.cp * sign);
    return drop >= 0.3 ? "blunder" : drop >= 0.2 ? "mistake" : drop >= 0.1 ? "inaccuracy" : null;
  }
  const against = after.mate !== undefined && after.white !== white;
  if (before.cp !== undefined && against) {
    const cp = before.cp * sign;
    return cp < -999 ? "inaccuracy" : cp < -700 ? "mistake" : "blunder";
  }
  if (before.mate !== undefined && before.white === white && (after.cp !== undefined || against)) {
    const cp = (after.cp ?? 0) * sign;
    return cp > 999 ? "inaccuracy" : cp > 700 ? "mistake" : "blunder";
  }
  return null;
}

function gameAccuracy(scores, startWhite) {
  const wins = scores.map(winPercent);
  const size = clamp(Math.floor((wins.length - 1) / 10), 2, 8);
  const windows = Array.from({ length: Math.max(0, Math.min(size, wins.length) - 2) }, () => wins.slice(0, size));
  for (let i = 0; i === 0 || i + size <= wins.length; i++) windows.push(wins.slice(i, i + size));
  const weights = windows.map((values) => {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    return clamp(Math.sqrt(variance), 0.5, 12);
  });
  const sides = { white: [], black: [] };
  for (let i = 0; i + 1 < wins.length; i++) {
    const white = (i % 2 === 0) === startWhite;
    const [before, after] = white ? [wins[i], wins[i + 1]] : [wins[i + 1], wins[i]];
    const accuracy = after >= before ? 100 :
      clamp(103.1668100711649 * Math.exp(-0.04354415386753951 * (before - after)) - 2.166924740191411, 0, 100);
    sides[white ? "white" : "black"].push([accuracy, weights[i]]);
  }
  const result = {};
  for (const [side, moves] of Object.entries(sides)) {
    if (!moves.length) continue;
    const weighted = moves.reduce((sum, [a, w]) => sum + a * w, 0) / moves.reduce((sum, [, w]) => sum + w, 0);
    const harmonic = moves.length / moves.reduce((sum, [a]) => sum + 1 / a, 0);
    result[side] = Math.round((weighted + harmonic) / 2);
  }
  return result;
}

function historyFor(game) {
  if (!game || !broadcastApi) return null;
  if (state.history?.game === game) return state.history.plies;
  const key = JSON.stringify([game.id, game.starting_fen, game.variant, game.moves]);
  if (state.history?.key !== key) state.history = { key, plies: broadcastApi.replay(game) };
  state.history.game = game;
  return state.history.plies;
}

const startsWhite = (game) => (game.starting_fen?.split(" ")[1] ?? "w") === "w";

// The evaluation of the position after `ply` moves, if any source has one.
function scoreAt(game, ply) {
  const count = game.moves?.length ?? 0;
  if (exactEvals.size && !(game.public_game && game.result === "*")) {
    const fen = ply === count ? game.fen : historyFor(game)?.[ply]?.fen;
    const exact = fen && exactEvals.get(exactKey(game, fen))?.lines[0];
    if (exact && !(ply === count && game.terminal)) return { text: exact.eval, best: exact.move };
  }
  if (mirror.active && mirror.online && ply === count) {
    const native = publishedLines(game, ply)[0];
    if (native?.eval) return { text: native.eval, best: native.move };
  }
  const stored = game.evals?.[ply];
  if (stored) return { text: stored[0], best: stored[1] };
  if (ply === count) {
    const remote = (browseMode || mirror.active) && cloudViews.get(cloudKey(game));
    const top = (remote ? remote.lines : game.lines)?.[0];
    if (top?.eval) return { text: top.eval, best: top.move };
    if (game.terminal) {
      const mated = game.moves[count - 1]?.endsWith("#");
      return { text: mated ? (game.fen.split(" ")[1] === "b" ? "#+0" : "#-0") : "0.00" };
    }
  }
  const fen = historyFor(game)?.[ply]?.fen;
  const cloud = fen && cloudEvals.get(`${game.id} ${fen}`);
  if (cloud) return cloud;
  return ply === 0 && !game.starting_fen ? { text: "+0.15" } : null;
}

function judgeMove(game, index, before = scoreAt(game, index), after = scoreAt(game, index + 1)) {
  const best = before?.best ?? null;
  const scores = [parseScore(before?.text), parseScore(after?.text)];
  const kind = scores[0] && scores[1] ? judgement(scores[0], scores[1], (index % 2 === 0) === startsWhite(game)) : null;
  return { kind, best, isBest: Boolean(best) && best === game.moves[index] };
}

/* Annotated PGN */

const NAGS = { inaccuracy: "$6", mistake: "$2", blunder: "$4" };

function pgnClock(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const pad = (value) => String(value).padStart(2, "0");
  return `${Math.floor(total / 3600)}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}

function pgnEval(text) {
  const score = parseScore(text);
  if (!score || score.mate === 0 || score.tablebase) return null;
  return score.mate === undefined ? (score.cp / 100).toFixed(2) : `#${score.white ? "" : "-"}${score.mate}`;
}

// Lichess-style annotations: [%eval] and [%clk] commands, NAGs, and a short verdict.
function gamePgn(game) {
  const quote = (value) => `"${String(value ?? "?").replace(/[\\"]/g, "\\$&")}"`;
  const tags = [
    ["Event", game.event], ["Site", String(game.id).startsWith("https://") ? game.id : "?"],
    ["Date", "????.??.??"], ["Round", game.round], ["White", game.white], ["Black", game.black],
    ["Result", game.result],
  ];
  for (const [name, value] of [
    ["WhiteTitle", game.titles?.white], ["BlackTitle", game.titles?.black],
    ["WhiteElo", game.ratings?.white], ["BlackElo", game.ratings?.black], ["Opening", game.opening],
  ]) {
    if (value && value !== "?") tags.push([name, value]);
  }
  if (game.starting_fen) tags.push(["SetUp", "1"], ["FEN", game.starting_fen]);
  tags.push(["Annotator", "Flagfall"]);

  const tokens = [];
  let number = game.first_move ?? (Number(game.starting_fen?.split(" ")[5]) || 1);
  let interrupted = true;
  game.moves.forEach((san, index) => {
    const white = (index % 2 === 0) === startsWhite(game);
    if (white) tokens.push(`${number}.`);
    else if (interrupted) tokens.push(`${number}...`);
    const { kind, best, isBest } = judgeMove(game, index);
    tokens.push(kind ? `${san} ${NAGS[kind]}` : san);
    const notes = [];
    const evaluation = pgnEval(scoreAt(game, index + 1)?.text);
    if (evaluation) notes.push(`[%eval ${evaluation}]`);
    if (Number.isFinite(game.move_clocks?.[index])) notes.push(`[%clk ${pgnClock(game.move_clocks[index])}]`);
    if (kind) notes.push(`${JUDGEMENTS[kind].name}.${best && !isBest ? ` ${best} was best.` : ""}`);
    if (notes.length) tokens.push(`{ ${notes.join(" ")} }`);
    interrupted = notes.length > 0;
    if (!white) number += 1;
  });
  tokens.push(game.result || "*");

  const lines = [];
  let line = "";
  for (const token of tokens) {
    if (line && line.length + token.length + 1 > 79) {
      lines.push(line);
      line = token;
    } else {
      line = line ? `${line} ${token}` : token;
    }
  }
  lines.push(line);
  return `${tags.map(([name, value]) => `[${name} ${quote(value)}]`).join("\n")}\n\n${lines.join("\n")}\n`;
}

function downloadPgn() {
  const game = state.games.get(state.selectedId);
  if (!game?.moves?.length) return;
  const slug = (name) => String(name ?? "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  const name = [game.white, game.black].map(slug).filter(Boolean).join("-") || "game";
  const url = URL.createObjectURL(new Blob([gamePgn(game)], { type: "application/x-chess-pgn" }));
  el("a", { href: url, download: `${name}.pgn` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* Rendering */

const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9 };

function materialBalance(squares) {
  let balance = 0;
  for (const ch of squares.values()) {
    const value = PIECE_VALUES[ch.toLowerCase()] ?? 0;
    balance += ch === ch.toUpperCase() ? value : -value;
  }
  return balance;
}

function renderPlayers(game) {
  const { squares, turn } = parseFen(game?.fen);
  const balance = materialBalance(squares);
  const sides = [
    { key: "white", label: "White", color: "w" },
    { key: "black", label: "Black", color: "b" },
  ];
  const [bottom, top] = boardView.flipped ? [sides[1], sides[0]] : sides;
  for (const [node, side] of [[$("player-top"), top], [$("player-bottom"), bottom]]) {
    if (!game) {
      node.replaceChildren();
      continue;
    }
    const seconds = game.clocks?.[side.key];
    const text = formatClock(seconds);
    const title = game.titles?.[side.key];
    const rating = game.ratings?.[side.key];
    const toMove = game.result === "*" && turn === side.color;
    const ahead = side.color === "w" ? balance : -balance;
    node.dataset.toMove = String(toMove);
    node.dataset.low = String(text !== null && seconds < LOW_TIME_SECONDS);
    node.replaceChildren(
      el(
        "span",
        { class: "player-name" },
        el("span", { class: "sr-only", text: `${side.label}${toMove ? ", to move" : ""}: ` }),
        title && title !== "?" ? el("span", { class: "player-meta", text: `${title} ` }) : "",
        game[side.key] || side.label,
        rating && rating !== "?" ? el("span", { class: "player-meta", text: ` ${rating}` }) : "",
        ahead > 0 ? el("span", { class: "player-meta", title: `Ahead by ${ahead} in material`, text: ` +${ahead}` }) : "",
      ),
      text === null
        ? ""
        : el(
            "span",
            { class: "player-clock", "data-clock": side.key },
            el("span", { "aria-hidden": "true", text }),
            el("span", { class: "sr-only", text: spokenClock(seconds) }),
          ),
    );
  }
  renderClocks();
}

function renderClocks(game = state.games.get(state.selectedId)) {
  const turn = game?.fen.split(" ")[1] === "b" ? "black" : "white";
  const sample = game?.clocks?.[turn];
  if (!game || !Number.isFinite(sample)) {
    state.clock = null;
    return;
  }

  const running = game.result === "*" && game.moves?.length && !game.public_game && navigator.onLine &&
    state.link === "open" && state.status.state === "connected";
  const now = performance.now();
  const key = JSON.stringify([game.id, game.fen, sample]);
  if (state.clock?.key !== key) {
    const age = Math.max(0, Date.now() - Date.parse(game.clock_since ?? game.received_at));
    state.clock = { key, elapsed: running && Number.isFinite(age) ? age : 0, started: running ? now : null };
  }
  const clock = state.clock;
  if (!running && clock.started !== null) {
    clock.elapsed += now - clock.started;
    clock.started = null;
  } else if (running && clock.started === null) {
    clock.started = now;
  }
  // Earlier positions show their recorded clocks, which never count down.
  if (state.ply !== null) return;
  const elapsed = clock.elapsed + (clock.started === null ? 0 : now - clock.started);
  const seconds = Math.max(0, Math.ceil(sample - elapsed / 1000));
  const node = document.querySelector(`[data-clock="${turn}"]`);
  if (!node) return;
  const text = formatClock(seconds);
  if (node.firstElementChild.textContent !== text) {
    node.firstElementChild.textContent = text;
    node.lastElementChild.textContent = spokenClock(seconds);
  }
  node.parentElement.dataset.low = String(seconds < LOW_TIME_SECONDS);
}

function renderEval(game) {
  const top = game?.lines?.[0];
  $("evalbar-white").parentElement.dataset.unknown = String((browseMode || mirror.active || Boolean(game?.reviewing)) && !top);
  const share = top ? whiteShare(top.eval) : 0.5;
  $("evalbar-white").style.transform = `scaleY(${share.toFixed(3)})`;
}

const EMPTY_LINES_TEXT = {
  searching: "Searching the current position.",
  paused: "Analysis paused.",
  unavailable: "Engine analysis is unavailable for this game.",
  cloud_waiting: "Checking remote analysis for this position.",
  cloud_missing: "No remote analysis found for this position.",
};

function engineMeta(analysis, depth) {
  if (depth === null) return analysis === "unavailable" ? "Engine unavailable" : "";
  if (analysis === "searching") return `Depth ${depth} and searching`;
  if (analysis === "restoring") return `Saved depth ${depth}`;
  if (analysis === "complete") return `Depth ${depth}, search complete`;
  if (analysis === "paused") return `Paused at depth ${depth}`;
  if (analysis === "unavailable") return `Depth ${depth}, engine unavailable`;
  return `Depth ${depth}`;
}

const countFormat = new Intl.NumberFormat();
const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

function playRate(count, total) {
  const share = count / total;
  return share > 0 && share < 0.001 ? `<${percentFormat.format(0.001)}` : percentFormat.format(share);
}

function renderMasters(game) {
  const masters = game?.masters;
  $("masters").hidden = !masters?.games;
  if (!masters?.games) return;
  const { games, moves } = masters;
  $("masters-total").textContent = `${countFormat.format(games)} ${games === 1 ? "game" : "games"}`;
  $("masters-moves").replaceChildren(
    ...Object.values(moves).slice(0, 3).map(({ move, games: count }) =>
      el("li", {}, el("strong", { text: move }), el("span", { text: playRate(count, games) })),
    ),
  );
}

function renderLines(game) {
  const list = $("lines");
  const lines = game?.lines ?? [];
  // Older servers omit analysis_state; treat empty lines on a live game as a search in progress.
  const link = $("lichess-link");
  link.hidden = !game;
  if (game) {
    const variant = game.variant && game.variant !== "standard" ? `${game.variant}/` : "";
    link.href = `https://lichess.org/analysis/${variant}${encodeURI(game.fen.replaceAll(" ", "_"))}`;
  }
  const analysis = game?.analysis_state ?? (game && browseMode ? "cloud_waiting" :
    game && game.result === "*" && !lines.length ? "searching" : null);
  const searchState = (state.link === "lost" || publisherOffline()) && ["searching", "restoring"].includes(analysis) ? "paused" : analysis;
  list.dataset.searching = String(Boolean(game) && !lines.length && ["searching", "cloud_waiting"].includes(searchState));
  const cloudAction = $("cloud-action");
  if (cloudAction) {
    cloudAction.hidden = !(searchState === "cloud_retry" || (searchState === "cloud_missing" && game.variant === "standard" &&
      !disabledSources.includes("online")));
    cloudAction.textContent = searchState === "cloud_retry" ? "Try again" : "Run free analysis";
  }

  if (!game) {
    $("engine-meta").textContent = "";
    list.replaceChildren(el("li", { class: "lines-empty", text: "Engine lines appear once a game arrives." }));
    return;
  }

  const depths = lines.map((line) => line.depth).filter((d) => typeof d === "number");
  const depth = depths.length ? Math.max(...depths) : null;
  const best = lines[0];
  $("engine-meta").textContent = !game.provider || !best ? engineMeta(searchState, depth) :
    typeof best.depth === "number" ? `Depth ${best.depth}, ${game.provider}` : `Exact, ${game.provider}`;

  if (!lines.length) {
    const text = game.analysis_message ?? EMPTY_LINES_TEXT[searchState] ?? "No engine lines for this position yet.";
    list.replaceChildren(el("li", { class: "lines-empty", text }));
    return;
  }

  list.replaceChildren(
    ...lines.map((line, index) => {
      const played = game.masters?.moves[line.uci];
      return el(
        "li",
        { class: index === 0 ? "line line-best" : "line" },
        el("div", { class: "line-key" },
          index === 0 ? el("span", { class: "line-label", text: "Best move" }) : "",
          el("strong", { class: "line-move", text: line.move || "" }),
          el("span", { class: "line-eval", text: displayEval(line.eval) }),
        ),
        el("span", { class: "line-pv", text: line.pv || "No moves in this line" }),
        played ? el("span", {
          class: "line-depth",
          text: `Masters ${playRate(played.games, game.masters.games)}`,
          title: `${countFormat.format(played.games)} games`,
        }) : "",
        typeof line.depth === "number" && (line.depth !== best.depth || line.provider)
          ? el("span", { class: "line-depth", text: [`Depth ${line.depth}`, line.provider].filter(Boolean).join(", ") })
          : "",
      );
    }),
  );
}

let movesKey = null;

function fillMove(button, san, kind) {
  button.replaceChildren(san, ...(kind ? [
    el("span", { class: "mv-glyph", "data-kind": kind, "aria-hidden": "true", text: JUDGEMENTS[kind].glyph }),
    el("span", { class: "sr-only", text: `, ${kind}` }),
  ] : []));
}

// Updates arrive often, so change only the cells that differ. Replacing the list
// under the pointer would drop clicks, hover, and keyboard focus.
function patchMoves(list, game, kinds, current) {
  const key = JSON.stringify([game.id, game.starting_turn, game.first_move]);
  const known = movesKey?.key === key && movesKey.moves.every((san, index) => san === game.moves[index]);
  if (!known || movesKey.moves.length > game.moves.length) {
    list.replaceChildren();
    movesKey = { key, moves: [], kinds: [], buttons: [], rows: [], current: -1 };
  }
  const offset = game.starting_turn === "black" ? 1 : 0;
  game.moves.forEach((san, index) => {
    if (index < movesKey.moves.length) {
      if (movesKey.kinds[index] !== kinds[index]) fillMove(movesKey.buttons[index], san, kinds[index]);
      movesKey.kinds[index] = kinds[index];
      return;
    }
    const button = el("button", { class: "mv", type: "button", "data-ply": index + 1 });
    fillMove(button, san, kinds[index]);
    const row = Math.floor((index + offset) / 2);
    if (!movesKey.rows[row]) {
      const number = el("span", { class: "no", text: String(row + (game.first_move ?? 1)) });
      movesKey.rows[row] = el("li", {}, number, el("span", { class: "mv" }), el("span", { class: "mv" }));
      list.append(movesKey.rows[row]);
    }
    movesKey.rows[row].children[1 + ((index + offset) % 2)].replaceWith(button);
    movesKey.moves.push(san);
    movesKey.kinds.push(kinds[index]);
    movesKey.buttons.push(button);
  });
  if (movesKey.current !== current) {
    movesKey.buttons[movesKey.current]?.removeAttribute("aria-current");
    movesKey.buttons[current]?.setAttribute("aria-current", "true");
    movesKey.current = current;
  }
}

let followMoves = true;
let scrollQueued = false;
let autoScrollTop = null;

// Scroll in the next frame so reading the list's size doesn't force an extra layout.
function queueMoveScroll() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const list = $("moves");
    if (state.ply === null) {
      if (followMoves) {
        list.scrollTop = list.scrollHeight;
        autoScrollTop = list.scrollTop;
      }
      return;
    }
    const node = list.querySelector('[aria-current="true"]');
    if (node && (node.offsetTop < list.scrollTop || node.offsetTop + node.offsetHeight > list.scrollTop + list.clientHeight)) {
      list.scrollTop = node.offsetTop - list.clientHeight / 2;
    }
  });
}

function renderMoves(game, switched) {
  const list = $("moves");
  $("opening").textContent = game?.opening || "";
  const moves = game?.moves ?? [];
  const live = state.ply === null;
  if (switched) followMoves = true;
  $("move-nav").hidden = !moves.length;
  $("move-prev").disabled = (state.ply ?? moves.length) <= 0;
  $("move-next").disabled = live;
  $("move-live").hidden = live;

  if (!moves.length) {
    movesKey = null;
    summaryKey = null;
    $("review-summary").hidden = true;
    $("phase-accuracy").hidden = true;
    list.replaceChildren(el("li", { class: "moves-empty", text: game ? "No moves yet." : "Moves appear once a game arrives." }));
    return;
  }

  const scores = Array.from({ length: moves.length + 1 }, (_, ply) => scoreAt(game, ply));
  const judged = moves.map((_, index) => judgeMove(game, index, scores[index], scores[index + 1]));
  renderSummary(game, scores.map((score) => score?.text ?? null), judged);
  patchMoves(list, game, judged.map(({ kind }) => kind), live ? moves.length - 1 : state.ply - 1);
  queueMoveScroll();
}

let summaryKey = null;
let phaseSummary = null;

function renderPhaseAccuracy(game, scores, parsed) {
  const plies = historyFor(game);
  const status = $("phase-status");
  const table = $("phase-table");
  if (plies.length !== scores.length) {
    table.hidden = true;
    status.hidden = false;
    status.textContent = "Game phases are unavailable.";
    return;
  }
  table.hidden = false;
  status.hidden = true;
  if (phaseSummary?.plies === plies && scores.every((score, ply) => score === phaseSummary.scores[ply])) return;
  const starts = state.history.phaseStarts ??= broadcastApi.phaseStarts(plies);
  const rows = [];
  for (const [index, [name, start]] of starts.entries()) {
    // Assign each move to the phase of the resulting position. Include its prior evaluation.
    const from = Math.max(0, start - 1);
    const to = (starts[index + 1]?.[1] ?? scores.length) - 1;
    if (to <= from) continue;
    const accuracy = gameAccuracy(parsed.slice(from, to + 1), from % 2 === 0);
    rows.push(el("tr", {}, el("th", { scope: "row", text: name }),
      ...["white", "black"].map((side) => el("td", {
        text: accuracy[side] === undefined ? "" : `${accuracy[side]}%`,
      }))));
  }
  table.tBodies[0].replaceChildren(...rows);
  phaseSummary = { plies, scores };
}

// Accuracy needs an evaluation for every position, as on Lichess.
function renderSummary(game, scores, judged) {
  const parsed = scores.map(parseScore);
  const summary = $("review-summary");
  const rows = [];
  const complete = parsed.every(Boolean);
  const phases = $("phase-accuracy");
  phases.hidden = !complete || scores.length < 3 || Boolean(game.starting_fen) ||
    (game.variant ?? "standard") !== "standard";
  if (!phases.hidden && phases.open && broadcastApi) renderPhaseAccuracy(game, scores, parsed);
  if (complete) {
    const accuracy = gameAccuracy(parsed, startsWhite(game));
    for (const side of ["white", "black"]) {
      if (accuracy[side] === undefined) continue;
      const white = side === "white";
      const counts = Object.keys(JUDGEMENTS).map((kind) => {
        const count = judged.filter((move, index) => move.kind === kind && ((index % 2 === 0) === startsWhite(game)) === white).length;
        return count ? `${count} ${count === 1 ? kind : kind.replace(/y$/, "ie")}${count === 1 ? "" : "s"}` : null;
      }).filter(Boolean);
      rows.push([game[side] || (white ? "White" : "Black"), `${accuracy[side]}% accuracy`, counts.join(", ") || "No errors"]);
    }
  }
  const key = JSON.stringify(rows);
  if (key === summaryKey) return;
  summaryKey = key;
  summary.hidden = !rows.length;
  summary.replaceChildren(...rows.map(([name, accuracy, errors]) => el("li", {},
    el("span", { class: "summary-name", text: name }),
    el("strong", { text: accuracy }),
    el("span", { class: "summary-errors", text: errors }),
  )));
}

let freshnessKey = null;

function renderFreshness() {
  const game = state.games.get(state.selectedId);
  const node = $("freshness");
  if (!game) {
    const text = browseMode ? state.context.round ?? "" : "Games appear here as soon as the broadcast sends one.";
    freshnessKey = null;
    if (node.textContent !== text || node.childElementCount) node.textContent = text;
    return;
  }
  const received = new Date(game.received_at);
  const count = game.moves?.length ?? 0;
  const paused = state.link === "lost" || state.status.state === "reconnecting";
  const reviewing = state.ply !== null;
  const result = game.result !== "*" ? `${RESULT_TEXT[game.result] ?? game.result}. ` : "";
  const san = reviewing ? historyFor(game)?.[state.ply]?.label : count ? game.last_move ?? game.moves[count - 1] : null;
  let updated = Number.isNaN(received.getTime()) ? "" :
    `${browseMode ? "Checked" : "Updated"} ${ago(Date.now() - received.getTime())}, at ${clockTime(received)}.`;
  if (reviewing) {
    const verdict = state.ply ? judgeMove(game, state.ply - 1) : null;
    updated = verdict?.kind
      ? `${JUDGEMENTS[verdict.kind].name}.${verdict.best && !verdict.isBest ? ` ${verdict.best} was best.` : ""}`
      : verdict?.isBest ? "Best move." : san ? "" : "Viewing the starting position.";
  }
  // This runs every second; skip the DOM when the visible text is unchanged.
  const key = JSON.stringify([result, san, updated, paused, reviewing]);
  if (key === freshnessKey) return;
  freshnessKey = key;
  node.replaceChildren(reviewing ? "" : result);
  if (san) node.append(reviewing ? "Viewing " : "Last move ", el("span", { class: "last-move", text: san }), ". ");
  node.append(updated);
  if (paused) node.append(" ", el("span", { class: "alert", text: "Updates paused until the connection recovers." }));
}

function savedLines(saved) {
  return saved?.[1] ? [{ eval: saved[0], move: saved[1], depth: saved[2], pv: saved[1] }] : [];
}

function publishedLines(game, ply) {
  if (!game || (game.public_game && game.result === "*")) return [];
  const published = (mirror.active ? mirror.retained : browsePublisher.games).get(game.publisher_id ?? game.id);
  if (!published || published.starting_fen !== game.starting_fen || published.moves.length < ply ||
      !game.moves.slice(0, ply).every((san, index) => san === published.moves[index])) return [];
  return published.moves.length === ply ? published.lines ?? [] : savedLines(published.evals?.[ply]);
}

const nativeOnline = () => mirror.active ? mirror.online : browsePublisher.online;

function withExact(game) {
  if (!game || game.terminal || (game.public_game && game.result === "*")) return game;
  const exact = exactEvals.get(exactKey(game));
  if (!exact) return game;
  const [best, ...alternatives] = exact.lines;
  const engine = game.lines?.[0];
  const lines = engine?.move === best.move && engine.pv?.length > best.pv.length ?
    [{ ...best, pv: engine.pv }, ...alternatives] : exact.lines;
  return { ...game, ...exact, lines, exact_analysis: true };
}

function withRemote(game) {
  if (!game) return game;
  const remote = cloudViews.get(cloudKey(game));
  if (!remote) return withExact(game);
  return withExact({ ...game, ...remote, ...(!remote.lines.length && game.local_lines?.length ?
    { lines: game.local_lines, provider: "Flagfall Stockfish" } : {}) });
}

// The game as shown: the live position, or an earlier one while reviewing.
function viewedGame() {
  const game = state.games.get(state.selectedId) ?? null;
  const entry = state.ply === null ? null : historyFor(game)?.[state.ply];
  if (!entry || state.ply >= game.moves.length || entry.fen !== state.review.fen) {
    leaveReview();
    if ((browseMode || mirror.active) && game) {
      const lines = publishedLines(game, game.moves.length);
      if (lines.length && nativeOnline()) {
        const native = mirror.retained.get(game.publisher_id ?? game.id);
        return withExact({ ...game, lines, masters: native?.moves.length === game.moves.length ? native.masters : game.masters,
          published_analysis: true, provider: "Flagfall Stockfish", analysis_state: native?.analysis_state ?? "complete" });
      }
      if (lines.length) return withRemote({ ...game, local_lines: lines });
    }
    if (game && !browseMode && !publisherOffline()) {
      return withExact({ ...game, variant: game.variant ?? "standard", published_analysis: true });
    }
    return withRemote(game);
  }
  // Each side's clock as it stood after its last move up to this point.
  const clocks = { white: null, black: null };
  for (let index = 0; index < state.ply; index++) {
    const clock = game.move_clocks?.[index];
    if (Number.isFinite(clock)) clocks[(index % 2 === 0) === startsWhite(game) ? "white" : "black"] = clock;
  }
  return withRemote({
    ...game, ...state.review, reviewing: true, variant: game.variant ?? "standard", fen: entry.fen,
    last_move: entry.label, last_move_uci: entry.uci, moves: game.moves.slice(0, state.ply),
    terminal: entry.terminal, clocks, masters: null, prefer_local: browseMode || mirror.active ? nativeOnline() : !publisherOffline(),
  });
}

function analyseReview(game, fen) {
  const lines = browseMode || mirror.active ? publishedLines(game, state.ply) : savedLines(game.evals?.[state.ply]);
  cloudViews.delete(cloudKey({ id: game.id, fen }));
  state.review = {
    fen, lines, local_lines: lines, analysis_state: "cloud_waiting",
    provider: lines.length ? "Flagfall Stockfish" : undefined, analysis_message: undefined,
  };
  renderGame(false);
  broadcastApi.choose(viewedGame(), false, true);
}

function checkPublishedTablebase() {
  const game = viewedGame();
  // Keep the replay bundle lazy until the board is small enough for a tablebase.
  if (disabledSources.includes("tablebase") || !game?.published_analysis || game.terminal ||
      game.fen.split(" ", 1)[0].replace(/[^a-z]/gi, "").length > 8) return;
  loadBroadcasts().then((api) => api.choose(game)).catch(() => {});
}

function leaveReview() {
  if (state.ply === null) return;
  state.ply = null;
  state.review = null;
  followMoves = true;
  clearAnnotations();
  if (broadcastApi) {
    if ((browseMode || mirror.active) && state.selectedId) broadcastApi.choose(state.games.get(state.selectedId), false, true);
    else {
      broadcastApi.cancelAnalysis();
      checkPublishedTablebase();
    }
  }
}

async function review(ply) {
  const id = state.selectedId;
  const count = state.games.get(id)?.moves?.length ?? 0;
  if (!count || ply === null || ply >= count) {
    leaveReview();
    renderGame(false);
    return;
  }
  try {
    await loadBroadcasts();
  } catch {
    announce("Earlier moves could not load.");
    return;
  }
  // Live updates may have replaced the game object while the module loaded.
  const game = state.games.get(state.selectedId);
  if (state.selectedId !== id || !game) return;
  ply = Math.max(0, ply);
  const entry = historyFor(game)?.[ply];
  if (!entry) return;
  if (state.ply !== ply) clearAnnotations();
  state.ply = ply;
  analyseReview(game, entry.fen);
  announce(entry.label ? `Viewing ${entry.label}.` : "Viewing the starting position.");
}

function renderGame(switched = false) {
  const game = state.games.get(state.selectedId) ?? null;
  const view = viewedGame();
  const round = state.context.round || (game?.round && game.round !== "?" ? `round ${game.round}` : "");
  $("game-title").textContent = game
    ? `${game.white || "White"} v ${game.black || "Black"}`
    : state.context.emptyTitle ?? "Waiting for a game";
  document.title = game ? `Flagfall: ${game.white} v ${game.black}${round ? `, ${round}` : ""}` : "Flagfall";
  if (game && round) $("game-title").append(el("span", { class: "sr-only", text: `, ${round}` }));
  boardView.render(view);
  renderPlayers(view);
  renderEval(view);
  renderLines(view);
  renderMasters(view);
  renderMoves(game, switched);
  renderFreshness();
}

function roundKey(round) {
  return String(round ?? "")
    .split(".")
    .map((part) => part.padStart(6, "0"))
    .join(".");
}

function renderGames() {
  const games = [...state.games.values()].sort(
    (a, b) => roundKey(a.round).localeCompare(roundKey(b.round)) || a.id.localeCompare(b.id),
  );
  $("games").hidden = games.length < 2 && !(browseMode && state.context.round);
  $("follow").hidden = !state.pinned;
  if (browseMode) {
    renderRoundGames(games);
    return;
  }
  $("game-list").replaceChildren(
    ...games.map((game) => {
      const live = game.result === "*";
      const button = el(
        "button",
        { type: "button", "aria-pressed": String(game.id === state.selectedId), "data-id": game.id },
        el("span", { text: `${game.white || "White"} v ${game.black || "Black"}` }),
        el("span", { class: "g-state", "data-live": String(live), text: live ? "Live" : game.result }),
        el("span", { class: "g-round", text: game.round ? `Round ${game.round}` : "Round unknown" }),
      );
      return el("li", {}, button);
    }),
  );
}

function renderRoundGames(games) {
  const list = $("game-list");
  list.dataset.mode = "round";
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  const tabStop = games.some((game) => game.id === focused) ? focused : state.selectedId;
  const top = list.scrollTop;
  list.replaceChildren(...games.map((game, index) => {
    const live = game.result === "*" && Boolean(game.moves.length);
    const turn = game.fen.split(" ")[1] === "b" ? "black" : "white";
    const result = live ? "Live" : game.result === "*" ? "Not started" : game.result;
    const players = ["white", "black"].map((side) => el("span", {
      class: "table-player", "data-to-move": String(live && side === turn),
    },
    el("span", { class: "table-dot", "data-black": String(side === "black"), "aria-hidden": "true" }),
    el("span", { class: "table-name", text: [game.titles[side], game[side]].filter(Boolean).join(" ") }),
    el("span", { text: live ? formatClock(game.clocks[side]) : null, "aria-hidden": "true" })));
    const button = el("button", {
      type: "button", "data-id": game.id, tabindex: game.id === tabStop ? 0 : -1,
      "aria-label": `Board ${index + 1}: ${game.white} v ${game.black}, ${result}`,
      "aria-pressed": String(game.id === state.selectedId),
    }, el("span", { class: "table-number", text: index + 1 }), el("span", { class: "table-players" }, ...players),
    el("span", { class: "g-state", "data-live": String(live), text: result }));
    return el("li", {}, button);
  }));
  if (!games.length && state.context.round) list.append(el("li", { class: "lines-empty", text: "Pairings haven't been published yet." }));
  list.scrollTop = top;
  if (focused) [...list.querySelectorAll("button")].find((button) => button.dataset.id === focused)?.focus({ preventScroll: true });
}

function renderLink() {
  let title;
  let detail;
  let alert;
  if (state.link === "connecting") {
    title = "Connecting";
    detail = browseMode ? "Opening the Lichess feed." : "Opening the event stream.";
    alert = false;
  } else if (state.link === "lost") {
    title = "Viewer disconnected";
    detail = "Reconnecting to the feed.";
    alert = true;
  } else {
    title = STATUS_TITLES[state.status.state] ?? state.status.state;
    detail = state.status.message;
    alert = ["reconnecting", "publisher_offline", "unavailable"].includes(state.status.state);
  }
  $("link").dataset.alert = String(alert);
  if ($("link-state").textContent !== title) $("link-state").textContent = title;
  if ($("link-detail").textContent !== detail) $("link-detail").textContent = detail;
  renderFreshness();
  renderClocks();
}

/* Selection */

function latestGameId() {
  const games = [...state.games.values()];
  const live = games.filter((game) => game.result === "*");
  const pool = live.length ? live : games;
  pool.sort((a, b) => b._movedAt - a._movedAt || roundKey(b.round).localeCompare(roundKey(a.round)));
  return pool[0]?.id ?? null;
}

function select(id, { pinned }) {
  const switched = id !== state.selectedId;
  state.selectedId = id;
  if (switched) {
    leaveReview();
    clearAnnotations();
  }
  state.pinned = pinned;
  renderGames();
  renderGame(switched);
  if (!browseMode && state.ply === null) checkPublishedTablebase();
}

/* Events */

function announce(text) {
  $("announcer").textContent = text;
}

let broadcasts;

function loadBroadcasts() {
  broadcasts ??= import("./broadcasts.js").then(({ setupBroadcasts }) => setupBroadcasts({
    el,
    announce,
    championship: !browseMode,
    disabledSources: () => disabledSources,
    mirrorGames,
    selected: viewedGame,
    setContext(context) {
      Object.assign(state.context, context);
      if (context.name) {
        $("event-name").textContent = context.name;
        $("event-switch").title = context.name;
      }
      renderGames();
      renderGame();
    },
    setStatus(status, message) {
      state.link = "open";
      state.status = { state: status, message };
      renderLink();
    },
    setAnalysis(game, result) {
      const top = result.lines?.[0];
      if (top) cloudEvals.set(cloudKey(game), { text: top.eval, best: top.move, source: evaluationSources[result.provider] });
      const analysis = { analysis_state: result.state, analysis_message: result.message, lines: result.lines, provider: result.provider };
      if (top && result.provider === "Lichess tablebase") exactEvals.set(exactKey(game), analysis);
      if (game.published_analysis && !top) return;
      if (!game.published_analysis) cloudViews.set(cloudKey(game), analysis);
      const view = viewedGame();
      renderEval(view);
      renderLines(view);
      renderMoves(state.games.get(state.selectedId), false);
      renderFreshness();
    },
    present(games, preferred) {
      const list = [...games.values()];
      for (const entry of list) {
        const previous = state.games.get(entry.id);
        if (previous?.fen === entry.fen && previous.clocks.white === entry.clocks.white &&
            previous.clocks.black === entry.clocks.black) {
          entry.clock_since = previous.clock_since ?? previous.received_at;
        }
      }
      const game = games.get(preferred) ?? list.find((entry) => entry.result === "*" && entry.moves.length) ?? list[0];
      const previous = state.games.get(game?.id);
      const changed = game?.fen !== previous?.fen || game?.last_move_uci !== previous?.last_move_uci;
      state.games = games;
      if (game && previous && !changed) {
        Object.assign(game, { lines: previous.lines, analysis_state: previous.analysis_state,
          analysis_message: previous.analysis_message, provider: previous.provider });
      }
      if (changed && state.ply === null) clearAnnotations();
      select(game?.id ?? null, { pinned: false });
      if (preferred && !games.has(preferred) && game) announce("That board left the round. Showing the first available game.");
      return game;
    },
  })).then((api) => {
    broadcastApi = api;
    return api;
  }, (error) => {
    broadcasts = null;
    throw error;
  });
  return broadcasts;
}

function onGame(game) {
  const previous = state.games.get(game.id);
  const moveCount = game.moves?.length ?? 0;
  const moved = !previous || previous.fen !== game.fen || previous.last_move_uci !== game.last_move_uci;
  const receivedAt = Date.parse(game.received_at);
  game._movedAt = moved ? (Number.isNaN(receivedAt) ? Date.now() : receivedAt) : previous._movedAt;
  state.games.set(game.id, game);

  const stay = (state.pinned || state.ply !== null) && state.games.has(state.selectedId);
  const target = stay ? state.selectedId : latestGameId();
  if (target !== state.selectedId) {
    select(target, { pinned: state.pinned });
    return;
  }
  if (game.id === state.selectedId) {
    if (moved && state.ply === null) clearAnnotations();
    if (moved || previous?.received_at !== game.received_at || previous?.result !== game.result ||
        previous?.clocks?.white !== game.clocks?.white || previous?.clocks?.black !== game.clocks?.black ||
        previous?.opening !== game.opening) {
      renderGame(false);
    } else if (state.ply === null) {
      const view = viewedGame();
      renderEval(view);
      renderLines(view);
      renderMoves(game, false);
      if (Boolean(previous?.masters) !== Boolean(game.masters)) renderMasters(game);
    } else {
      renderMoves(game, false);
    }
    if (state.ply !== null) {
      const saved = game.evals?.[state.ply];
      const old = previous?.evals?.[state.ply];
      if (saved?.[0] !== old?.[0] || saved?.[1] !== old?.[1] || saved?.[2] !== old?.[2]) {
        analyseReview(game, state.review.fen);
      }
    }
    if (previous && moveCount > (previous.moves?.length ?? 0)) {
      announce(`Played ${game.last_move ?? game.moves[moveCount - 1]}.`);
    }
    if (previous && previous.result === "*" && game.result !== "*") {
      announce(`Game over. ${RESULT_TEXT[game.result] ?? game.result}.`);
    }
    if (moved && state.ply === null) checkPublishedTablebase();
  }
  if (!previous || previous.result !== game.result) renderGames();
}

function mirrorGames(games) {
  if (!mirror.active) return null;
  for (const game of games.values()) {
    const previous = state.games.get(game.id);
    if (previous?._nativeFallback && previous.starting_fen === game.starting_fen &&
        game.moves.every((san, ply) => san === previous.moves[ply]) && (previous.moves.length > game.moves.length ||
        (previous.moves.length === game.moves.length && previous.result !== "*" && game.result === "*"))) {
      continue;
    }
    syncMirrorEvals(game);
    if (previous?.fen === game.fen) {
      const searching = ["searching", "restoring"].includes(previous.analysis_state);
      Object.assign(game, {
        lines: previous.lines, analysis_state: searching ? "paused" : previous.analysis_state,
        analysis_message: previous.analysis_message, provider: previous.provider,
        masters: game.masters ?? previous.masters,
      });
      if (previous.clocks.white === game.clocks.white && previous.clocks.black === game.clocks.black) {
        game.clock_since = previous.clock_since ?? previous.received_at;
      }
    }
    onGame(game);
  }
  mirror.games = games;
  return state.games.get(state.selectedId) ?? null;
}

function syncMirrorEvals(game) {
  if (!game?.evals) return false;
  const saved = mirror.retained.get(game.publisher_id ?? game.id);
  if (!saved?.evals || saved.starting_fen !== game.starting_fen) return false;
  const divergedAt = saved.moves.findIndex((san, ply) => san !== game.moves[ply]);
  const matchedPlies = divergedAt === -1 ? saved.moves.length : divergedAt;
  const evals = game.evals.map((entry, ply) => ply <= matchedPlies ? saved.evals[ply] ?? entry : entry);
  if (JSON.stringify(game.evals) === JSON.stringify(evals)) return false;
  game.evals = evals;
  return true;
}

function championshipFeed(games) {
  return [...games.values()].every((game) => /^FIDE World Chess Championship 2026$/i.test(game.event ?? "") || mirror.games.has(game.id));
}

async function startMirror() {
  if (mirror.active || mirror.starting) return;
  mirror.starting = true;
  let api;
  try {
    api = await loadBroadcasts();
  } catch {
    return;
  } finally {
    mirror.starting = false;
  }
  if (mirror.active || (state.status.state !== "publisher_offline" && (!hosted || state.status.state === "offline" || !championshipFeed(state.games)))) return;
  mirror.active = true;
  mirror.online = state.status.state === "connected";
  mirror.retained = new Map(state.games);
  api.startMirror();
}

function publisherCaughtUp() {
  for (const game of mirror.games.values()) {
    if (!game.moves.length) continue;
    const native = mirror.retained.get(game.id);
    if (!native) {
      // Another event can be published intentionally. An older round of this event must catch up.
      if (!mirror.retained.size || [...mirror.retained.values()].some(({ event }) => event === game.event)) return false;
    } else if (native.moves.length < game.moves.length ||
        (native.moves.length === game.moves.length && game.result !== "*" && native.result === "*")) {
      return false;
    }
  }
  return true;
}

function stopMirror() {
  if (!mirror.active) return;
  mirror.active = false;
  mirror.online = false;
  broadcastApi?.stopMirror();
  // The relay sends deltas, so its retained copies form the full roster on recovery.
  for (const game of mirror.retained.values()) {
    const previous = state.games.get(game.id);
    game._movedAt = previous?.fen === game.fen ? previous._movedAt : Date.parse(game.received_at) || Date.now();
  }
  state.games = mirror.retained;
  mirror.retained = new Map();
  mirror.games = new Map();
  const stay = (state.pinned || state.ply !== null) && state.games.has(state.selectedId);
  select(stay ? state.selectedId : latestGameId(), { pinned: state.pinned });
}

function updatePublishedAnalysis(update) {
  const game = state.games.get(state.selectedId);
  const ply = state.ply ?? game?.moves.length;
  const before = publishedLines(game, ply);
  const wasOnline = nativeOnline();
  update();
  const evalsChanged = mirror.active && syncMirrorEvals(game);
  const after = publishedLines(game, ply);
  if ((!before.length && !after.length) || (wasOnline === nativeOnline() && JSON.stringify(before) === JSON.stringify(after))) {
    if (mirror.active) renderMasters(viewedGame());
    if (evalsChanged) renderMoves(game, false);
    return;
  }
  const view = viewedGame();
  if (view?.reviewing) analyseReview(game, view.fen);
  else {
    renderEval(view);
    renderLines(view);
    renderMoves(game, false);
    if (mirror.active) renderMasters(view);
    if (view && (wasOnline !== nativeOnline() || Boolean(before.length) !== Boolean(after.length))) broadcastApi?.choose(view, false, true);
  }
}

function connect() {
  const stale = { state: "publisher_offline", message: "Waiting for the local engine" };
  let expiry;
  let statusKey;
  const firstSnapshot = browseMode ? null : setTimeout(() => showStatus(stale), 10_000);

  function showStatus(status) {
    const key = JSON.stringify(status);
    if (key === statusKey) return;
    statusKey = key;
    const offline = status.state === "publisher_offline";
    if (offline) showEngineLimits(null);
    if (browseMode) {
      updatePublishedAnalysis(() => { browsePublisher.online = !offline; });
      return;
    }
    state.link = "open";
    // The mirror reports its own status once it starts.
    if (offline && mirror.active) {
      if (hosted) updatePublishedAnalysis(() => { mirror.online = false; });
      return;
    }
    const changed = offline !== publisherOffline();
    state.status = status;
    if (offline) startMirror();
    else stopMirror();
    renderLink();
    const view = viewedGame();
    if (changed && view?.reviewing) analyseReview(state.games.get(view.id), view.fen);
    else renderLines(view);
  }

  connectRelay("/events", {
    onMessage({ status, engine, expiresIn, games, ids }) {
      clearTimeout(firstSnapshot);
      clearTimeout(expiry);
      expiry = expiresIn > 0 ? setTimeout(() => showStatus(stale), expiresIn) : null;
      const roster = new Set(ids);
      if (browseMode) {
        showStatus(status);
        if (games.length || browsePublisher.games.size !== roster.size) {
          updatePublishedAnalysis(() => {
            for (const game of games) browsePublisher.games.set(game.id, game);
            for (const id of browsePublisher.games.keys()) if (!roster.has(id)) browsePublisher.games.delete(id);
          });
        }
        return;
      }
      if (hosted && mirror.active) {
        const retained = new Map(mirror.retained);
        for (const game of games) retained.set(game.id, game);
        for (const id of retained.keys()) if (!roster.has(id)) retained.delete(id);
        if (status.state !== "offline" && (status.state === "publisher_offline" || championshipFeed(retained))) {
          updatePublishedAnalysis(() => {
            mirror.retained = retained;
            mirror.online = status.state !== "publisher_offline";
          });
          showEngineLimits(mirror.online ? engine : null);
          if (!mirror.games.size && mirror.online) for (const game of retained.values()) onGame({ ...game, _nativeFallback: true });
          return;
        }
        mirror.retained = retained;
        stopMirror();
        statusKey = null;
      }
      if (mirror.active) {
        for (const game of games) mirror.retained.set(game.id, game);
        for (const id of mirror.retained.keys()) if (!roster.has(id)) mirror.retained.delete(id);
        if (status.state !== "offline" && status.state !== "publisher_offline" && !publisherCaughtUp()) return;
      }
      const wasMirroring = mirror.active;
      showStatus(status);
      showEngineLimits(publisherOffline() ? null : engine);
      if (wasMirroring) {
        return;
      }
      for (const game of games) onGame(game);
      if (hosted && status.state !== "offline" && championshipFeed(state.games)) startMirror();
      let changed = false;
      for (const id of state.games.keys()) {
        if (!roster.has(id)) {
          state.games.delete(id);
          changed = true;
        }
      }
      if (!changed) return;
      if (state.pinned && state.games.has(state.selectedId)) renderGames();
      else select(latestGameId(), { pinned: false });
    },
    onClose() {
      clearTimeout(firstSnapshot);
      statusKey = null;
      showEngineLimits(null);
      if (browseMode) updatePublishedAnalysis(() => { browsePublisher.online = false; });
      else if (hosted && mirror.active) updatePublishedAnalysis(() => { mirror.online = false; });
      else if (!mirror.active) {
        state.link = "lost";
        renderLink();
        renderLines(viewedGame());
        if (!expiry) showStatus(stale);
      }
    },
  });
}

/* Start */

const boardView = createBoard({ canAnnotate: () => Boolean(state.selectedId), onFlip: () => renderGame(false) });
const { clearAnnotations } = boardView;

function step(delta) {
  const count = state.games.get(state.selectedId)?.moves?.length ?? 0;
  if (!count || (delta > 0 && state.ply === null)) return;
  review(Math.max(0, (state.ply ?? count) + delta));
}

// Fetch the review code when someone reaches for the moves, not on every page load.
for (const node of [$("moves"), $("move-nav")]) {
  for (const type of ["pointerenter", "focusin"]) {
    node.addEventListener(type, () => loadBroadcasts().catch(() => {}), { once: true });
  }
}

$("moves").addEventListener("scroll", (event) => {
  const list = event.currentTarget;
  // Only the viewer's own scrolling decides whether the list keeps following new moves.
  if (state.ply !== null || Math.abs(list.scrollTop - autoScrollTop) < 2) return;
  followMoves = list.scrollTop + list.clientHeight >= list.scrollHeight - 48;
}, { passive: true });

$("moves").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-ply]");
  if (button) review(Number(button.dataset.ply));
});
$("move-prev").addEventListener("click", () => step(-1));
$("move-next").addEventListener("click", () => step(1));
$("move-live").addEventListener("click", () => review(null));
$("pgn-download").addEventListener("click", downloadPgn);
$("analysis-sources").addEventListener("change", () => {
  disabledSources = sourceInputs.filter(({ checked }) => !checked).map(({ value }) => value);
  localStorage.setItem(sourcePreference, disabledSources.join(","));
  broadcastApi?.cancelAnalysis();
  cloudViews.clear();
  for (const [key, result] of cloudEvals) if (disabledSources.includes(result.source)) cloudEvals.delete(key);
  if (disabledSources.includes("tablebase")) exactEvals.clear();
  renderGame(false);
  const game = viewedGame();
  if (game?.published_analysis) checkPublishedTablebase();
  else if (game) broadcastApi?.choose(game, false, true);
});
$("phase-accuracy").addEventListener("toggle", async (event) => {
  const phases = event.currentTarget;
  if (!phases.open || phases.hidden) return;
  if (!broadcastApi) {
    $("phase-status").textContent = "Loading game phases.";
    try {
      await loadBroadcasts();
    } catch {
      $("phase-status").textContent = "Game phases could not load. Close and reopen to retry.";
      return;
    }
  }
  renderMoves(state.games.get(state.selectedId), false);
});
document.addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey ||
      $("event-dialog")?.open || event.target.closest("input, select, textarea")) return;
  event.preventDefault();
  step(event.key === "ArrowLeft" ? -1 : 1);
});

$("game-list").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-id]");
  if (!button) return;
  select(button.dataset.id, { pinned: !browseMode });
  if (browseMode) {
    loadBroadcasts().then(({ choose }) => choose(state.games.get(state.selectedId), true));
    if (matchMedia("(max-width: 880px)").matches) $("game-title").focus();
  } else if (mirror.active) broadcastApi?.choose(viewedGame(), false, true);
});

$("game-list").addEventListener("focusin", (event) => {
  if (!browseMode || !event.target.matches("button[data-id]")) return;
  for (const button of $("game-list").querySelectorAll("button")) button.tabIndex = button === event.target ? 0 : -1;
});

$("game-list").addEventListener("keydown", (event) => {
  if (!browseMode || !event.target.matches("button[data-id]")) return;
  const rows = [...$("game-list").querySelectorAll("button[data-id]")];
  const index = rows.indexOf(event.target);
  let next;
  if (event.key === "ArrowUp") next = rows[Math.max(0, index - 1)];
  else if (event.key === "ArrowDown") next = rows[Math.min(index + 1, rows.length - 1)];
  else if (event.key === "Home") next = rows[0];
  else if (event.key === "End") next = rows.at(-1);
  else if (/^\p{L}$/u.test(event.key) && !event.ctrlKey && !event.altKey && !event.metaKey) {
    const letter = event.key.toLocaleLowerCase();
    next = [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find(({ dataset }) => {
      const game = state.games.get(dataset.id);
      return [game.white, game.black].some((name) => name.toLocaleLowerCase().startsWith(letter));
    });
  }
  if (next) {
    event.preventDefault();
    next.focus();
  }
});

$("follow").addEventListener("click", () => {
  select(latestGameId(), { pinned: false });
  if (mirror.active) broadcastApi?.choose(viewedGame(), false, true);
});

renderGame(true);
renderLink();
setInterval(() => {
  renderFreshness();
  renderClocks();
}, 1000);
window.addEventListener("offline", () => renderClocks());
window.addEventListener("online", () => renderClocks());

function showBrowseError() {
  state.link = "open";
  state.status = { state: "unavailable", message: "Lichess browsing could not load." };
  renderLink();
}

$("event-switch")?.addEventListener("click", () => {
  loadBroadcasts().then(({ openDialog }) => openDialog()).catch(() => {
    $("event-results").textContent = "Lichess browsing could not load.";
    $("event-dialog").showModal();
  });
});

if (browseMode) loadBroadcasts().then(({ openRoute }) => openRoute()).catch(showBrowseError);
else if (hosted) startMirror();
connect();
