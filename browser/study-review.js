import { displayEval, el, whiteShare } from "/assets/board.js";
import { gameAccuracy, JUDGEMENTS, judgement, parseScore } from "/assets/game-accuracy.js";
import { createBrowserEngine } from "./browser-engine.js";

const $ = (id) => document.getElementById(id);

export function setupGameReview({ getLine, goTo, onState, onMoments, hash }) {
  const status = $("game-review-status");
  const progress = $("game-review-progress");
  const button = $("game-review-run");
  let run;

  function stop(message = "Review stopped. Results so far are still available.") {
    if (!run) return;
    const moments = summary(run);
    if (moments.length) onMoments(moments);
    run.engine?.close();
    run = null;
    status.textContent = message;
    onState();
  }

  function showAvailability(available) {
    button.textContent = run ? "Stop review" : "Review this line";
    button.disabled = !run && !available;
  }

  function summary({ entries, results }) {
    const scores = results.map((line) => parseScore(line?.eval));
    const accuracy = scores.length === entries.length && scores.every(Boolean) ?
      gameAccuracy(scores, entries[0].position.turn === "white") : {};
    $("game-review-accuracy").textContent = Object.entries(accuracy).map(([color, value]) =>
      `${color === "white" ? "White" : "Black"}: ${value}% accuracy`).join(" / ");
    const chances = results.map((line) => line && whiteShare(line.eval));
    const points = chances.flatMap((score, index) => score === undefined ? [] :
      [`${chances[index - 1] === undefined ? "M" : "L"}${(300 * index) / Math.max(1, entries.length - 1)},${(1 - score) * 70 + 1}`]);
    const graph = $("game-review-graph");
    graph.hidden = points.length < 2;
    graph.querySelector(".review-line").setAttribute("d", points.join(" "));
    const moments = [];
    for (let i = 1; i < results.length; i++) {
      const entry = entries[i - 1];
      const previous = results[i - 1];
      if (!previous?.uci || !results[i] || previous.uci === entries[i].uci) continue;
      const sign = entry.position.turn === "white" ? 1 : -1;
      const loss = (chances[i - 1] - chances[i]) * sign;
      if (loss <= 0) continue;
      const kind = scores[i - 1] && scores[i] && judgement(scores[i - 1], scores[i], sign === 1);
      moments.push({ entry, loss, kind, choice: previous, played: entries[i].san, score: results[i].eval });
    }
    const ranked = moments.sort((a, b) => b.loss - a.loss);
    $("game-review-moments").replaceChildren(...ranked.map((item) => {
      const { entry, choice, kind, played, score } = item;
      const moveNumber = `${entry.position.fullmoves}${entry.position.turn === "white" ? "." : "..."}`;
      const jump = el("button", { class: "quiet", type: "button", text: `${moveNumber}${played}` });
      jump.addEventListener("click", () => goTo(entry));
      return el("li", {}, jump,
        el("p", { text: `${kind ? `${JUDGEMENTS[kind].name}. ` : ""}Played ${played} (${displayEval(score)}). Stockfish prefers ${choice.move} (${displayEval(choice.eval)}).` }),
        el("p", { class: "study-help", text: choice.pv }));
    }));
    $("game-review-summary").hidden = !ranked.length;
    return ranked;
  }

  function advance(active) {
    while (active.index < active.entries.length) {
      const entry = active.entries[active.index];
      if (!entry.position.isEnd()) {
        active.engine.setPosition({ fen: active.fen, moves: active.entries.slice(1, active.index + 1).map(({ uci }) => uci),
          position: entry.position, options: active.options });
        return;
      }
      const winner = entry.position.outcome()?.winner;
      record(active, { eval: winner ? (winner === "white" ? "#+0" : "#-0") : "0.00", depth: 0 });
    }
    stop(`Reviewed ${active.results.filter(Boolean).length} of ${active.entries.length} positions.`);
  }

  function record(active, line) {
    if (line) active.entries[active.index].review = line;
    active.results.push(line);
    active.index++;
    progress.value = active.index;
    status.textContent = `Reviewing position ${active.index} of ${active.entries.length}.`;
  }

  button.addEventListener("click", () => {
    if (run) { stop(); return; }
    const line = getLine();
    if (!line) return;
    const duration = $("game-review-time");
    if (!duration.reportValidity()) return;
    const options = { lines: 1, hash, time: duration.valueAsNumber, depth: 0, skill: 20, elo: 2000,
      limitStrength: false, wdl: false };
    const active = run = { ...line, options, index: 0, results: [], lastLine: undefined };
    status.textContent = "Loading Stockfish for this review…";
    progress.max = line.entries.length;
    progress.value = 0;
    progress.hidden = false;
    summary(active);
    onState();
    try {
      active.engine = createBrowserEngine({
        onUpdate(_request, state, lines) {
          if (run !== active) return;
          if (lines?.length) active.lastLine = lines[0];
          if (state !== "complete") return;
          record(active, active.lastLine);
          active.lastLine = undefined;
          advance(active);
        },
        onError() { if (run === active) stop("Stockfish couldn't finish this review. You can try again."); },
      });
      advance(active);
    } catch {
      stop("Stockfish couldn't start this review. You can try again.");
    }
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  window.addEventListener("pagehide", () => stop());
  return {
    get active() { return Boolean(run); },
    showAvailability,
    clear() {
      run?.engine?.close();
      run = null;
      status.textContent = "";
      progress.hidden = true;
      $("game-review-graph").hidden = true;
      $("game-review-accuracy").textContent = "";
      $("game-review-summary").hidden = true;
      $("game-review-moments").replaceChildren();
    },
  };
}
