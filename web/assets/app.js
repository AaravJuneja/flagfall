"use strict";

const FILES = "abcdefgh";
const SVG_NS = "http://www.w3.org/2000/svg";
const LOW_TIME_SECONDS = 300;
const PIECE_NAMES = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
// "offline" means an intentional one-off snapshot (a finished fetch or a local PGN), not a fault.
const STATUS_TITLES = {
  connecting: "Connecting",
  connected: "Live",
  reconnecting: "Reconnecting",
  publisher_offline: "Engine offline",
  offline: "Snapshot",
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
};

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

function clockTime(date) {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function displayEval(text) {
  return String(text ?? "").replace(/-/g, "\u2212");
}

// Engine evaluations are read from White's point of view: "+0.45", "-1.20", "#3", "#-2".
function whiteShare(text) {
  const raw = String(text ?? "").trim();
  const mate = raw.match(/^[#M]\s*([+-]?)(\d+)|^([+-])[#M](\d+)/i);
  if (mate) return (mate[1] || mate[3]) === "-" ? 0 : 1;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) return 0.5;
  return 1 / (1 + Math.exp(-0.368 * value));
}

/* Position */

function parseFen(fen) {
  const [placement = "", turn = "w"] = String(fen ?? "").split(" ");
  const squares = new Map();
  placement.split("/").forEach((row, index) => {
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
      square.style.backgroundPosition = `${(col * 100) / 7}% ${(row * 100) / 7}%`;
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

function pieceSvg(ch) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `pc ${ch === ch.toUpperCase() ? "pc-w" : "pc-b"}`);
  svg.setAttribute("viewBox", "0 0 40 40");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#pc-${ch.toLowerCase()}`);
  svg.append(use);
  return svg;
}

function renderBoard(game) {
  const { squares, turn } = parseFen(game?.fen);
  const uci = game?.last_move_uci ?? "";
  const moved = new Set(uci.length >= 4 ? [uci.slice(0, 2), uci.slice(2, 4)] : []);
  const lastSan = game?.last_move ?? "";
  const checkedKing = /[+#]$/.test(lastSan) ? (turn === "w" ? "K" : "k") : null;

  for (const node of $("board").querySelectorAll(".sq")) {
    const square = node.dataset.square;
    const ch = squares.get(square);
    node.querySelector(".pc")?.remove();
    if (ch) node.append(pieceSvg(ch));
    if (moved.has(square)) node.dataset.mark = "move";
    else delete node.dataset.mark;
    node.dataset.check = String(Boolean(checkedKing && ch === checkedKing));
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

function renderPlayers(game) {
  const { turn } = parseFen(game?.fen);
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
      ),
      text === null
        ? ""
        : el(
            "span",
            { class: "player-clock" },
            el("span", { "aria-hidden": "true", text }),
            el("span", { class: "sr-only", text: spokenClock(seconds) }),
          ),
    );
  }
}

function renderEval(game) {
  const top = game?.lines?.[0];
  const share = top ? whiteShare(top.eval) : 0.5;
  $("evalbar-white").style.height = `${(share * 100).toFixed(1)}%`;
}

const EMPTY_LINES_TEXT = {
  searching: "Searching the current position.",
  paused: "Analysis paused.",
  unavailable: "Engine analysis is unavailable for this game.",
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
  const analysis = game?.analysis_state ?? (game && game.result === "*" && !lines.length ? "searching" : null);
  const publisherOffline = state.link === "lost" || state.status.state === "publisher_offline";
  const searchState = publisherOffline && ["searching", "restoring"].includes(analysis) ? "paused" : analysis;
  list.dataset.searching = String(Boolean(game) && !lines.length && searchState === "searching");

  if (!game) {
    $("engine-meta").textContent = "";
    list.replaceChildren(el("li", { class: "lines-empty", text: "Engine lines appear once a game arrives." }));
    return;
  }

  const depths = lines.map((line) => line.depth).filter((d) => typeof d === "number");
  const depth = depths.length ? Math.max(...depths) : null;
  $("engine-meta").textContent = engineMeta(searchState, depth);

  if (!lines.length) {
    const text = EMPTY_LINES_TEXT[searchState] ?? "No engine lines for this position yet.";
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
        typeof line.depth === "number" && line.depth !== depth
          ? el("span", { class: "line-depth", text: `Depth ${line.depth}` })
          : "",
      );
    }),
  );
}

function renderMoves(game, switched) {
  const list = $("moves");
  $("opening").textContent = game?.opening || "";
  const moves = game?.moves ?? [];
  const nearEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 24;

  if (!moves.length) {
    list.replaceChildren(el("li", { class: "moves-empty", text: game ? "No moves yet." : "Moves appear once a game arrives." }));
    return;
  }

  const rows = [];
  for (let i = 0; i < moves.length; i += 2) {
    const number = i / 2 + 1;
    const cell = (index) =>
      index < moves.length
        ? el("span", {
            class: "mv",
            text: moves[index],
            "aria-current": index === moves.length - 1 ? "true" : null,
          })
        : el("span", { class: "mv" });
    rows.push(el("li", {}, el("span", { class: "no", text: String(number) }), cell(i), cell(i + 1)));
  }
  list.replaceChildren(...rows);
  if (switched || nearEnd) list.scrollTop = list.scrollHeight;
}

function renderFreshness() {
  const game = state.games.get(state.selectedId);
  const node = $("freshness");
  if (!game) {
    node.textContent = "Games appear here as soon as the broadcast sends one.";
    return;
  }
  const received = new Date(game.received_at);
  const count = game.moves?.length ?? 0;
  const paused = state.link === "lost" || state.status.state === "reconnecting";
  node.replaceChildren();
  if (game.result !== "*") node.append(`${RESULT_TEXT[game.result] ?? game.result}. `);
  if (count) {
    const san = game.last_move ?? game.moves[count - 1];
    node.append(
      "Last move ",
      el("span", { class: "last-move", text: san }),
      ". ",
    );
  }
  if (!Number.isNaN(received.getTime())) {
    node.append(`Updated ${ago(Date.now() - received.getTime())}, at ${clockTime(received)}.`);
  }
  if (paused) node.append(" ", el("span", { class: "alert", text: "Updates paused until the connection recovers." }));
}

function renderGame(switched = false) {
  const game = state.games.get(state.selectedId) ?? null;
  $("game-title").textContent = game
    ? `${game.white || "White"} v ${game.black || "Black"}`
    : "Waiting for a game";
  document.title = game ? `Flagfall: ${game.white} v ${game.black}, round ${game.round}` : "Flagfall";
  if (game && game.round) $("game-title").append(el("span", { class: "sr-only", text: `, round ${game.round}` }));
  renderBoard(game);
  renderPlayers(game);
  renderEval(game);
  renderLines(game);
  renderMasters(game);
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
  $("games").hidden = games.length < 2;
  $("follow").hidden = !state.pinned;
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

function renderLink() {
  let title;
  let detail;
  let alert;
  if (state.link === "connecting") {
    title = "Connecting";
    detail = "Opening the event stream.";
    alert = false;
  } else if (state.link === "lost") {
    title = "Viewer disconnected";
    detail = "Reconnecting to the feed.";
    alert = true;
  } else {
    title = STATUS_TITLES[state.status.state] ?? state.status.state;
    detail = state.status.message;
    alert = ["reconnecting", "publisher_offline"].includes(state.status.state);
  }
  $("link").dataset.alert = String(alert);
  if ($("link-state").textContent !== title) $("link-state").textContent = title;
  if ($("link-detail").textContent !== detail) $("link-detail").textContent = detail;
  renderFreshness();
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
  if (switched) clearAnnotations();
  state.selectedId = id;
  state.pinned = pinned;
  renderGames();
  renderGame(switched);
}

/* Events */

function announce(text) {
  $("announcer").textContent = text;
}

function onGame(game) {
  const previous = state.games.get(game.id);
  const moveCount = game.moves?.length ?? 0;
  const moved = !previous || previous.fen !== game.fen || previous.last_move_uci !== game.last_move_uci;
  const receivedAt = Date.parse(game.received_at);
  game._movedAt = moved ? (Number.isNaN(receivedAt) ? Date.now() : receivedAt) : previous._movedAt;
  state.games.set(game.id, game);

  const target = state.pinned && state.games.has(state.selectedId) ? state.selectedId : latestGameId();
  if (target !== state.selectedId) {
    select(target, { pinned: state.pinned });
    return;
  }
  if (game.id === state.selectedId) {
    if (moved) clearAnnotations();
    if (moved || previous?.received_at !== game.received_at || previous?.result !== game.result ||
        previous?.clocks?.white !== game.clocks?.white || previous?.clocks?.black !== game.clocks?.black ||
        previous?.opening !== game.opening) {
      renderGame(false);
    } else {
      renderEval(game);
      renderLines(game);
      if (Boolean(previous?.masters) !== Boolean(game.masters)) renderMasters(game);
    }
    if (previous && moveCount > (previous.moves?.length ?? 0)) {
      announce(`Played ${game.last_move ?? game.moves[moveCount - 1]}.`);
    }
    if (previous && previous.result === "*" && game.result !== "*") {
      announce(`Game over. ${RESULT_TEXT[game.result] ?? game.result}.`);
    }
  }
  if (!previous || previous.result !== game.result) renderGames();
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

function connect() {
  source = new EventSource("/events");
  source.addEventListener("open", () => {
    state.link = "open";
    retryMs = 1000;
    renderLink();
  });
  source.addEventListener("status", (event) => {
    const status = parse(event);
    if (!status) return;
    state.link = "open";
    state.status = status;
    renderLink();
    renderLines(state.games.get(state.selectedId));
  });
  source.addEventListener("game", (event) => {
    const game = parse(event);
    if (game && game.id) onGame(game);
  });
  source.addEventListener("games", (event) => {
    const roster = parse(event);
    if (!Array.isArray(roster)) return;
    const ids = new Set(roster);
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
    state.link = "lost";
    renderLink();
    renderLines(state.games.get(state.selectedId));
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
  if (event.key === "Escape") clearAnnotations();
});

$("flip").addEventListener("click", () => {
  state.annotationDrag = null;
  state.flipped = !state.flipped;
  localStorage.setItem("flagfall.flipped", String(state.flipped));
  buildBoard();
  renderGame(false);
});

$("game-list").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-id]");
  if (button) select(button.dataset.id, { pinned: true });
});

$("follow").addEventListener("click", () => select(latestGameId(), { pinned: false }));

buildBoard();
renderGame(true);
renderLink();
setInterval(renderFreshness, 1000);
connect();
