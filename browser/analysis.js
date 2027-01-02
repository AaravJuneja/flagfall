import { Chess, castlingSide } from "chessops/chess";
import { lichessVariant } from "chessops/compat";
import { INITIAL_FEN, makeFen } from "chessops/fen";
import { defaultGame, parseComment, startingPosition } from "chessops/pgn";
import { parseSan } from "chessops/san";
import { kingCastlesTo, makeSquare, parseSquare, parseUci } from "chessops/util";
import { createBoard, displayEval, el, showEngineLimits, whiteShare } from "/assets/board.js";
import { connectRelay } from "/assets/relay.js";
import { studyTransferKey } from "/assets/study-transfer.js";
import { createBrowserEngine } from "./browser-engine.js";
import { REVIEW_LABELS } from "./review-evidence.js";
import { addNode, gameTitle, moveEntry, readPgn, studyTree, writeStudy } from "./study-pgn.js";
import { setupStudyFiles } from "./study-files.js";
import { setupGameReview } from "./study-review.js";
import { setupOpeningIndex } from "./study-openings.js";
import { endgameDrills, mateDrills, mateMove, puzzleGame } from "./study-puzzles.js";
import { downloadDiagram, positionFromInput, variantStart } from "./study-position.js";
import { setupStudyDiscovery } from "./study-discovery.js";
import { setupOfflineAnalysis } from "./study-offline.js";
import { setupPredictor } from "./study-predictor.js";

const $ = (id) => document.getElementById(id);
const board = $("board");
const promotion = $("promotion");
const sessionPattern = /^[A-Za-z0-9_-]{32}$/;
const sessionKey = "flagfall.analysis.session";
const draftKey = "flagfall.analysis.draft";
const browserSettingsKey = "flagfall.analysis.browser-settings";
const practiceQueueKey = "flagfall.practice.reviewed";
const browserForm = $("browser-engine-settings");
const memory = navigator.deviceMemory;
const recommended = {
  lines: 3, hash: memory >= 8 ? 32 : memory <= 2 ? 8 : 16, time: 0, depth: 0,
  skill: 20, elo: 2000, limitStrength: false, wdl: false,
};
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
let headers = new Map();
let chess960 = false;
let localOnly = false;
let studyId;
let ply = 0;
let selected = null;
let dropRole;
let focusSquare = "e2";
let command;
let connected = false;
let nativeLimits;
let displaced = false;
let lastSubmitted;
let connection = "Connecting to Stockfish…";
let exactProbe;
let promotionMove;
let browserEnabled = false;
let browserOptions = readBrowserOptions();
let browserEngine;
let browserRequest;
let browserResult;
let browserStatus = "";
let relayController;
let sendPosition;
let opponent;
let opponentOptions;
let puzzle;
let coordinates;
let drillIndex = -1;
let reviewedDrills = [];
let reviewedDrillIndex = -1;
try { reviewedDrills = JSON.parse(localStorage.getItem(practiceQueueKey)) ?? []; } catch {}

const viewed = () => entries[ply];
const current = () => viewed().position;
const hasDraft = () => nodes.length > 1 || headers.size || nodes[0].comments?.length;
const supportsEngine = () => current().rules === "chess" && !chess960;
const variant = () => chess960 ? "chess960" : lichessVariant(current().rules);
const boardView = createBoard({ interactive: true, canAnnotate: () => true, onFlip: renderPosition });
const squareNode = (name) => board.querySelector(`[data-square="${name}"]`);

function readBrowserOptions() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(browserSettingsKey));
  } catch {}
  return Object.fromEntries(Object.entries(recommended).map(([name, fallback]) => {
    const input = browserForm.elements.namedItem(name);
    const value = saved?.[name];
    const valid = input.type === "checkbox" ? typeof value === "boolean" :
      Number.isInteger(value) && value >= Number(input.min) && value <= Number(input.max);
    return [name, valid ? value : fallback];
  }));
}

function syncStrengthInputs() {
  const { elo, skill, limitStrength } = browserForm.elements;
  elo.disabled = !limitStrength.checked;
  elo.closest("label").hidden = elo.disabled;
  skill.disabled = limitStrength.checked;
}

function fillBrowserOptions(options) {
  for (const [name, value] of Object.entries(options)) {
    const input = browserForm.elements.namedItem(name);
    if (input.type === "checkbox") input.checked = value;
    else input.value = value;
  }
  syncStrengthInputs();
}

function applyBrowserOptions(options) {
  let message = "Settings saved.";
  try {
    localStorage.setItem(browserSettingsKey, JSON.stringify(options));
  } catch {
    message = "Settings apply to this tab. They couldn’t be saved.";
  }
  $("browser-settings-status").textContent = message;
  if (Object.keys(options).some((name) => options[name] !== browserOptions[name])) {
    browserOptions = options;
    syncBrowserEngine();
  }
}

function destinations() {
  const position = current();
  if (dropRole) {
    return new Set([...position.dropDests()].filter((to) => position.isLegal({ role: dropRole, to })));
  }
  if (selected === null) return new Set();
  return new Set([...position.dests(selected)].map((to) => {
    const side = castlingSide(position, { from: selected, to });
    return side && !chess960 ? kingCastlesTo(position.turn, side) : to;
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
  $("turn").textContent = outcome ? (outcome.winner ? `${position.isCheckmate() ? "Checkmate. " : ""}${outcome.winner === "white" ? "White" : "Black"} wins.` : "Draw") :
    `${position.fullmoves}${mover === "White" ? "." : "..."} ${mover} to move${position.isCheck() ? " (in check)" : ""}`;
  boardView.render({ fen: makeFen(position.toSetup()), last_move: san, last_move_uci: uci, check: position.isCheck(), result: outcome ? "finished" : "*" });
  renderSelection();
  const pockets = $("pockets");
  pockets.hidden = !position.pockets;
  if (position.pockets) {
    pockets.replaceChildren(...["white", "black"].map((color) => el("div", { class: "pocket-row" },
      el("span", { text: color === "white" ? "White pocket" : "Black pocket" }),
      ...["pawn", "knight", "bishop", "rook", "queen"].filter((role) => position.pockets[color][role]).map((role) =>
        el("button", { type: "button", class: "quiet", "data-role": role, disabled: color !== position.turn || outcome ? "" : null,
          "aria-pressed": String(color === position.turn && role === dropRole), text: `${role} ×${position.pockets[color][role]}` })),
    )));
  }
}

let renderedMoveLine = [];
let moveRows = [];
let moveButtons = [null];
let activeMove;
let reviewVariation;

function renderReviewGlyph(button, node) {
  const kind = node.reviewDecision?.kind;
  const label = REVIEW_LABELS[kind];
  const glyph = button.querySelector(".mv-glyph");
  if (label?.glyph) {
    const mark = glyph ?? el("span", { class: "mv-glyph" });
    mark.dataset.kind = kind;
    mark.textContent = label.glyph;
    mark.title = label.name;
    if (!glyph) button.append(mark);
  } else glyph?.remove();
}

function buildMoveRows(list) {
  // Keep the rows before the line changes. Laying out a long game again on every move is slow.
  let start = 0;
  while (start < entries.length && entries[start] === renderedMoveLine[start]) start++;
  while (moveRows.length && moveRows.at(-1).first >= start - 1) {
    const { row, first } = moveRows.pop();
    row.remove();
    start = Math.min(start, first);
  }
  start = Math.max(1, start);
  moveButtons.length = start;
  const kept = moveRows.length;
  for (let index = start; index < entries.length; index++) {
    const parent = entries[index - 1];
    const before = parent.position;
    const white = before.turn === "white";
    if (white || index === 1) {
      const row = el("li", {}, el("span", { class: "no", text: `${before.fullmoves}.` }));
      if (!white) row.append(el("span", { class: "mv", "aria-hidden": "true", text: "…" }));
      moveRows.push({ row, first: index, variations: [] });
    }
    const { row, variations } = moveRows.at(-1);
    const entry = entries[index];
    const notation = `${before.fullmoves}${white ? "." : "..."}`;
    const button = el("button", {
      class: "mv", type: "button", "data-ply": index, "data-node": entry.id, tabindex: -1,
      "aria-label": `${notation} ${entry.san}`, text: entry.san,
    });
    renderReviewGlyph(button, entry);
    moveButtons.push(button);
    row.append(button);
    for (const other of parent.children) {
      if (other === entry) continue;
      const label = `${notation} ${other.san}`;
      const variation = el("button", {
        class: "mv", type: "button", "data-ply": index, "data-node": other.id,
        "aria-label": `Switch to ${label}`, text: label,
      });
      renderReviewGlyph(variation, other);
      variations.push(variation);
    }
  }
  const fragment = document.createDocumentFragment();
  for (const { row, variations } of moveRows.slice(kept)) {
    if (variations.length) row.append(el("div", { class: "variation-row", role: "group", "aria-label": "Variations" }, ...variations));
    fragment.append(row);
  }
  list.append(fragment);
  renderedMoveLine = entries;
}

function renderMoves() {
  const list = $("moves");
  const focused = list.contains(document.activeElement);
  if (renderedMoveLine !== entries) buildMoveRows(list);
  if (activeMove) {
    activeMove.removeAttribute("aria-current");
    activeMove.tabIndex = -1;
  }
  activeMove = moveButtons[Math.max(1, ply)];
  if (activeMove) {
    activeMove.tabIndex = 0;
    if (ply > 0) activeMove.setAttribute("aria-current", "true");
    if (focused) activeMove.focus({ preventScroll: true });
    const top = activeMove.offsetTop;
    const bottom = top + activeMove.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }
  $("moves-empty").hidden = entries.length > 1;
  $("moves-hint").hidden = entries.length === 1;
  $("ply-count").textContent = entries.length > 1 ? `${ply} of ${entries.length - 1} plies` : "";
  boardView.renderStepper(ply, entries.length - 1);
  $("reset").disabled = startingFen === INITIAL_FEN && !hasDraft();
}

function renderEngine() {
  const { engineResult, exactResult } = viewed();
  const native = engineResult?.lines ?? [];
  const exact = exactResult?.lines ?? [];
  const local = browserEnabled && !native.length ? browserResult : null;
  const candidates = native.length ? native : local?.lines ?? [];
  const lines = opponent || puzzle || coordinates ? [] : exact.length ? exact.map((line, index) => index === 0 && candidates[0]?.uci === line.uci ?
    { ...line, pv: candidates[0].pv } : line) : candidates;
  const top = lines[0];
  $("evalbar-white").style.transform = `scaleY(${whiteShare(top?.eval).toFixed(3)})`;
  $("evalbar-white").parentElement.dataset.unknown = String(!top);
  const state = engineResult?.state;
  $("engine-meta").textContent = exact.length ? "Exact, Lichess tablebase" : top && local ?
    `Browser Stockfish 19 Lite, depth ${top.depth}${local.state === "complete" ? ", complete" : ""}` : top && engineResult.id !== command?.id ?
    `Saved depth ${top.depth}` : top ?
    `Depth ${top.depth}${connected && state === "searching" ? ", searching" : state === "complete" ? ", complete" : ""}` : "";
  showEngineLimits(connected && !displaced ? nativeLimits : browserRequest && !exact.length ?
    { threads: 1, hash_mib: browserOptions.hash } : null);
  const status = $("connection");
  status.hidden = !paired || localOnly || !supportsEngine();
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
        el("p", { class: "line-pv" }),
        el("span", { class: "line-wdl", hidden: "" })));
    }
    const row = list.children[index];
    const button = row.querySelector("button");
    button.dataset.uci = line.uci;
    button.textContent = line.move;
    button.setAttribute("aria-label", `Play ${line.move}`);
    row.querySelector(".line-eval").textContent = displayEval(line.eval);
    row.querySelector(".line-pv").textContent = line.pv;
    const wdl = row.querySelector(".line-wdl");
    wdl.hidden = !line.wdl;
    if (line.wdl) wdl.textContent = `White win / draw / loss: ${line.wdl.map((value) => `${value / 10}%`).join(" / ")}`;
  });

  const browserButton = $("browser-engine");
  browserButton.disabled = !supportsEngine() || Boolean(opponent || puzzle || coordinates);
  $("study-offline").disabled = Boolean(opponent || puzzle || coordinates);
  browserButton.textContent = browserEnabled ? "Stop browser engine" : "Run engine in this browser";
  const browserNotice = $("browser-engine-status");
  const notice = supportsEngine() ? browserStatus : "This variant can be replayed here. Browser Stockfish is for standard chess.";
  if (browserNotice.textContent !== notice) browserNotice.textContent = notice;
  browserNotice.hidden = !notice;
  $("browser-engine-clear").disabled = !browserRequest;
  renderReviewPosition();
  review.showAvailability(entries.length > 1 && supportsEngine() && !opponent && !puzzle && !coordinates);
}

  predictor.render(connected && !displaced ? nativeLimits?.predictor : null, viewed(), lines[0]);
function renderReviewPosition() {
  const node = viewed();
  const evaluation = !opponent && !puzzle && !coordinates && node.review;
  $("review-position-eval").textContent = evaluation ?
    `Position: ${displayEval(evaluation.eval)}${evaluation.depth ? ` at depth ${evaluation.depth}` : ""}.` : "";
  review.showDecision(node.reviewDecision ?? (reviewVariation?.branch.has(node) ? reviewVariation.node.reviewDecision : undefined));
}

function positionRequest() {
  return { fen: startingFen, moves: entries.slice(1, ply + 1).map(({ uci }) => uci) };
}

function closeBrowserEngine() {
  browserEngine?.close();
  browserEngine = null;
  browserRequest = null;
}

function browserEngineFailed() {
  closeBrowserEngine();
  browserEnabled = false;
  browserResult = null;
  if (opponent) endOpponent("Stockfish couldn't reply. Start a new round to retry.");
  browserStatus = "Browser engine unavailable. Try again or use Lichess Analysis.";
  renderEngine();
}

function updateBrowserEngine(request, state, lines, pick) {
  if (request !== browserRequest) return;
  if (request.opponent) {
    if (state === "complete" && pick) play(parseSan(current(), pick), { scripted: true });
    else if (state === "complete") endOpponent("Stockfish couldn't find a legal reply.");
    return;
  }
  if (lines && lines[0].depth >= (browserResult?.lines[0]?.depth ?? 0)) {
    browserResult = { entry: request.entry, options: request.options, state, lines };
  } else if (browserResult) browserResult.state = state;
  const reduced = request.options.limitStrength || request.options.skill < 20;
  browserStatus = state === "complete" ? (reduced && pick ? `Stockfish would play ${pick} at the selected strength.` : "Browser search complete.") :
    "Stockfish 19 Lite is running in this browser.";
  renderEngine();
}

function syncBrowserEngine() {
  const entry = viewed();
  if (browserResult?.entry !== entry || browserResult?.options !== browserOptions) browserResult = null;
  if (opponent) {
    if (document.hidden || entry.position.isEnd() || entry.position.turn === opponent) {
      closeBrowserEngine();
      $("opponent-status").textContent = entry.position.isEnd() ? "Game over. The moves are ready to review." :
        document.hidden ? "Game paused while this tab is hidden." : "Your move.";
    } else if (browserRequest?.entry !== entry || browserRequest.options !== opponentOptions) {
      $("opponent-status").textContent = "Stockfish is thinking…";
      try {
        browserEngine ??= createBrowserEngine({ onUpdate: updateBrowserEngine, onError: browserEngineFailed });
        browserRequest = { ...positionRequest(), entry, position: entry.position, options: opponentOptions, opponent };
        browserEngine.setPosition(browserRequest);
      } catch {
        browserEngineFailed();
      }
    }
  } else if (puzzle || coordinates || review.active || !supportsEngine() || !browserEnabled || document.hidden) {
    closeBrowserEngine();
    if (browserEnabled && review.active) browserStatus = "Stockfish is reviewing the game.";
    else if (browserEnabled && document.hidden) browserStatus = "Browser engine paused while this tab is hidden.";
  } else {
    const exact = entry.exactResult?.lines?.length;
    const native = entry.engineResult?.lines?.length || (connected && !displaced);
    const paused = exact ? "Showing the exact Lichess tablebase result." : native ? "Using native Stockfish analysis." :
      entry.position.isEnd() ? "Move to an unfinished position to analyse." : "";
    if (paused) {
      browserEngine?.setPosition(null);
      browserRequest = null;
      browserStatus = paused;
    } else if (browserRequest?.entry !== entry || browserRequest?.options !== browserOptions) {
      if (!browserEngine) {
        try {
          browserEngine = createBrowserEngine({ onUpdate: updateBrowserEngine, onError: browserEngineFailed });
        } catch {
          browserEngineFailed();
          return;
        }
        browserStatus = "Loading Stockfish 19 Lite…";
      }
      browserRequest = { ...positionRequest(), entry, position: entry.position, options: browserOptions };
      browserEngine.setPosition(browserRequest);
    }
  }
  renderEngine();
}

async function checkTablebase(entry, signal) {
  const { position } = entry;
  if (localOnly || position.rules !== "chess" || entry.exactResult || position.isEnd() ||
      position.board.occupied.size() > 8 || !position.castles.castlingRights.isEmpty()) return;
  const { analysisDelay, cachedAnalysis, evaluate } = await import("/assets/broadcast-data.js");
  const game = { fen: makeFen(position.toSetup()), variant: "standard", published_analysis: true };
  const cached = cachedAnalysis(game);
  if (!cached) await new Promise((resolve) => setTimeout(resolve, Math.max(600, analysisDelay())));
  if (signal.aborted || document.hidden) return;
  const result = cached ?? await evaluate(game, signal);
  if (signal.aborted) return;
  entry.exactResult = result;
  syncBrowserEngine();
}

function submitPosition() {
  if (!sendPosition || !connected || displaced || localOnly) return;
  if (lastSubmitted === command.id) command.id = crypto.randomUUID();
  lastSubmitted = command.id;
  sendPosition({ ...command, guess: predictor.wants(viewed()) });
}

function saveDraft() {
  const draft = {
    fen: startingFen,
    headers: [...headers],
    rootComments: nodes[0].comments,
    branches: nodes.slice(1).map(({ parent, uci, comments, startingComments, nags }) => [parent, uci, { comments, startingComments, nags }]),
    choices: nodes.filter((node) => node.preferred && node.preferred !== node.children[0]).map((node) => node.preferred.id),
    chess960, localOnly, studyId, ply,
  };
  try {
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
    $("draft-warning").hidden = true;
  } catch {
    $("draft-warning").hidden = false;
  }
}

function renderStudyNotes() {
  const entry = viewed();
  const items = [...(entry.startingComments ?? []), ...(entry.comments ?? [])].map(parseComment);
  const notes = items.flatMap((comment) => {
    const parts = [];
    if (comment.text) parts.push(comment.text);
    if (comment.clock !== undefined) {
      const seconds = Math.floor(comment.clock);
      parts.push(`Clock: ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
    }
    if (comment.evaluation) parts.push(`PGN evaluation: ${"mate" in comment.evaluation ? `#${comment.evaluation.mate}` : comment.evaluation.pawns}`);
    return parts.map((text) => el("p", { text }));
  });
  if (entry.nags?.length) notes.push(el("p", { text: `Move annotations: ${entry.nags.map((nag) => `$${nag}`).join(", ")}` }));
  $("study-notes").replaceChildren(...notes);
  $("study-note").value = "";
  boardView.setAnnotations(items.flatMap((comment) => comment.shapes).map(({ from, to, color }) => ({
    from: makeSquare(from), to: makeSquare(to), color,
  })));
}

function showPly(next) {
  ply = next;
  selected = null;
  dropRole = undefined;
  displaced = false;
  saveDraft();
  if (paired) command = { id: crypto.randomUUID(), ...positionRequest() };
  renderPosition();
  renderMoves();
  renderStudyNotes();
  showOpening();
  clearPositionSearch();
  syncRelay();
  syncBrowserEngine();
  submitPosition();
  exactProbe?.abort();
  exactProbe = new AbortController();
  checkTablebase(viewed(), exactProbe.signal).catch(() => {});
}

function followMove(index, node) {
  if (entries[index] !== node) {
    entries[index - 1].preferred = node;
    entries = entries.slice(0, index);
    for (let next = node; next; next = next.preferred ?? next.children[0]) entries.push(next);
  }
  showPly(index);
}

function play(move, { scripted = false } = {}) {
  if (!scripted && opponent && current().turn !== opponent) return false;
  const entry = moveEntry(current(), move, chess960);
  if (!entry) return false;
  if (!scripted && puzzle && !puzzle.finished) {
    if (ply !== puzzle.start + puzzle.index) {
      $("puzzle-status").textContent = "Return to the latest puzzle position to continue.";
      return false;
    }
    const correct = puzzle.solution ? entry.uci === moveEntry(current(), parseUci(puzzle.solution[puzzle.index]))?.uci :
      entry.position.isCheckmate();
    if (!correct) {
      $("puzzle-status").textContent = puzzle.solution ? `${entry.san} is legal. There’s a better move here.` : `${entry.san} is legal, but it isn't checkmate.`;
      return false;
    }
  }
  const parent = viewed();
  const existing = parent.children.find((child) => child.uci === entry.uci);
  followMove(ply + 1, existing ?? addNode(nodes, parent, entry));
  if (!scripted && puzzle && !puzzle.finished) {
    puzzle.index++;
    if (puzzle.solution && puzzle.index < puzzle.solution.length) {
      play(parseUci(puzzle.solution[puzzle.index]), { scripted: true });
      puzzle.index++;
    }
    if (!puzzle.solution || puzzle.index >= puzzle.solution.length) finishPuzzle(true);
    else $("puzzle-status").textContent = `${entry.san} works. Now finish the line.`;
  }
  return true;
}

function chooseSquare(name) {
  if (coordinates) { answerCoordinate(name); return; }
  const to = parseSquare(name);
  const position = current();
  if (dropRole) {
    if (play({ role: dropRole, to })) return;
    dropRole = undefined;
    renderPosition();
    return;
  }
  if (destinations().has(to)) {
    const move = { from: selected, to };
    if (position.board.pawn.has(selected) && (to < 8 || to >= 56)) {
      promotionMove = move;
      const color = position.turn === "white" ? "w" : "b";
      const roles = ["queen", "rook", "bishop", "knight", "king"].filter((role) => position.isLegal({ ...move, promotion: role }));
      $("promotion-choices").replaceChildren(...roles.map((role) =>
        el("button", { value: role, "aria-label": `Promote to ${role}` },
          el("span", { class: "pc", "data-piece": color + (role === "knight" ? "N" : role[0].toUpperCase()) }))));
      promotion.returnValue = "cancel";
      promotion.showModal();
    } else play(move);
    return;
  }
  selected = selected !== to && position.board[position.turn].has(to) && !position.isEnd() ? to : null;
  renderSelection();
}

$("pockets").addEventListener("click", (event) => {
  const button = event.target.closest("[data-role]");
  if (!button) return;
  const role = button.dataset.role;
  dropRole = dropRole === role ? undefined : role;
  selected = null;
  renderPosition();
  squareNode(focusSquare)?.focus();
});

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
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
  if (event.key === "Escape") {
    selected = null;
    dropRole = undefined;
    renderPosition();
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
  dropRole = undefined;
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
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector("dialog[open]") ||
      event.target.closest("input, textarea, select, [contenteditable]")) return;
  event.preventDefault();
  const next = ply + (event.key === "ArrowLeft" ? -1 : 1);
  if (next >= 0 && next < entries.length) showPly(next);
});
$("reset").addEventListener("click", () => {
  if (hasDraft() && !window.confirm("Reset the board and clear the current moves and notes?")) return;
  resetPosition(Chess.default(), INITIAL_FEN);
  $("fen-input").value = "";
  $("fen-error").textContent = "";
});

function resetPosition(position, fen, variant = "Standard") {
  stopTraining();
  review.clear();
  headers = variant === "Standard" ? new Map() : new Map([["Variant", variant]]);
  chess960 = variant === "Chess960";
  studyId = undefined;
  nodes = [{ id: 0, position, children: [] }];
  entries = [nodes[0]];
  startingFen = fen;
  renderStudyTitle();
  showPly(0);
}
$("fen-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const variant = $("fen-variant").value;
  const result = positionFromInput($("fen-input").value, variant);
  if (!result) {
    $("fen-error").textContent = `Enter a legal FEN or four-field position for ${variant}.`;
    return;
  }
  if (hasDraft() && !window.confirm("Load this position and clear the current moves and notes?")) return;
  $("fen-error").textContent = "";
  $("fen-form").closest("details").open = false;
  resetPosition(result.position, result.fen, variant);
  focusBoard();
});
$("variant-start").addEventListener("click", () => {
  $("fen-input").value = variantStart($("fen-variant").value) ?? "";
  $("fen-input").focus();
});
$("download-diagram").addEventListener("click", () => downloadDiagram(makeFen(current().toSetup()), boardView.flipped));
document.addEventListener("visibilitychange", () => {
  syncBrowserEngine();
  if (document.hidden) {
    exactProbe?.abort();
  } else {
    exactProbe = new AbortController();
    checkTablebase(viewed(), exactProbe.signal).catch(() => {});
  }
});
window.addEventListener("pagehide", closeBrowserEngine);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) syncBrowserEngine();
});

$("browser-engine").addEventListener("click", () => {
  browserEnabled = !browserEnabled;
  browserStatus = "";
  if (!browserEnabled) browserResult = null;
  syncBrowserEngine();
});
$("browser-hash-recommendation").textContent = `Recommended${memory ? " for this device" : ""}: ${recommended.hash} MiB`;
fillBrowserOptions(browserOptions);
browserForm.elements.limitStrength.addEventListener("change", syncStrengthInputs);
browserForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const options = Object.fromEntries(Object.keys(recommended).map((name) => {
    const input = browserForm.elements.namedItem(name);
    return [name, input.disabled ? browserOptions[name] : input.type === "checkbox" ? input.checked : input.valueAsNumber];
  }));
  fillBrowserOptions(options);
  applyBrowserOptions(options);
});
$("browser-engine-recommended").addEventListener("click", () => {
  fillBrowserOptions(recommended);
  applyBrowserOptions(recommended);
});
$("browser-engine-clear").addEventListener("click", () => {
  browserEngine?.clearHash();
  browserResult = browserRequest = null;
  $("browser-settings-status").textContent = "Hash clears before the next search.";
  syncBrowserEngine();
});

// Opening a new pairing link in this tab keeps the board ready to analyse.
window.addEventListener("hashchange", () => {
  if (new URLSearchParams(location.hash.slice(1)).has("session")) location.reload();
});

try {
  const draft = JSON.parse(sessionStorage.getItem(draftKey));
  if (draft) {
    const tags = new Map(draft.headers ?? []);
    const position = startingPosition(new Map([...tags, ["FEN", draft.fen]])).unwrap();
    const tree = [{ id: 0, position, children: [], comments: draft.rootComments }];
    const branches = draft.branches ?? draft.moves.map((uci, index) => [index, uci]);
    for (const [parentId, uci, annotations] of branches) {
      const parent = tree[parentId];
      const entry = parent && moveEntry(parent.position, parseUci(uci), draft.chess960);
      if (!entry) throw new Error("Invalid saved move");
      addNode(tree, parent, { ...entry, ...annotations });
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
    headers = tags;
    chess960 = draft.chess960 === true;
    localOnly = draft.localOnly === true;
    studyId = draft.studyId;
    ply = Math.max(0, Math.min(Math.trunc(Number(draft.ply)) || 0, entries.length - 1));
  }
} catch {
  sessionStorage.removeItem(draftKey);
}

function syncRelay() {
  $("pairing").hidden = paired || localOnly || !supportsEngine();
  if (!paired || localOnly || !supportsEngine()) {
    relayController?.abort();
    relayController = sendPosition = undefined;
    connected = false;
    return;
  }
  if (sendPosition) return;
  relayController = new AbortController();
  connection = "Connecting to Stockfish…";
  sendPosition = connectRelay("/analysis/position", {
    protocols: ["flagfall", session],
    signal: relayController.signal,
    onMessage(data) {
      if (typeof data.connected === "boolean") {
        connected = data.connected;
        nativeLimits = data.engine;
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
      syncBrowserEngine();
    },
      } else if (data.id === command.id && data.guess) {
        viewed().guess = data.guess;
    onClose() {
      connected = false;
      connection = "Could not reach the engine relay. Retrying…";
      syncBrowserEngine();
    },
  });
}

function renderStudyTitle() {
  $("analysis-title").textContent = headers.size && gameTitle(headers) !== "Untitled game" ? gameTitle(headers) : "Analysis board";
  $("study-offline").checked = localOnly;
  $("library-name").value = headers.get("FlagfallName") ?? "";
  $("library-collection").value = headers.get("FlagfallCollection") ?? "";
  const variant = [...$("fen-variant").options].find(({ value }) => value === headers.get("Variant"));
  $("fen-variant").value = variant?.value ?? "Standard";
}

function focusBoard() {
  $("analysis-title").focus({ preventScroll: true });
  document.querySelector(".analysis-stage").scrollIntoView({ block: "nearest" });
}

function loadStudy(game, { id, initialPly = 0, confirm = true } = {}) {
  const next = studyTree(game);
  if (confirm && hasDraft() &&
      !window.confirm("Open this game in the analysis board? Save your current game to the library first if you want to keep it.")) return false;
  stopTraining();
  review.clear();
  nodes = next.tree;
  startingFen = next.fen;
  headers = new Map(game.headers);
  chess960 = next.chess960;
  studyId = id;
  localOnly = true;
  const path = (headers.get("FlagfallLine") ?? "").split(" ").filter(Boolean);
  let parent = nodes[0];
  for (const uci of path) {
    const child = parent.children.find((node) => node.uci === uci);
    if (!child) break;
    parent.preferred = child;
    parent = child;
  }
  entries = [];
  for (let node = nodes[0]; node; node = node.preferred ?? node.children[0]) entries.push(node);
  renderStudyTitle();
  showPly(Math.max(0, Math.min(Math.trunc(Number(initialPly)) || 0, entries.length - 1)));
  focusBoard();
  return true;
}

$("study-offline").addEventListener("change", (event) => {
  if (opponent || puzzle || coordinates) {
    event.target.checked = true;
    return;
  }
  localOnly = event.target.checked;
  if (localOnly) {
    for (const node of nodes) {
      delete node.exactResult;
      delete node.engineResult;
    }
  }
  showPly(ply);
});

$("move-input-form").addEventListener("submit", (event) => {
      delete node.guess;
  event.preventDefault();
  const input = $("move-input");
  const played = play(parseSan(current(), input.value.trim()) ?? parseUci(input.value.trim()));
  $("move-input-status").textContent = played ? "" : "Enter a legal move for this position, such as Nf3 or g1f3.";
  if (played) input.value = "";
});

$("study-note-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const note = $("study-note").value.replace(/}/g, "").trim();
  if (!note) return;
  (viewed().comments ??= []).push(note);
  saveDraft();
  renderStudyNotes();
});

function endOpponent(message) {
  if (!opponent) return;
  opponent = opponentOptions = undefined;
  closeBrowserEngine();
  $("opponent-start").textContent = "Play Stockfish from here";
  $("opponent-status").textContent = message;
  renderEngine();
}

function stopTraining() {
  endOpponent("");
  $("opponent-status").textContent = "";
  puzzle = undefined;
  $("puzzle-status").textContent = "";
  $("puzzle-solution").disabled = true;
  $("puzzle-exit").hidden = true;
  if (coordinates) endCoordinates();
  $("coordinate-status").textContent = "";
}

function beginOpponent(side) {
  if (!supportsEngine() || current().isEnd()) {
    $("opponent-status").textContent = "Choose an unfinished standard chess position first.";
    return;
  }
  stopTraining();
  review.clear();
  browserEnabled = false;
  closeBrowserEngine();
  browserStatus = "";
  opponent = side;
  opponentOptions = { ...browserOptions, lines: 1, time: 0.5, depth: 0, wdl: false, skill: Number($("opponent-skill").value), limitStrength: false };
  $("opponent-start").textContent = "End computer play";
  localOnly = true;
  renderStudyTitle();
  showPly(ply);
  focusBoard();
}

$("opponent-start").addEventListener("click", () => {
  if (opponent) endOpponent("Computer play ended. Review the moves on the board.");
  else beginOpponent($("opponent-side").value);
});

$("endgame-practise").addEventListener("click", () => {
  const setup = endgameDrills[$("endgame-position").value];
  if (setup && loadStudy(puzzleGame(setup))) beginOpponent("white");
});

function coordinateTarget(previous) {
  const file = Math.floor(Math.random() * (previous === undefined ? 64 : 63));
  return previous !== undefined && file >= previous ? file + 1 : file;
}

function answerCoordinate(square) {
  if (square !== makeSquare(coordinates.target)) {
    coordinates.attempts++;
    $("coordinate-status").textContent = `That was ${square}. Find ${makeSquare(coordinates.target)}.`;
    return;
  }
  coordinates.attempts++;
  coordinates.hits++;
  coordinates.target = coordinateTarget(coordinates.target);
  $("coordinate-status").textContent = `${coordinates.hits} correct. Now find ${makeSquare(coordinates.target)}.`;
}

function endCoordinates() {
  $("coordinate-status").textContent = `${coordinates.hits} correct from ${coordinates.attempts} attempts.`;
  $("coordinate-start").textContent = "Train board coordinates";
  coordinates = undefined;
}

$("coordinate-start").addEventListener("click", () => {
  if (coordinates) {
    endCoordinates();
    syncBrowserEngine();
    return;
  }
  stopTraining();
  review.clear();
  coordinates = { target: coordinateTarget(), hits: 0, attempts: 0 };
  $("coordinate-start").textContent = "End coordinate drill";
  $("coordinate-status").textContent = `Find ${makeSquare(coordinates.target)} on the board.`;
  localOnly = true;
  renderStudyTitle();
  showPly(ply);
  focusBoard();
  squareNode(focusSquare)?.focus({ preventScroll: true });
});

function finishPuzzle(solved) {
  puzzle.finished = true;
  $("puzzle-solution").disabled = true;
  $("puzzle-status").textContent = solved ? `You found it. ${viewed().san} finishes the line.` :
    `Solution played. ${viewed().san} finishes the line.`;
  if (solved) {
    try { localStorage.setItem(`flagfall.solved.${puzzle.id}`, "true"); } catch {}
  }
}

function startPuzzle(input) {
  if (!loadStudy(puzzleGame(input))) return;
  browserEnabled = false;
  browserStatus = "";
  puzzle = { ...input, start: ply, index: 0, finished: false };
  $("puzzle-exit").hidden = false;
  $("puzzle-solution").disabled = false;
  const side = current().turn === "white" ? "White" : "Black";
  $("puzzle-status").textContent = `${side} to move. ${puzzle.solution ? "Find the best move." : "Find mate in one."}`;
  try {
    if (localStorage.getItem(`flagfall.solved.${puzzle.id}`)) $("puzzle-status").textContent += " You’ve solved this one before.";
  } catch {}
  syncBrowserEngine();
}

$("puzzle-next").addEventListener("click", () => {
  drillIndex = (drillIndex + 1) % mateDrills.length;
  startPuzzle(mateDrills[drillIndex]);
});
$("puzzle-reviewed").disabled = !reviewedDrills.length;
$("puzzle-reviewed").addEventListener("click", () => {
  if (!reviewedDrills.length) return;
  reviewedDrillIndex = (reviewedDrillIndex + 1) % reviewedDrills.length;
  try { startPuzzle(reviewedDrills[reviewedDrillIndex]); }
  catch { $("puzzle-status").textContent = "This saved position couldn't be replayed."; }
});
$("puzzle-daily").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const root = nodes[0];
  button.disabled = true;
  try {
    const { getDailyPuzzle } = await import("/assets/broadcast-data.js");
    const { puzzle: daily } = await getDailyPuzzle();
    if (nodes[0] === root) startPuzzle({ ...daily, title: "Lichess daily puzzle" });
  } catch {
    $("puzzle-status").textContent = "Couldn't load the daily puzzle. Try a mate drill on this device.";
  } finally {
    button.disabled = false;
  }
});
$("puzzle-solution").addEventListener("click", () => {
  if (!puzzle || puzzle.finished) return;
  showPly(puzzle.start + puzzle.index);
  if (puzzle.solution) {
    for (const uci of puzzle.solution.slice(puzzle.index)) play(parseUci(uci), { scripted: true });
  } else {
    play(mateMove(current()), { scripted: true });
  }
  finishPuzzle(false);
});
$("puzzle-exit").addEventListener("click", () => { stopTraining(); syncBrowserEngine(); });

const files = setupStudyFiles({
  loadStudy,
  currentGame: () => ({ id: studyId, root: nodes[0], title: gameTitle(headers), ply, path: positionRequest().moves,
    exportPgn: (tags = []) => writeStudy(new Map([...headers, ...tags]), nodes, startingFen) }),
  markSaved(id, root, tags) {
    if (nodes[0] !== root) return;
    studyId = id;
    for (const [name, value] of tags) headers.set(name, value);
    saveDraft();
  },
  currentFen: () => makeFen(current().toSetup()),
  positionLink() {
    const info = new URLSearchParams({ fen: makeFen(current().toSetup()), variant: variant() });
    return `${location.origin}/analysis/#${info}`;
  },
});
const review = setupGameReview({
  getLine: () => entries.length > 1 && supportsEngine() ? { fen: startingFen, entries: entries.slice() } : null,
  goTo(entry) { if (nodes[entry.id] === entry) goToStudyNode(entry); },
  playLine(decision, { moves }) {
    const { entry } = decision;
    if (nodes[entry.id] !== entry) return;
    let parent = entry;
    const branch = new Set();
    for (const uci of moves) {
      const move = moveEntry(parent.position, parseUci(uci), chess960);
      if (!move) break;
      const child = parent.children.find((node) => node.uci === move.uci) ?? addNode(nodes, parent, move);
      parent.preferred = child;
      branch.add(child);
      parent = child;
    }
    const [first] = branch;
    if (!first) return;
    reviewVariation = { node: decision.node, branch };
    goToStudyNode(first);
    focusBoard();
  },
  onDecision(node) {
    if (!node) reviewVariation = undefined;
    const selector = node ? `button[data-node="${node.id}"]` : "button[data-node]";
    for (const button of $("moves").querySelectorAll(selector)) renderReviewGlyph(button, nodes[Number(button.dataset.node)]);
    if (!node || node === viewed() || node === reviewVariation?.node) renderReviewPosition();
  },
  onState: syncBrowserEngine,
  onMoments(moments) {
    const newDrills = moments.map(({ entry, choice }) => {
      const fen = makeFen(entry.position.toSetup());
      return { id: `review:${fen}`, fen, solution: [choice.uci], title: "Position from your review" };
    });
    const ids = new Set(newDrills.map(({ id }) => id));
    reviewedDrills = [...newDrills, ...reviewedDrills.filter(({ id }) => !ids.has(id))];
    reviewedDrillIndex = -1;
    $("puzzle-reviewed").disabled = false;
    try { localStorage.setItem(practiceQueueKey, JSON.stringify(reviewedDrills)); } catch {}
  },
  hash: recommended.hash,
});

function goToStudyNode(entry) {
  const line = [entry];
  for (let child = entry; child.parent !== undefined;) {
    const parent = nodes[child.parent];
    parent.preferred = child;
    line.push(parent);
    child = parent;
  }
  entries = line.reverse();
  const index = entries.length - 1;
  for (let child = entry.preferred ?? entry.children[0]; child; child = child.preferred ?? child.children[0]) entries.push(child);
  showPly(index);
}

const showOpening = setupOpeningIndex({
  path: () => supportsEngine() ? entries.slice(0, ply + 1).reverse() : null,
  loadStudy,
});
const clearPositionSearch = setupStudyDiscovery({
  getPosition: current,
const predictor = setupPredictor({
  onOpen: submitPosition,
  play(uci) {
    play(parseUci(uci));
    squareNode(uci.slice(2, 4))?.focus();
  },
});
  variant,
  canSendPosition: () => !localOnly && !opponent && !puzzle && !coordinates,
  viewFiles(pgn) { return files.preview(pgn, { reveal: true }); },
  play: (move) => { if (play(move)) focusBoard(); },
});
setupOfflineAnalysis();
$("open-pgn").addEventListener("click", () => files.open());
const sharedPosition = new URLSearchParams(location.hash.slice(1));
if (sharedPosition.has("fen")) {
  const tag = sharedPosition.get("variant") ?? "standard";
  try {
    const fen = sharedPosition.get("fen");
    loadStudy(defaultGame(() => new Map([["Variant", tag], ["FEN", fen], ["SetUp", "1"]])));
  } catch {
    files.open();
    files.message("This position link does not contain a legal position.");
  }
  history.replaceState(null, "", location.pathname + location.search);
}
if (["#open-pgn", "#watch-game"].includes(location.hash)) {
  if (location.hash === "#open-pgn") files.open();
  else {
    try {
      const transfer = JSON.parse(sessionStorage.getItem(studyTransferKey));
      sessionStorage.removeItem(studyTransferKey);
      if (!loadStudy(readPgn(transfer.pgn).games[0], { initialPly: transfer.ply })) {
        files.open();
        files.preview(transfer.pgn);
      }
    } catch {
      files.open();
      files.message("Couldn't open that Watch game. Download its PGN and open the file here.");
    }
  }
  history.replaceState(null, "", location.pathname + location.search);
}
renderStudyTitle();
showPly(ply);
