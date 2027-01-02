import { parseUci } from "chessops/util";
import { el } from "/assets/board.js";
import { moveEntry } from "./study-pgn.js";

const SHOWN = 5;
// Stockfish changes its mind too often before this depth to compare its first choice.
const COMPARE_DEPTH = 12;
const $ = (id) => document.getElementById(id);
const percent = (p) => p < .01 ? "<1%" : `${Math.round(p * 100)}%`;

export function setupPredictor({ onOpen, play }) {
  const panel = $("predictor");
  let rendered;
  let view = {};

  const wants = (entry) => panel.open && !entry.position.isEnd() && (!entry.guess || Boolean(entry.guess.error));

  function render() {
    const { name, entry, best } = view;
    if (!name || !panel.open) return;
    const { guess, position } = entry;
    const key = [name, entry, guess, best?.uci];
    if (rendered?.every((value, index) => value === key[index])) return;
    rendered = key;
    const { moves = [], fullHistory, pastGames, credit } = guess ?? {};
    // Move counts may only be shown with their source.
    const counts = Boolean(credit) && pastGames > 0;
    $("predictor-status").textContent = position.isEnd() ? "The game is over in this position." :
      guess?.error ? "Couldn't predict this position. Step to another move and back to retry." :
      guess ? "" : "Predicting… The first guess can take up to 30 seconds while the model loads.";
    $("predictor-label").hidden = !moves.length;
    $("predictor-lines").replaceChildren(...moves.slice(0, SHOWN).map(({ uci, p, timesPlayed }) => {
      const { san } = moveEntry(position, parseUci(uci));
      return el("li", {},
        el("button", { class: "line-move", type: "button", "data-uci": uci, "aria-label": `Play ${san}`, text: san }),
        el("span", { class: "line-eval", text: fullHistory ? percent(p) : "" }),
        el("span", { class: "side-meta", text: counts && timesPlayed ? `Played here ${timesPlayed} of ${pastGames} times` : "" }));
    }));
    const rank = moves.findIndex(({ uci }) => uci === best?.uci);
    $("predictor-compare").textContent = rank < 0 ? "" : rank === 0 ? `${best.move} is Stockfish's first choice too.` :
      `Stockfish prefers ${best.move}, the model's guess number ${rank + 1}${fullHistory ? ` (${percent(moves[rank].p)})` : ""}.`;
    $("predictor-note").textContent = !moves.length ? "" : [
      fullHistory ? "" : "Less reliable here because earlier moves are missing, so this is a ranking without percentages.",
      `Trained to predict ${name}'s moves. Not ${name}'s own opinion.`,
      counts ? `${credit}.` : "",
    ].filter(Boolean).join(" ");
  }

  panel.addEventListener("toggle", () => {
    if (!panel.open) return;
    render();
    if (wants(view.entry)) onOpen();
  });
  $("predictor-lines").addEventListener("click", (event) => {
    const uci = event.target.closest("button[data-uci]")?.dataset.uci;
    if (uci) play(uci);
  });

  return {
    wants,
    render(name, entry, best) {
      view = { name, entry, best: best?.depth < COMPARE_DEPTH ? undefined : best };
      panel.hidden = !name;
      const title = name ? `What would ${name} play?` : "";
      if ($("predictor-title").textContent !== title) $("predictor-title").textContent = title;
      render();
    },
  };
}
