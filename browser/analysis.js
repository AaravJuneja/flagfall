import { Chess, castlingSide } from "chessops/chess";
import { INITIAL_FEN, makeFen, parseFen } from "chessops/fen";
import { makeSan } from "chessops/san";
import { kingCastlesTo, makeSquare, makeUci, parseSquare, parseUci } from "chessops/util";
import { createBoard, displayEval, el, showEngineLimits, whiteShare } from "/assets/board.js";
import { connectRelay } from "/assets/relay.js";

const $ = (id) => document.getElementById(id);
const board = $("board");
const promotion = $("promotion");
const sessionPattern = /^[A-Za-z0-9_-]{32}$/;
const sessionKey = "flagfall.analysis.session";
const draftKey = "flagfall.analysis.draft";
const pairing = new URLSearchParams(location.hash.slice(1)).get("session");
if (pairing !== null) {
  if (sessionPattern.test(pairing)) sessionStorage.setItem(sessionKey, pairing);
  else sessionStorage.removeItem(sessionKey);
  history.replaceState(null, "", location.pathname + location.search);
}
const session = sessionStorage.getItem(sessionKey);
const paired = sessionPattern.test(session ?? "");

let nodes = [{ id: 0, position: Chess.default(), children: [] }];
let entries = [nodes[0]];
let startingFen = INITIAL_FEN;
let ply = 0;
let selected = null;
let focusSquare = "e2";
let command;
let connected = false;
let displaced = false;
let lastSubmitted;
let connection = "Connecting to Stockfish…";
let exactProbe;
let promotionMove;

const viewed = () => entries[ply];
const current = () => viewed().position;
const boardView = createBoard({ interactive: true, canAnnotate: () => true, onFlip: renderPosition });
const squareNode = (name) => board.querySelector(`[data-square="${name}"]`);

function destinations() {
  if (selected === null) return new Set();
  const position = current();
  return new Set([...position.dests(selected)].map((to) => {
    const side = castlingSide(position, { from: selected, to });
    return side ? kingCastlesTo(position.turn, side) : to;
  }));
}

function renderSelection() {
  const targets = destinations();
  for (const node of board.querySelectorAll(".sq")) {
    const square = parseSquare(node.dataset.square);
    node.tabIndex = node.dataset.square === focusSquare ? 0 : -1;
    node.dataset.selected = String(square === selected);
    node.dataset.destination = String(targets.has(square));
    node.draggable = current().board[current().turn].has(square);
    node.setAttribute("aria-pressed", node.dataset.selected);
  }
}

function renderPosition() {
  const { position, san, uci } = entries[ply];
  const mover = position.turn === "white" ? "White" : "Black";
  const outcome = position.outcome();
  $("turn").textContent = outcome ? (outcome.winner ? `Checkmate. ${mover === "White" ? "Black" : "White"} wins.` : "Draw") :
    `${position.fullmoves}${mover === "White" ? "." : "..."} ${mover} to move${position.isCheck() ? " (in check)" : ""}`;
  boardView.render({ fen: makeFen(position.toSetup()), last_move: san, last_move_uci: uci, check: position.isCheck(), result: outcome ? "finished" : "*" });
  renderSelection();
}

function renderMoves() {
  const list = $("moves");
  const focusedNode = list.contains(document.activeElement) ? document.activeElement.dataset.node : null;
  const rows = [];
  for (let index = 1; index < entries.length; index++) {
    const parent = entries[index - 1];
    const before = parent.position;
    const white = before.turn === "white";
    if (white || index === 1) {
      const row = el("li", {}, el("span", { class: "no", text: `${before.fullmoves}.` }));
      if (!white) row.append(el("span", { class: "mv", "aria-hidden": "true", text: "…" }));
      rows.push({ row, variations: [] });
    }
    const { row, variations } = rows.at(-1);
    const entry = entries[index];
    const notation = `${before.fullmoves}${white ? "." : "..."}`;
    row.append(el("button", {
      class: "mv", type: "button", "data-ply": index, "data-node": entry.id, "aria-current": index === ply ? "true" : null,
      "aria-label": `${notation} ${entry.san}`, text: entry.san,
    }));
    for (const other of parent.children) {
      if (other === entry) continue;
      const label = `${notation} ${other.san}`;
      variations.push(el("button", {
        class: "mv", type: "button", "data-ply": index, "data-node": other.id,
        "aria-label": `Switch to ${label}`, text: label,
      }));
    }
  }
  list.replaceChildren(...rows.map(({ row, variations }) => {
    if (variations.length) row.append(el("div", { class: "variation-row", role: "group", "aria-label": "Variations" }, ...variations));
    return row;
  }));
  if (focusedNode) list.querySelector(`[data-node="${focusedNode}"]`)?.focus({ preventScroll: true });
  const active = list.querySelector('[aria-current="true"]');
  if (active && (active.offsetTop < list.scrollTop || active.offsetTop + active.offsetHeight > list.scrollTop + list.clientHeight)) {
    list.scrollTop = active.offsetTop - list.clientHeight + active.offsetHeight;
  }
  $("moves-empty").hidden = entries.length > 1;
  $("moves-hint").hidden = entries.length === 1;
  $("ply-count").textContent = entries.length > 1 ? `${ply} of ${entries.length - 1} plies` : "";
  $("first").disabled = $("prev").disabled = ply === 0;
  $("last").disabled = $("next").disabled = ply === entries.length - 1;
  $("reset").disabled = entries.length === 1 && startingFen === INITIAL_FEN;
}

function renderEngine() {
  const { engineResult, exactResult } = viewed();
  const native = engineResult?.lines ?? [];
  const exact = exactResult?.lines ?? [];
  const lines = exact.length ? exact.map((line, index) => index === 0 && native[0]?.uci === line.uci ?
    { ...line, pv: native[0].pv } : line) : native;
  const top = lines[0];
  $("evalbar-white").style.transform = `scaleY(${whiteShare(top?.eval).toFixed(3)})`;
  $("evalbar-white").parentElement.dataset.unknown = String(!top);
  const state = engineResult?.state;
  $("engine-meta").textContent = exact.length ? "Exact, Lichess tablebase" : top && engineResult.id !== command?.id ?
    `Saved depth ${top.depth}` : top ?
    `Depth ${top.depth}${connected && state === "searching" ? ", searching" : state === "complete" ? ", complete" : ""}` : "";
  const status = $("connection");
  status.hidden = !paired;
  const connectionText = displaced && connected ? "Another tab is using this session. Play or step to a move here to switch back." : connection;
  if (status.textContent !== connectionText) status.textContent = connectionText;
  const message = $("engine-message");
  message.textContent = lines.length ? "" : engineResult?.message ?? (connected ? "Searching this position…" : "");
  message.hidden = !message.textContent;

  const list = $("lines");
  while (list.children.length > lines.length) list.lastElementChild.remove();
  lines.forEach((line, index) => {
    if (!list.children[index]) {
      list.append(el("li", { class: index === 0 ? "line line-best" : "line" },
        el("div", { class: "line-key" },
          index === 0 ? el("span", { class: "line-label", text: "Best move" }) : "",
          el("button", { class: "line-move", type: "button" }),
          el("span", { class: "line-eval" })),
        el("p", { class: "line-pv" })));
    }
    const row = list.children[index];
    const button = row.querySelector("button");
    button.dataset.uci = line.uci;
    button.textContent = line.move;
    button.setAttribute("aria-label", `Play ${line.move}`);
    row.querySelector(".line-eval").textContent = displayEval(line.eval);
    row.querySelector(".line-pv").textContent = line.pv;
  });
}

async function checkTablebase(entry, signal) {
  const { position } = entry;
  if (entry.exactResult || position.isEnd() || position.board.occupied.size() > 8 || !position.castles.castlingRights.isEmpty()) return;
  const { analysisDelay, cachedAnalysis, evaluate } = await import("/assets/broadcast-data.js");
  const game = { fen: makeFen(position.toSetup()), variant: "standard", published_analysis: true };
  const cached = cachedAnalysis(game);
  if (!cached) await new Promise((resolve) => setTimeout(resolve, Math.max(600, analysisDelay())));
  if (signal.aborted || document.hidden) return;
  const result = cached ?? await evaluate(game, signal);
  if (signal.aborted) return;
  entry.exactResult = result;
  renderEngine();
}

function submitPosition() {
  if (!connected || displaced) return;
  if (lastSubmitted === command.id) command.id = crypto.randomUUID();
  lastSubmitted = command.id;
  sendPosition(command);
}

function showPly(next) {
  ply = next;
  selected = null;
  boardView.clearAnnotations();
  displaced = false;
  const draft = {
    fen: startingFen,
    branches: nodes.slice(1).map(({ parent, uci }) => [parent, uci]),
    choices: nodes.filter((node) => node.preferred && node.preferred !== node.children[0]).map((node) => node.preferred.id),
    ply,
  };
  try {
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
    $("draft-warning").hidden = true;
  } catch {
    $("draft-warning").hidden = false;
  }
  if (paired) command = { id: crypto.randomUUID(), fen: startingFen, moves: entries.slice(1, ply + 1).map(({ uci }) => uci) };
  renderPosition();
  renderMoves();
  renderEngine();
  submitPosition();
  exactProbe?.abort();
  exactProbe = new AbortController();
  checkTablebase(viewed(), exactProbe.signal).catch(() => {});
}

function moveEntry(position, move) {
  if (!move || !position.isLegal(move) || position.isEnd()) return null;
  const side = castlingSide(position, move);
  const uci = makeUci(side ? { ...move, to: kingCastlesTo(position.turn, side) } : move);
  const after = position.clone();
  after.play(move);
  return { position: after, san: makeSan(position, move), uci };
}

function addNode(tree, parent, entry) {
  const node = { ...entry, id: tree.length, parent: parent.id, children: [] };
  tree.push(node);
  parent.children.push(node);
  return node;
}

function followMove(index, node) {
  if (entries[index] !== node) {
    entries[index - 1].preferred = node;
    entries = entries.slice(0, index);
    for (let next = node; next; next = next.preferred ?? next.children[0]) entries.push(next);
  }
  showPly(index);
}

function play(move) {
  if (ply >= 1000) return;
  const entry = moveEntry(current(), move);
  if (!entry) return;
  const parent = viewed();
  const existing = parent.children.find((child) => child.uci === entry.uci);
  followMove(ply + 1, existing ?? addNode(nodes, parent, entry));
}

function chooseSquare(name) {
  const to = parseSquare(name);
  const position = current();
  if (destinations().has(to)) {
    const move = { from: selected, to };
    if (position.board.pawn.has(selected) && (to < 8 || to >= 56)) {
      promotionMove = move;
      const color = position.turn === "white" ? "w" : "b";
      $("promotion-choices").replaceChildren(...["queen", "rook", "bishop", "knight"].map((role, index) =>
        el("button", { value: role, "aria-label": `Promote to ${role}` },
          el("span", { class: "pc", "data-piece": color + "QRBN"[index] }))));
      promotion.returnValue = "cancel";
      promotion.showModal();
    } else play(move);
    return;
  }
  selected = selected !== to && position.board[position.turn].has(to) && !position.isEnd() ? to : null;
  renderSelection();
}

board.addEventListener("focusin", (event) => {
  if (!event.target.dataset.square) return;
  focusSquare = event.target.dataset.square;
  renderSelection();
});
board.addEventListener("click", (event) => {
  const square = event.target.closest(".sq")?.dataset.square;
  if (square) chooseSquare(square);
});
board.addEventListener("keydown", (event) => {
  const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
  if (event.key === "Escape") {
    selected = null;
    renderSelection();
  }
  if (!delta) return;
  event.preventDefault();
  const square = parseSquare(focusSquare);
  const direction = boardView.flipped ? -1 : 1;
  const file = square % 8 + delta[0] * direction;
  const rank = Math.floor(square / 8) + delta[1] * direction;
  if (file >= 0 && file < 8 && rank >= 0 && rank < 8) squareNode(makeSquare(rank * 8 + file)).focus();
});
board.addEventListener("dragstart", (event) => {
  const name = event.target.closest(".sq")?.dataset.square;
  if (!name || current().isEnd()) {
    event.preventDefault();
    return;
  }
  selected = parseSquare(name);
  event.dataTransfer.setData("text/plain", name);
  event.dataTransfer.effectAllowed = "move";
  renderSelection();
});
board.addEventListener("dragover", (event) => {
  const name = event.target.closest(".sq")?.dataset.square;
  if (name && destinations().has(parseSquare(name))) event.preventDefault();
});
board.addEventListener("drop", (event) => {
  const name = event.target.closest(".sq")?.dataset.square;
  if (!name || selected === null || event.dataTransfer.getData("text/plain") !== makeSquare(selected)) return;
  event.preventDefault();
  chooseSquare(name);
});
promotion.addEventListener("close", () => {
  if (promotion.returnValue !== "cancel") play({ ...promotionMove, promotion: promotion.returnValue });
  promotionMove = null;
  squareNode(focusSquare).focus();
});

$("moves").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-node]");
  if (!button) return;
  const node = nodes[Number(button.dataset.node)];
  if (node !== viewed()) followMove(Number(button.dataset.ply), node);
});
$("lines").addEventListener("click", (event) => {
  const move = event.target.closest("button[data-uci]")?.dataset.uci;
  if (!move) return;
  play(parseUci(move));
  squareNode(move.slice(2, 4))?.focus();
});
$("first").addEventListener("click", () => showPly(0));
$("prev").addEventListener("click", () => showPly(ply - 1));
$("next").addEventListener("click", () => showPly(ply + 1));
$("last").addEventListener("click", () => showPly(entries.length - 1));
document.addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key) || event.defaultPrevented ||
      event.altKey || event.ctrlKey || event.metaKey || promotion.open ||
      event.target.closest("input, textarea, select, [contenteditable]")) return;
  event.preventDefault();
  const next = ply + (event.key === "ArrowLeft" ? -1 : 1);
  if (next >= 0 && next < entries.length) showPly(next);
});
$("reset").addEventListener("click", () => {
  if (nodes.length > 1 && !window.confirm("Reset the board and clear all saved moves and variations?")) return;
  nodes = [{ id: 0, position: Chess.default(), children: [] }];
  entries = [nodes[0]];
  startingFen = INITIAL_FEN;
  $("fen-input").value = "";
  $("fen-error").textContent = "";
  showPly(0);
});
$("fen-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const value = $("fen-input").value.trim();
  const fields = value.split(/\s+/);
  const setup = parseFen(fields.join(" "));
  const result = setup.chain((data) => Chess.fromSetup(data));
  const position = result.isOk ? result.unwrap() : null;
  const canonical = position && makeFen(position.toSetup());
  if (fields.length !== 6 || !/^[1-8pnbrqkPNBRQK/]+$/.test(fields[0]) || !position ||
      !/^(?:-|K?Q?k?q?)$/.test(fields[2]) || canonical.split(" ")[2] !== fields[2]) {
    $("fen-error").textContent = "Enter a valid six-field FEN for standard chess.";
    return;
  }
  if (nodes.length > 1 && !window.confirm("Load this position and clear all saved moves and variations?")) return;
  startingFen = canonical;
  nodes = [{ id: 0, position, children: [] }];
  entries = [nodes[0]];
  $("fen-error").textContent = "";
  $("fen-form").closest("details").open = false;
  $("fen-form").closest("details").querySelector("summary").focus();
  showPly(0);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    exactProbe?.abort();
  } else {
    exactProbe = new AbortController();
    checkTablebase(viewed(), exactProbe.signal).catch(() => {});
  }
});

$("pairing").hidden = paired;
// Opening a new pairing link in this tab keeps the board ready to analyse.
window.addEventListener("hashchange", () => {
  if (new URLSearchParams(location.hash.slice(1)).has("session")) location.reload();
});

try {
  const draft = JSON.parse(sessionStorage.getItem(draftKey));
  if (draft) {
    const position = parseFen(draft.fen).chain((setup) => Chess.fromSetup(setup)).unwrap();
    const tree = [{ id: 0, position, children: [] }];
    const branches = draft.branches ?? draft.moves.map((uci, index) => [index, uci]);
    for (const [parentId, uci] of branches) {
      const parent = tree[parentId];
      const entry = parent && moveEntry(parent.position, parseUci(uci));
      if (!entry) throw new Error("Invalid saved move");
      addNode(tree, parent, entry);
    }
    const line = [];
    for (const id of draft.choices ?? []) {
      const choice = tree[id];
      tree[choice.parent].preferred = choice;
    }
    for (let node = tree[0]; node; node = node.preferred ?? node.children[0]) line.push(node);
    nodes = tree;
    entries = line;
    startingFen = draft.fen;
    ply = Math.max(0, Math.min(Math.trunc(Number(draft.ply)) || 0, entries.length - 1));
  }
} catch {
  sessionStorage.removeItem(draftKey);
}

const sendPosition = paired && connectRelay("/analysis/position", {
  protocols: ["flagfall", session],
  onMessage(data) {
    if (typeof data.connected === "boolean") {
      connected = data.connected;
      showEngineLimits(connected ? data.engine : null);
      connection = connected ? "Native engine connected" : "Engine offline. Run chess --analysis and open its new link if you stopped it.";
      submitPosition();
    } else if (data.displaced) {
      displaced = true;
    } else if (data.active === command.id) {
      displaced = false;
    } else if (data.id === command.id && Array.isArray(data.lines)) {
      const entry = viewed();
      if ((data.lines[0]?.depth ?? -1) >= (entry.engineResult?.lines[0]?.depth ?? -1)) entry.engineResult = data;
    } else return;
    renderEngine();
  },
  onClose() {
    connected = false;
    showEngineLimits(null);
    connection = "Could not reach the engine relay. Retrying…";
    renderEngine();
  },
});
showPly(ply);
