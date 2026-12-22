import { displayEval, el, whiteShare } from "/assets/board.js";
import { gameAccuracy, parseScore } from "/assets/game-accuracy.js";
import { createBrowserEngine } from "./browser-engine.js";
import {
  assessMove, confirmDecision, describeDecision, isTurningPoint, legalReviewMoves, needsRecheck, promoteDecision,
  REVIEW_LABELS, sacrificeSearches, soundOffer,
} from "./review-evidence.js";

const $ = (id) => document.getElementById(id);

function moveLabel({ entry, node }) {
  return `${entry.position.fullmoves}${entry.position.turn === "white" ? "." : "..."}${node.san}`;
}

function showOverview({ entries, results }) {
  const scores = results.map(({ lines }) => parseScore(lines[0]?.eval));
  const comparisons = entries.slice(1, scores.length).map(({ reviewDecision }, index) => {
    if (reviewDecision?.basis === "verified") return [parseScore(reviewDecision.choice.eval), parseScore(reviewDecision.played.eval)];
    if (reviewDecision?.basis === "legal") return [scores[index], scores[index]];
  });
  const accuracy = scores.length === entries.length && scores.every(Boolean) ?
    gameAccuracy(scores, entries[0].position.turn === "white", comparisons) : {};
  $("game-review-accuracy").textContent = Object.entries(accuracy).map(([color, value]) =>
    `${color === "white" ? "White" : "Black"}: ${value}% estimated accuracy`).join(" / ");
  const chances = results.map(({ lines }) => lines[0] && whiteShare(lines[0].eval));
  const points = chances.flatMap((score, index) => score === undefined ? [] :
    [`${chances[index - 1] === undefined ? "M" : "L"}${(300 * index) / (entries.length - 1)},${(1 - score) * 70 + 1}`]);
  const graph = $("game-review-graph");
  graph.hidden = points.length < 2;
  graph.querySelector(".review-line").setAttribute("d", points.join(" "));
}

export function setupGameReview({ getLine, goTo, playLine, onState, onDecision, onMoments, hash }) {
  const status = $("game-review-status");
  const progress = $("game-review-progress");
  const button = $("game-review-run");
  const mode = $("game-review-mode");
  const duration = $("game-review-time");
  const recheckTime = $("game-review-recheck-time");
  const depth = $("game-review-depth");
  const decisionPanel = $("game-review-decision");
  const momentsPanel = $("game-review-summary");
  const momentsList = $("game-review-moments");
  let run;
  let displayed;

  function showDecision(decision) {
    if (displayed === decision) return;
    displayed = decision;
    decisionPanel.hidden = !decision;
    decisionPanel.replaceChildren();
    if (!decision) return;
    const { choice, candidates, played, kind, basis, sacrifice } = decision;
    const badge = basis === "preliminary" ? "First pass" : REVIEW_LABELS[kind].name;
    const comparison = basis === "verified" && choice.uci !== played.uci ?
      `: ${choice.move} ${displayEval(choice.eval)} vs. ${played.move} ${displayEval(played.eval)}` : "";
    const detail = basis === "legal" ? "Legal move count" : basis === "verified" ?
      `Same position, depth ${choice.depth}${comparison}.` :
      basis === "preliminary" ? "First-pass estimates · White’s point of view" :
        "The search did not confirm a stable comparison.";
    decisionPanel.append(
      el("h4", {}, moveLabel(decision), el("span", { class: "review-badge", "data-kind": kind, text: badge })),
      el("p", { text: describeDecision(decision) }),
      el("p", { class: "study-help", text: detail }),
    );
    function appendLine(line, prefix, rank) {
      const evaluation = line.eval ? ` (${displayEval(line.eval)})` : "";
      const playedTag = rank && line.uci === played.uci ? " · Played" : "";
      const load = el("button", { class: "quiet", type: "button", "data-review-rank": rank,
        text: `${prefix}${line.move}${evaluation}${playedTag}` });
      load.addEventListener("click", () => playLine(decision, line));
      decisionPanel.append(el("div", { class: "study-row review-variation" }, load, el("p", { class: "study-help", text: line.pv })));
    }
    const separateComparison = basis === "verified" && (!candidates.includes(choice) || !candidates.includes(played));
    if (separateComparison && choice.uci !== played.uci) appendLine(choice, "Rechecked choice: ");
    if (separateComparison || !candidates.some(({ uci }) => uci === played.uci)) {
      appendLine(played, separateComparison ? "Rechecked played move: " : "Played: ");
    }
    if (candidates.length) {
      decisionPanel.append(el("p", { class: "study-help", text: `Stockfish candidates at depth ${candidates[0].depth}. Scores are from White’s point of view.` }));
      candidates.forEach((line, index) => appendLine(line, `${index + 1}. `, index + 1));
    }
    if (sacrifice) {
      appendLine(sacrifice.accepted, "Accepts the offer: ");
      appendLine(sacrifice.declined, "Declines the offer: ");
    }
  }

  function close() {
    const active = run;
    run = undefined;
    active?.engine?.close();
    active?.finishSearch?.();
  }

  function stop(message = "Review stopped. Results so far are still available.") {
    if (!run) return;
    const active = run;
    close();
    showOverview(active);
    const moments = active.entries.slice(1).map(({ reviewDecision }) => reviewDecision).filter(isTurningPoint);
    moments.sort((a, b) => (b.severity ? b.loss : 0) - (a.severity ? a.loss : 0));
    const fragment = document.createDocumentFragment();
    for (const item of moments) {
      const jump = el("button", { class: "quiet", type: "button", text: moveLabel(item) });
      jump.addEventListener("click", () => goTo(item.node));
      fragment.append(el("li", {}, jump,
        el("span", { class: "review-badge", "data-kind": item.kind, text: REVIEW_LABELS[item.kind].name }),
        el("p", { class: "review-moment-summary", text: describeDecision(item) })));
    }
    momentsList.replaceChildren(fragment);
    momentsPanel.hidden = !moments.length;
    const errors = moments.filter(({ severity }) => severity);
    if (errors.length) onMoments(errors);
    status.textContent = message;
    onState();
  }

  function search(active, index, options, searchMoves) {
    return new Promise((resolve) => {
      const request = { fen: active.fen, moves: active.moves.slice(0, index), position: active.entries[index].position,
        options, searchMoves, includeMoves: true };
      active.result = { lines: [], previous: [] };
      active.finishSearch = resolve;
      active.engine.setPosition(request);
    });
  }

  function publish(node, decision) {
    node.reviewDecision = decision;
    onDecision(node);
  }

  async function review(active) {
    const { entries, results, scanOptions, deepOptions, adaptive } = active;
    const target = deepOptions.depth;
    const comparisonOptions = deepOptions.lines === 2 ? deepOptions : { ...deepOptions, lines: 2 };
    const candidates = [];
    for (let index = 0; index < entries.length; index++) {
      const node = entries[index];
      status.textContent = `${adaptive ? "Scanning" : "Analyzing"} position ${index + 1} of ${entries.length}.`;
      const terminal = node.position.outcome();
      const result = terminal ? { lines: [{ eval: terminal.winner ? (terminal.winner === "white" ? "#+0" : "#-0") : "0.00" }] } :
        await search(active, index, scanOptions);
      if (run !== active) return;
      results.push(result);
      node.review = result.lines[0];
      progress.value = index + 1;
      if (!index) { onDecision(node); continue; }
      const entry = entries[index - 1];
      const root = results[index - 1];
      const decision = assessMove(entry, node, root, result.lines[0]);
      if (legalReviewMoves(entry.position, 2).length === 1) {
        decision.kind = "forced";
        decision.basis = "legal";
      } else if (!adaptive || needsRecheck(decision, root)) candidates.push(index);
      publish(node, decision);
    }
    showOverview(active);

    progress.max = entries.length + candidates.length;
    let checked = 0;
    let verified = 0;
    for (const index of candidates) {
      const entry = entries[index - 1];
      const node = entries[index];
      const scan = results[index - 1];
      const scanDepth = scan.lines[0]?.depth ?? 0;
      const limit = adaptive ? `${deepOptions.time} s per search` : `depth ${target}`;
      status.textContent = `Checking ${moveLabel({ entry, node })} at ${limit} (${checked + 1} of ${candidates.length}).`;
      const root = adaptive ? await search(active, index - 1, deepOptions) : scan;
      if (run !== active) return;
      const choice = root.lines[0];
      const paired = choice && !root.lines.some(({ uci }) => uci === node.uci) ?
        await search(active, index - 1, comparisonOptions, [choice.uci, node.uci]) : root;
      if (run !== active) return;
      let decision = { ...assessMove(entry, node, root, results[index].lines[0], paired),
        candidates: scan.lines.length ? scan.lines : root.lines, basis: "unconfirmed" };
      confirmDecision(decision, root, paired, Math.max(target, scanDepth));
      if (decision.basis !== "verified" && (choice?.depth ?? 0) < scanDepth) {
        decision = { ...node.reviewDecision, basis: "unconfirmed" };
      }
      if (choice && choice.depth >= (entry.review?.depth ?? 0)) entry.review = choice;
      promoteDecision(decision, entry.reviewDecision);
      publish(node, decision);
      onDecision(entry);
      if (decision.basis === "verified") {
        verified++;
        const probe = sacrificeSearches(decision);
        if (probe) {
          const options = { ...deepOptions, lines: 1 };
          const accepted = await search(active, index, options, probe.accept);
          if (run !== active) return;
          const declined = await search(active, index, options, probe.decline);
          if (run !== active) return;
          if (accepted.lines[0]?.depth >= target && declined.lines[0]?.depth >= target) {
            const sacrifice = soundOffer(decision, probe, accepted.lines[0], declined.lines[0]);
            if (sacrifice) {
              const upgraded = { ...decision, sacrifice };
              promoteDecision(upgraded, entry.reviewDecision);
              publish(node, upgraded);
            }
          }
        }
      }
      progress.value = entries.length + ++checked;
    }
    const covered = results.filter(({ lines }) => lines.length).length;
    stop(`Reviewed ${covered} of ${entries.length} positions. ${verified} of ${checked} rechecked moves confirmed.`);
  }

  function syncMode() {
    const adaptive = mode.value === "adaptive";
    duration.closest("label").hidden = !adaptive;
    recheckTime.closest("label").hidden = !adaptive;
    depth.closest("label").hidden = adaptive;
  }
  mode.addEventListener("change", syncMode);
  syncMode();
  button.addEventListener("click", () => {
    if (run) { stop(); return; }
    const line = getLine();
    if (!line) return;
    const adaptive = mode.value === "adaptive";
    if (adaptive ? !duration.reportValidity() || !recheckTime.reportValidity() : !depth.reportValidity()) return;
    const scanOptions = { lines: 5, hash, time: adaptive ? duration.valueAsNumber : 0,
      depth: adaptive ? 0 : depth.valueAsNumber, skill: 20, elo: 2000,
      limitStrength: false, wdl: false };
    const deepOptions = adaptive ? { ...scanOptions, lines: 2, time: recheckTime.valueAsNumber } : scanOptions;
    const active = run = { ...line, adaptive, scanOptions, deepOptions, results: [], moves: line.entries.slice(1).map(({ uci }) => uci) };
    status.textContent = "Loading Stockfish for this review…";
    progress.max = line.entries.length;
    progress.value = 0;
    progress.hidden = false;
    for (const node of line.entries) {
      delete node.review;
      delete node.reviewDecision;
    }
    showOverview(active);
    momentsPanel.hidden = true;
    momentsList.replaceChildren();
    showDecision();
    onDecision();
    onState();
    try {
      active.engine = createBrowserEngine({
        onUpdate(_request, state, lines) {
          if (run !== active) return;
          const result = active.result;
          if (lines?.length && lines[0].depth >= (result.lines[0]?.depth ?? 0)) {
            if (lines[0].depth > (result.lines[0]?.depth ?? 0)) result.previous = result.lines;
            result.lines = lines;
          }
          if (state === "complete") active.finishSearch(result);
        },
        onError() { if (run === active) stop("Stockfish couldn't finish this review. You can try again."); },
      });
      review(active).catch(() => {
        if (run === active) stop("Stockfish couldn't finish this review. Results so far are still available.");
      });
    } catch {
      stop("Stockfish couldn't start this review. You can try again.");
    }
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  window.addEventListener("pagehide", () => stop());
  return {
    get active() { return Boolean(run); },
    showDecision,
    showAvailability(available) {
      button.textContent = run ? "Stop review" : "Review this line";
      button.disabled = !run && !available;
    },
    clear() {
      close();
      status.textContent = "";
      progress.hidden = true;
      $("game-review-graph").hidden = true;
      $("game-review-accuracy").textContent = "";
      momentsPanel.hidden = true;
      momentsList.replaceChildren();
      showDecision();
    },
  };
}
