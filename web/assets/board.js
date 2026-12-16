const FILES = "abcdefgh";
const SVG_NS = "http://www.w3.org/2000/svg";
const PIECE_NAMES = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

export function displayEval(text) {
  return String(text ?? "").replace(/^(#?)-/, "$1\u2212");
}

export function showEngineLimits(engine) {
  const { threads, hash_mib: hash } = engine ?? {};
  const node = document.getElementById("engine-resources");
  const text = Number.isSafeInteger(threads) && threads > 0 && Number.isSafeInteger(hash) && hash > 0
    ? `Configured: ${threads} ${threads === 1 ? "thread" : "threads"}, ${hash} MiB hash` : "";
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
}

export const TABLEBASE_WIN = /^TB (1-0|0-1)$/;

// Evaluations are shown from White's point of view.
export function whiteShare(text) {
  const raw = String(text ?? "").trim();
  const won = raw.match(TABLEBASE_WIN);
  if (won) return won[1] === "1-0" ? 1 : 0;
  const mate = raw.match(/^[#M]\s*([+-]?)(\d+)|^([+-])[#M](\d+)/i);
  if (mate) return (mate[1] || mate[3]) === "-" ? 0 : 1;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? 1 / (1 + Math.exp(-0.368 * value)) : 0.5;
}

export function parseFen(fen) {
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

export function createBoard({ interactive = false, canAnnotate, onFlip }) {
  const board = document.getElementById("board");
  const overlay = document.getElementById("board-annotations");
  const description = document.getElementById("board-desc");
  const flip = document.getElementById("flip");
  const stepper = document.querySelector(".stepper");
  const [first, previous, next, last] = stepper.querySelectorAll("button");
  const marks = new Map();
  let drag = null;
  let flipped = localStorage.getItem("flagfall.flipped") === "true";

  function renderStepper(ply, count) {
    const focused = document.activeElement;
    first.disabled = previous.disabled = ply === 0;
    last.disabled = next.disabled = ply === count;
    if (stepper.contains(focused) && focused.disabled) {
      (count ? (ply === 0 ? next : previous) : flip).focus({ preventScroll: true });
    }
  }

  function squareCenter(square) {
    const file = FILES.indexOf(square[0]);
    const rank = Number(square[1]);
    return flipped ? [7.5 - file, rank - 0.5] : [file + 0.5, 8.5 - rank];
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

  function renderMarks() {
    const preview = drag?.target ? drag.origin + drag.target : null;
    const shapes = [];
    for (const [key, color] of marks) {
      if (key !== preview) shapes.push(annotationShape(key, color));
    }
    if (preview) shapes.push(annotationShape(preview, drag.color, true));
    overlay.replaceChildren(...shapes);
  }

  function clearAnnotations() {
    if (!marks.size && !drag) return;
    marks.clear();
    drag = null;
    renderMarks();
  }

  function setAnnotations(shapes) {
    drag = null;
    marks.clear();
    for (const { from, to, color } of shapes) marks.set(from + to, color === "yellow" ? "orange" : color);
    renderMarks();
  }

  function build() {
    const ranks = flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
    const files = flipped ? [...FILES].reverse() : [...FILES];
    const nodes = ranks.flatMap((rank, row) => files.map((file, col) => {
      const square = el(interactive ? "button" : "div", {
        class: "sq",
        type: interactive ? "button" : null,
        "data-square": file + rank,
        "data-dark": String((FILES.indexOf(file) + rank) % 2 === 1),
      });
      if (col === 0) square.append(el("span", { class: "coord coord-rank", text: String(rank) }));
      if (row === 7) square.append(el("span", { class: "coord coord-file", text: file }));
      return square;
    }));
    board.replaceChildren(...nodes, overlay);
    board.parentElement.dataset.flipped = String(flipped);
    flip.setAttribute("aria-pressed", String(flipped));
    renderMarks();
  }

  function render(game) {
    const { squares, turn } = parseFen(game?.fen);
    const uci = game?.last_move_uci ?? "";
    const moved = new Set(uci.includes("@") ? [uci.slice(2)] : uci.length >= 4 ? [uci.slice(0, 2), uci.slice(2, 4)] : []);
    const checkedKing = (game?.check ?? /[+#]$/.test(game?.last_move ?? "")) ? (turn === "w" ? "K" : "k") : null;

    for (const node of board.querySelectorAll(".sq")) {
      const square = node.dataset.square;
      const ch = squares.get(square) ?? "";
      if (node.dataset.piece !== ch) {
        node.querySelector(".pc")?.remove();
        if (ch) node.append(el("span", { class: "pc", "data-piece": `${ch === ch.toUpperCase() ? "w" : "b"}${ch.toUpperCase()}` }));
        node.dataset.piece = ch;
        if (interactive) {
          const piece = ch && `${ch === ch.toUpperCase() ? "white" : "black"} ${PIECE_NAMES[ch.toLowerCase()]}`;
          node.setAttribute("aria-label", `${square}, ${piece || "empty"}`);
        }
      }
      if (moved.has(square)) node.dataset.mark = "move";
      else if (node.dataset.mark) delete node.dataset.mark;
      node.dataset.check = String(Boolean(checkedKing && ch === checkedKing));
    }

    const mover = turn === "w" ? "White" : "Black";
    const last = game?.last_move ?? game?.moves?.at(-1);
    board.setAttribute("aria-label", game ?
      `Board ${last ? `after ${last}` : "at the start"}. ${game.result === "*" ? `${mover} to move.` : ""}`.trim() : "Empty board");
    const parts = ["White", "Black"].map((side) => {
      const pieces = [...squares].filter(([, ch]) => (side === "White") === (ch === ch.toUpperCase()));
      const groups = Object.entries({ king: "k", queen: "q", rook: "r", bishop: "b", knight: "n", pawn: "p" });
      const text = groups.flatMap(([name, symbol]) => {
        const locations = pieces.filter(([, ch]) => ch.toLowerCase() === symbol).map(([square]) => square).sort();
        return locations.length ? [`${name}${locations.length > 1 ? "s" : ""} ${locations.join(" ")}`] : [];
      });
      return `${side}: ${text.join(", ") || "no pieces"}.`;
    });
    description.textContent = game ? parts.join(" ") : "";
  }

  function annotationTarget(event) {
    const square = document.elementFromPoint(event.clientX, event.clientY)?.closest(".sq");
    return square && board.contains(square) ? square.dataset.square : null;
  }

  board.addEventListener("contextmenu", (event) => event.preventDefault());
  board.addEventListener("pointerdown", (event) => {
    if (event.button === 0) clearAnnotations();
    if (event.button !== 2 || !canAnnotate()) return;
    const origin = event.target.closest(".sq")?.dataset.square;
    if (!origin) return;
    event.preventDefault();
    board.setPointerCapture(event.pointerId);
    const red = event.ctrlKey || event.shiftKey;
    const color = event.altKey ? (red ? "orange" : "blue") : (red ? "red" : "green");
    drag = { pointerId: event.pointerId, origin, target: origin, color };
    renderMarks();
  });
  board.addEventListener("pointermove", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    const target = annotationTarget(event);
    if (target === drag.target) return;
    drag.target = target;
    renderMarks();
  });
  board.addEventListener("pointerup", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    const target = annotationTarget(event);
    if (target) {
      const key = drag.origin + target;
      if (marks.get(key) === drag.color) marks.delete(key);
      else marks.set(key, drag.color);
    }
    drag = null;
    renderMarks();
  });
  board.addEventListener("lostpointercapture", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    drag = null;
    renderMarks();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector("dialog[open]")) clearAnnotations();
  });
  flip.addEventListener("click", () => {
    drag = null;
    flipped = !flipped;
    localStorage.setItem("flagfall.flipped", String(flipped));
    build();
    onFlip();
  });
  build();
  return { render, renderStepper, clearAnnotations, setAnnotations, get flipped() { return flipped; } };
}
