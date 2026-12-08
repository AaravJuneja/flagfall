import { Chess, castlingSide } from "chessops/chess";
import { INITIAL_FEN, makeFen, parseFen } from "chessops/fen";
import { makeSan } from "chessops/san";
import { kingCastlesTo, makeSquare, makeUci, parseSquare, parseUci } from "chessops/util";
import { createBoard, displayEval, el, whiteShare } from "/assets/board.js";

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

let entries = [{ position: Chess.default() }];
let startingFen = INITIAL_FEN;
let ply = 0;
let selected = null;
let focusSquare = "e2";
let command;
let submitted = false;
let connected = false;
let running = false;
let timer;
let retryAt = 0;
let connection = "Connecting to Stockfish…";
let engineResult;
let exactResult;
let exactProbe;
let promotionMove;

const current = () => entries[ply].position;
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
  const focusedPly = list.contains(document.activeElement) ? document.activeElement.dataset.ply : null;
  const rows = [];
  for (let index = 1; index < entries.length; index++) {
    const before = entries[index - 1].position;
    const white = before.turn === "white";
    if (white || index === 1) {
      const row = el("li", {}, el("span", { class: "no", text: `${before.fullmoves}.` }));
      if (!white) row.append(el("span", { class: "mv", "aria-hidden": "true", text: "…" }));
      rows.push(row);
    }
    rows.at(-1).append(el("button", {
      class: "mv", type: "button", "data-ply": index, "aria-current": index === ply ? "true" : null,
      "aria-label": `${before.fullmoves}${white ? "." : "..."} ${entries[index].san}`, text: entries[index].san,
    }));
  }
  list.replaceChildren(...rows);
  if (focusedPly) list.querySelector(`[data-ply="${focusedPly}"]`)?.focus({ preventScroll: true });
  const active = list.querySelector('[aria-current="true"]');
  if (active && (active.offsetTop < list.scrollTop || active.offsetTop + active.offsetHeight > list.scrollTop + list.clientHeight)) {
    list.scrollTop = active.offsetTop - list.clientHeight + active.offsetHeight;
  }
  $("moves-empty").hidden = entries.length > 1;
  $("ply-count").textContent = entries.length > 1 ? `${ply} of ${entries.length - 1} plies` : "";
  $("first").disabled = $("prev").disabled = ply === 0;
  $("last").disabled = $("next").disabled = ply === entries.length - 1;
  $("reset").disabled = entries.length === 1 && startingFen === INITIAL_FEN;
}

function renderEngine() {
  const native = engineResult?.lines ?? [];
  const exact = exactResult?.lines ?? [];
  const lines = exact.length ? exact.map((line, index) => index === 0 && native[0]?.uci === line.uci ?
    { ...line, pv: native[0].pv } : line) : native;
  const top = lines[0];
  $("evalbar-white").style.transform = `scaleY(${whiteShare(top?.eval).toFixed(3)})`;
  $("evalbar-white").parentElement.dataset.unknown = String(!top);
  const state = engineResult?.state;
  $("engine-meta").textContent = exact.length ? "Exact, Lichess tablebase" : top ?
    `Depth ${top.depth}${connected && state === "searching" ? ", searching" : state === "complete" ? ", complete" : ""}` : "";
  const status = $("connection");
  status.hidden = !paired;
  if (status.textContent !== connection) status.textContent = connection;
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

async function checkTablebase(fen, signal) {
  if (current().isEnd() || current().board.occupied.size() > 8 || !current().castles.castlingRights.isEmpty()) return;
  const { analysisDelay, cachedAnalysis, evaluate } = await import("/assets/broadcast-data.js");
  const game = { fen, variant: "standard", published_analysis: true };
  const cached = cachedAnalysis(game);
  if (!cached) await new Promise((resolve) => setTimeout(resolve, Math.max(600, analysisDelay())));
  if (signal.aborted || document.hidden) return;
  const result = cached ?? await evaluate(game, signal);
  if (signal.aborted) return;
  exactResult = result;
  renderEngine();
}

function wakeSync(delay = 0) {
  if (!paired || running || document.hidden) return;
  clearTimeout(timer);
  timer = setTimeout(sync, Math.max(delay, retryAt - Date.now()));
}

async function sync() {
  if (document.hidden) return;
  running = true;
  const requested = command;
  const headers = { "X-Flagfall-Session": session };
  let delay = 2_000;
  try {
    const response = await fetch("/analysis/position", { headers, signal: AbortSignal.timeout(8_000) });
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      retryAt = Date.now() + Math.max(60_000, Number(retryAfter) * 1000 || Date.parse(retryAfter) - Date.now() || 0);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (requested !== command) return;
    connected = data.connected;
    connection = connected ? "Native engine connected" : "Engine offline. Run chess --analysis and open its new link if you stopped it.";
    if (!connected) delay = 5_000;
    else if (data.position === command.id) {
      submitted = true;
      if (data.result?.id === command.id) engineResult = data.result;
    } else if (!submitted || !data.position) {
      // If an idle relay forgot the board, give it a fresh revision so the engine restarts the search.
      if (submitted) command.id = crypto.randomUUID();
      const update = await fetch("/analysis/position", {
        method: "PUT", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(command), signal: AbortSignal.timeout(8_000),
      });
      if (requested !== command) return;
      if (update.status === 409) {
        connected = false;
        connection = "Waiting for the native engine…";
      } else if (!update.ok) throw new Error(`HTTP ${update.status}`);
      else submitted = true;
    } else {
      connected = false;
      connection = "Another tab is using this session. Play a move here to switch back.";
      delay = 5_000;
    }
    if (engineResult?.state === "complete" || engineResult?.state === "terminal") delay = 5_000;
    renderEngine();
  } catch {
    if (requested !== command) return;
    connected = false;
    connection = "Could not reach the engine relay. Retrying…";
    delay = 5_000;
    renderEngine();
  } finally {
    running = false;
    wakeSync(requested === command ? delay : 0);
  }
}

function showPly(next) {
  ply = next;
  selected = null;
  boardView.clearAnnotations();
  engineResult = exactResult = null;
  submitted = false;
  sessionStorage.setItem(draftKey, JSON.stringify({ fen: startingFen, moves: entries.slice(1).map(({ uci }) => uci), ply }));
  if (paired) command = { id: crypto.randomUUID(), fen: startingFen, moves: entries.slice(1, ply + 1).map(({ uci }) => uci) };
  renderPosition();
  renderMoves();
  renderEngine();
  wakeSync();
  exactProbe?.abort();
  exactProbe = new AbortController();
  checkTablebase(makeFen(current().toSetup()), exactProbe.signal).catch(() => {});
}

function moveEntry(position, move) {
  if (!move || !position.isLegal(move) || position.isEnd()) return null;
  const side = castlingSide(position, move);
  const uci = makeUci(side ? { ...move, to: kingCastlesTo(position.turn, side) } : move);
  const after = position.clone();
  after.play(move);
  return { position: after, san: makeSan(position, move), uci };
}

function play(move) {
  const entry = moveEntry(current(), move);
  if (!entry) return;
  if (entries[ply + 1]?.uci !== entry.uci) {
    if (ply >= 1000) return;
    entries.length = ply + 1;
    entries.push(entry);
  }
  showPly(ply + 1);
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
  const button = event.target.closest("button[data-ply]");
  if (button && Number(button.dataset.ply) !== ply) showPly(Number(button.dataset.ply));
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
$("reset").addEventListener("click", () => {
  entries = [{ position: Chess.default() }];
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
  startingFen = canonical;
  entries = [{ position }];
  $("fen-error").textContent = "";
  $("fen-form").closest("details").open = false;
  $("fen-form").closest("details").querySelector("summary").focus();
  showPly(0);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearTimeout(timer);
    exactProbe?.abort();
  } else {
    wakeSync();
    if (!exactResult) {
      exactProbe = new AbortController();
      checkTablebase(makeFen(current().toSetup()), exactProbe.signal).catch(() => {});
    }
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
    const restored = [{ position }];
    for (const uci of draft.moves) {
      const entry = moveEntry(restored.at(-1).position, parseUci(uci));
      if (!entry) throw new Error("Invalid saved move");
      restored.push(entry);
    }
    entries = restored;
    startingFen = draft.fen;
    ply = Math.max(0, Math.min(Number(draft.ply) || 0, entries.length - 1));
  }
} catch {
  sessionStorage.removeItem(draftKey);
}
showPly(ply);
