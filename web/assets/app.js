"use strict";

const FILES = "abcdefgh";
const SVG_NS = "http://www.w3.org/2000/svg";
const LOW_TIME_SECONDS = 300;
const params = new URLSearchParams(location.search);
const browseMode = ["broadcast", "round", "game"].some((name) => params.has(name));
const PIECE_NAMES = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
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

const state = {
  games: new Map(),
  selectedId: null,
  pinned: false,
  flipped: localStorage.getItem("flagfall.flipped") === "true",
  annotations: new Map(),
  annotationDrag: null,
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
const exactKey = (game, fen = game.fen) => `${game.variant ?? "standard"} ${fen}`;
let broadcastApi = null;
// While the championship publisher is offline, the browser follows Lichess itself.
// Games the relay still sends are kept aside for their saved evaluations.
const mirror = { active: false, starting: false, retained: new Map() };
const publisherOffline = () => mirror.active || state.status.state === "publisher_offline";
const browsePublisher = { online: false, games: new Map() };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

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

function displayEval(text) {
  return String(text ?? "").replace(/^(#?)-/, "$1\u2212");
}

// A tablebase win without a known mate distance: "TB 1-0" or "TB 0-1".
const TABLEBASE_WIN = /^TB (1-0|0-1)$/;

// Engine evaluations are read from White's point of view: "+0.45", "-1.20", "#3", "#-2".
function whiteShare(text) {
  const raw = String(text ?? "").trim();
  const won = raw.match(TABLEBASE_WIN);
  if (won) return won[1] === "1-0" ? 1 : 0;
  const mate = raw.match(/^[#M]\s*([+-]?)(\d+)|^([+-])[#M](\d+)/i);
  if (mate) return (mate[1] || mate[3]) === "-" ? 0 : 1;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) return 0.5;
  return 1 / (1 + Math.exp(-0.368 * value));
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
  const stored = game.evals?.[ply];
  if (stored) return { text: stored[0], best: stored[1] };
  if (ply === count) {
    const top = game.lines?.[0];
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

function judgeMove(game, index) {
  const before = scoreAt(game, index);
  const after = scoreAt(game, index + 1);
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

/* Position */

function parseFen(fen) {
  const [placement = "", turn = "w"] = String(fen ?? "").split(" ");
  const squares = new Map();
  placement.replace(/~|\[.*\]/g, "").split("/").forEach((row, index) => {
    let file = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) file += Number(ch);
      else {
        squares.set(FILES[file] + (8 - index), ch);
        file += 1;
      }
    }
  });
  return { squares, turn: turn === "b" ? "b" : "w" };
}

function describePosition(squares) {
  const groups = { w: {}, b: {} };
  for (const [square, ch] of squares) {
    const side = ch === ch.toUpperCase() ? "w" : "b";
    const name = PIECE_NAMES[ch.toLowerCase()];
    (groups[side][name] ??= []).push(square);
  }
  const order = ["king", "queen", "rook", "bishop", "knight", "pawn"];
  const side = (key, label) => {
    const parts = order
      .filter((name) => groups[key][name])
      .map((name) => `${name}${groups[key][name].length > 1 ? "s" : ""} ${groups[key][name].sort().join(" ")}`);
    return `${label}: ${parts.join(", ") || "no pieces"}.`;
  };
  return `${side("w", "White")} ${side("b", "Black")}`;
}

/* Rendering */

function buildBoard() {
  const board = $("board");
  const ranks = state.flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const files = state.flipped ? [...FILES].reverse() : [...FILES];
  const nodes = [];
  ranks.forEach((rank, row) => {
    files.forEach((file, col) => {
      const square = el("div", {
        class: "sq",
        "data-square": file + rank,
        "data-dark": (FILES.indexOf(file) + rank) % 2 === 1 ? "true" : "false",
      });
      if (col === 0) square.append(el("span", { class: "coord coord-rank", text: String(rank) }));
      if (row === 7) square.append(el("span", { class: "coord coord-file", text: file }));
      nodes.push(square);
    });
  });
  board.replaceChildren(...nodes, $("board-annotations"));
  document.querySelector(".board-wrap").dataset.flipped = String(state.flipped);
  $("flip").setAttribute("aria-pressed", String(state.flipped));
  renderAnnotations();
}

function squareCenter(square) {
  const file = FILES.indexOf(square[0]);
  const rank = Number(square[1]);
  return state.flipped ? [7.5 - file, rank - 0.5] : [file + 0.5, 8.5 - rank];
}

function annotationShape(key, color, preview = false) {
  const origin = key.slice(0, 2);
  const target = key.slice(2);
  const [x, y] = squareCenter(origin);
  const shape = document.createElementNS(SVG_NS, origin === target ? "circle" : "path");
  shape.dataset.color = color;
  if (preview) shape.classList.add("annotation-preview");
  if (origin === target) {
    shape.setAttribute("cx", x);
    shape.setAttribute("cy", y);
    shape.setAttribute("r", 0.41);
  } else {
    const [tx, ty] = squareCenter(target);
    const length = Math.hypot(tx - x, ty - y);
    const angle = (Math.atan2(ty - y, tx - x) * 180) / Math.PI;
    const neck = length - 0.4;
    shape.setAttribute("transform", `translate(${x} ${y}) rotate(${angle})`);
    shape.setAttribute("d", `M .25 -.075 H ${neck} V -.2 L ${length} 0 L ${neck} .2 V .075 H .25 A .075 .075 0 0 1 .25 -.075 Z`);
  }
  return shape;
}

function renderAnnotations() {
  const drag = state.annotationDrag;
  const preview = drag?.target ? drag.origin + drag.target : null;
  const shapes = [];
  for (const [key, color] of state.annotations) {
    if (key !== preview) shapes.push(annotationShape(key, color));
  }
  if (preview) shapes.push(annotationShape(preview, drag.color, true));
  $("board-annotations").replaceChildren(...shapes);
}

function clearAnnotations() {
  if (!state.annotations.size && !state.annotationDrag) return;
  state.annotations.clear();
  state.annotationDrag = null;
  renderAnnotations();
}

function pieceNode(ch) {
  return el("span", { class: "pc", "data-piece": `${ch === ch.toUpperCase() ? "w" : "b"}${ch.toUpperCase()}` });
}

function renderBoard(game) {
  const { squares, turn } = parseFen(game?.fen);
  const uci = game?.last_move_uci ?? "";
  const moved = new Set(uci.includes("@") ? [uci.slice(2)] : uci.length >= 4 ? [uci.slice(0, 2), uci.slice(2, 4)] : []);
  const lastSan = game?.last_move ?? "";
  const checkedKing = /[+#]$/.test(lastSan) ? (turn === "w" ? "K" : "k") : null;

  for (const node of $("board").querySelectorAll(".sq")) {
    const square = node.dataset.square;
    const ch = squares.get(square) ?? "";
    if (node.dataset.piece !== ch) {
      node.querySelector(".pc")?.remove();
      if (ch) node.append(pieceNode(ch));
      node.dataset.piece = ch;
    }
    if (moved.has(square)) {
      if (node.dataset.mark !== "move") node.dataset.mark = "move";
    } else if (node.dataset.mark) {
      delete node.dataset.mark;
    }
    const check = String(Boolean(checkedKing && ch === checkedKing));
    if (node.dataset.check !== check) node.dataset.check = check;
  }

  const board = $("board");
  if (!game) {
    board.setAttribute("aria-label", "Empty board");
    $("board-desc").textContent = "";
    return;
  }
  const mover = turn === "w" ? "White" : "Black";
  const moveCount = game.moves?.length ?? 0;
  const last = moveCount ? `after ${game.last_move ?? game.moves[moveCount - 1]}` : "at the start";
  board.setAttribute("aria-label", `Board ${last}. ${game.result === "*" ? `${mover} to move.` : ""}`.trim());
  $("board-desc").textContent = describePosition(squares);
}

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
  const [bottom, top] = state.flipped ? [sides[1], sides[0]] : sides;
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
  cloud_waiting: "Checking cloud analysis for this position.",
  cloud_missing: "Lichess cloud has no analysis for this position.",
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
    cloudAction.hidden = !(searchState === "cloud_retry" || (searchState === "cloud_missing" && game.variant === "standard"));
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

  const judged = moves.map((_, index) => judgeMove(game, index));
  const scores = Array.from({ length: moves.length + 1 }, (_, ply) => scoreAt(game, ply)?.text ?? null);
  renderSummary(game, scores, judged);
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
  const published = browsePublisher.games.get(game.publisher_id);
  if (!published || published.starting_fen !== game.starting_fen || published.moves.length < ply ||
      !game.moves.slice(0, ply).every((san, index) => san === published.moves[index])) return [];
  return published.moves.length === ply ? published.lines ?? [] : savedLines(published.evals?.[ply]);
}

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

// The game as shown: the live position, or an earlier one while reviewing.
function viewedGame() {
  const game = state.games.get(state.selectedId) ?? null;
  const entry = state.ply === null ? null : historyFor(game)?.[state.ply];
  if (!entry || state.ply >= game.moves.length || entry.fen !== state.review.fen) {
    leaveReview();
    if (browseMode && game) {
      const lines = publishedLines(game, game.moves.length);
      if (lines.length && browsePublisher.online) {
        return withExact({ ...game, lines, published_analysis: true, provider: "Flagfall Stockfish", analysis_state: "complete" });
      }
      if (lines.length) return withExact({ ...game, local_lines: lines });
    }
    if (game && !browseMode && !publisherOffline()) {
      return withExact({ ...game, variant: game.variant ?? "standard", published_analysis: true });
    }
    return withExact(game);
  }
  // Each side's clock as it stood after its last move up to this point.
  const clocks = { white: null, black: null };
  for (let index = 0; index < state.ply; index++) {
    const clock = game.move_clocks?.[index];
    if (Number.isFinite(clock)) clocks[(index % 2 === 0) === startsWhite(game) ? "white" : "black"] = clock;
  }
  return withExact({
    ...game, ...state.review, reviewing: true, variant: game.variant ?? "standard", fen: entry.fen,
    last_move: entry.label, last_move_uci: entry.uci, moves: game.moves.slice(0, state.ply),
    terminal: entry.terminal, clocks, masters: null, prefer_local: browseMode ? browsePublisher.online : !publisherOffline(),
  });
}

function analyseReview(game, fen) {
  const lines = browseMode ? publishedLines(game, state.ply) : savedLines(game.evals?.[state.ply]);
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
  if (!game?.published_analysis || game.terminal || game.fen.split(" ", 1)[0].replace(/[^a-z]/gi, "").length > 8) return;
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
  renderBoard(view);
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
      if (top) cloudEvals.set(`${game.id} ${game.fen}`, { text: top.eval, best: top.move });
      const analysis = { analysis_state: result.state, analysis_message: result.message, lines: result.lines, provider: result.provider };
      if (top && result.provider === "Lichess tablebase") exactEvals.set(exactKey(game), analysis);
      if (game.published_analysis && !top) return;
      if (game.reviewing) {
        // Keep the saved local line when the cloud has nothing for this position.
        const saved = state.review.local_lines;
        Object.assign(state.review, analysis, !result.lines.length && saved.length ? { lines: saved, provider: "Flagfall Stockfish" } : {});
      } else if (!game.published_analysis) {
        state.games.set(game.id, { ...state.games.get(game.id), ...analysis });
      }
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
    const saved = mirror.retained.get(game.id);
    if (saved && saved.starting_fen === game.starting_fen && saved.moves.every((san, index) => san === game.moves[index])) {
      game.evals = game.evals.map((value, ply) => saved.evals?.[ply] ?? value);
      if (saved.fen === game.fen) {
        game.local_lines = saved.lines;
        game.masters = saved.masters;
      }
    }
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
  return state.games.get(state.selectedId) ?? null;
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
  if (state.status.state !== "publisher_offline" || mirror.active) return;
  mirror.active = true;
  mirror.retained = new Map(state.games);
  api.startMirror();
}

function stopMirror() {
  if (!mirror.active) return;
  mirror.active = false;
  broadcastApi?.stopMirror();
  // Restore the relay's copies; it resends anything that changes.
  for (const [id, game] of mirror.retained) state.games.set(id, game);
  mirror.retained.clear();
  const stay = (state.pinned || state.ply !== null) && state.games.has(state.selectedId);
  select(stay ? state.selectedId : latestGameId(), { pinned: state.pinned });
}

function parse(event) {
  try {
    return JSON.parse(event.data);
  } catch {
    return null;
  }
}

let source = null;
let retryMs = 1000;

function updateBrowsePublisher(update) {
  const game = state.games.get(state.selectedId);
  const ply = state.ply ?? game?.moves.length;
  const before = publishedLines(game, ply);
  const wasOnline = browsePublisher.online;
  update();
  const after = publishedLines(game, ply);
  if ((!before.length && !after.length) || (wasOnline === browsePublisher.online && JSON.stringify(before) === JSON.stringify(after))) return;
  const view = viewedGame();
  if (view?.reviewing) analyseReview(game, view.fen);
  else {
    renderEval(view);
    renderLines(view);
    if (view) broadcastApi.choose(view, false, true);
  }
}

function connect() {
  source = new EventSource("/events");
  source.addEventListener("open", () => {
    retryMs = 1000;
    if (browseMode) return;
    state.link = "open";
    renderLink();
  });
  source.addEventListener("status", (event) => {
    const status = parse(event);
    if (!status) return;
    const offline = status.state === "publisher_offline";
    if (browseMode) {
      updateBrowsePublisher(() => { browsePublisher.online = !offline; });
      return;
    }
    state.link = "open";
    // The mirror reports its own status once it starts.
    if (offline && mirror.active) return;
    const changed = offline !== publisherOffline();
    state.status = status;
    if (offline) startMirror();
    else stopMirror();
    renderLink();
    const view = viewedGame();
    if (changed && view?.reviewing) analyseReview(state.games.get(view.id), view.fen);
    else renderLines(view);
  });
  source.addEventListener("game", (event) => {
    const game = parse(event);
    if (!game?.id) return;
    if (browseMode) {
      updateBrowsePublisher(() => browsePublisher.games.set(game.id, game));
      return;
    }
    if (mirror.active) mirror.retained.set(game.id, game);
    else onGame(game);
  });
  source.addEventListener("games", (event) => {
    const roster = parse(event);
    if (!Array.isArray(roster) || mirror.active) return;
    const ids = new Set(roster);
    if (browseMode) {
      updateBrowsePublisher(() => {
        for (const id of browsePublisher.games.keys()) if (!ids.has(id)) browsePublisher.games.delete(id);
      });
      return;
    }
    let changed = false;
    for (const id of state.games.keys()) {
      if (!ids.has(id)) {
        state.games.delete(id);
        changed = true;
      }
    }
    if (!changed) return;
    if (state.pinned && state.games.has(state.selectedId)) renderGames();
    else select(latestGameId(), { pinned: false });
  });
  source.addEventListener("error", () => {
    if (browseMode) updateBrowsePublisher(() => { browsePublisher.online = false; });
    else {
      state.link = "lost";
      renderLink();
      renderLines(viewedGame());
    }
    if (source.readyState === EventSource.CLOSED) {
      source.close();
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
    }
  });
}

/* Start */

const board = $("board");

function annotationTarget(event) {
  const square = document.elementFromPoint(event.clientX, event.clientY)?.closest(".sq");
  return square && board.contains(square) ? square.dataset.square : null;
}

function annotationColor(event) {
  const red = event.ctrlKey || event.shiftKey;
  if (event.altKey) return red ? "orange" : "blue";
  return red ? "red" : "green";
}

board.addEventListener("contextmenu", (event) => event.preventDefault());
board.addEventListener("pointerdown", (event) => {
  if (event.button === 0) clearAnnotations();
  if (event.button !== 2 || !state.selectedId) return;
  const origin = event.target.closest(".sq")?.dataset.square;
  if (!origin) return;
  event.preventDefault();
  board.setPointerCapture(event.pointerId);
  state.annotationDrag = { pointerId: event.pointerId, origin, target: origin, color: annotationColor(event) };
  renderAnnotations();
});
board.addEventListener("pointermove", (event) => {
  const drag = state.annotationDrag;
  if (drag?.pointerId !== event.pointerId) return;
  const target = annotationTarget(event);
  if (target === drag.target) return;
  drag.target = target;
  renderAnnotations();
});
board.addEventListener("pointerup", (event) => {
  const drag = state.annotationDrag;
  if (drag?.pointerId !== event.pointerId) return;
  const target = annotationTarget(event);
  if (target) {
    const key = drag.origin + target;
    if (state.annotations.get(key) === drag.color) state.annotations.delete(key);
    else state.annotations.set(key, drag.color);
  }
  state.annotationDrag = null;
  renderAnnotations();
});
board.addEventListener("lostpointercapture", (event) => {
  if (state.annotationDrag?.pointerId !== event.pointerId) return;
  state.annotationDrag = null;
  renderAnnotations();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("event-dialog")?.open) clearAnnotations();
});

$("flip").addEventListener("click", () => {
  state.annotationDrag = null;
  state.flipped = !state.flipped;
  localStorage.setItem("flagfall.flipped", String(state.flipped));
  buildBoard();
  renderGame(false);
});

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
  }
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

$("follow").addEventListener("click", () => select(latestGameId(), { pinned: false }));

buildBoard();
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
connect();
