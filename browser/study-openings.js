import { makeFen } from "chessops/fen";
import { el } from "/assets/board.js";
import { readPgn } from "./study-pgn.js";

const $ = (id) => document.getElementById(id);

export function setupOpeningIndex({ path, loadStudy }) {
  const panel = $("study-openings");
  const matches = $("opening-matches");
  let data;
  let loading = false;

  function showOpening() {
    if (!panel.open || !data) return;
    const positions = path();
    $("opening-position").textContent = positions ? "No named opening on this line yet." : "Opening names are for standard chess.";
    for (const entry of positions ?? []) {
      const epd = makeFen(entry.position.toSetup(), { epd: true });
      const opening = data[epd];
      if (opening) {
        $("opening-position").textContent = `${opening[0]} ${opening[1]}`;
        return;
      }
    }
  }

  function search() {
    const query = $("opening-search").value.trim().toLocaleLowerCase();
    const entries = query && data ? Object.values(data).filter(([eco, name]) =>
      `${eco} ${name}`.toLocaleLowerCase().includes(query)) : [];
    matches.replaceChildren(...entries.map(([eco, name, moves]) => {
      const button = el("button", { class: "quiet", type: "button", text: `${eco} ${name}` });
      button.addEventListener("click", () => {
        const [game] = readPgn(moves).games;
        game.headers.set("Event", name);
        game.headers.set("ECO", eco);
        game.headers.set("Opening", name);
        loadStudy(game, { initialPly: [...game.moves.mainline()].length });
      });
      return el("li", {}, button, el("p", { class: "study-help", text: moves }));
    }));
    $("opening-search-status").textContent = query && !entries.length ? "No matching opening names." : "";
  }

  async function load() {
    if (!panel.open || loading || data) { showOpening(); return; }
    loading = true;
    $("opening-position").textContent = "Loading opening names…";
    try {
      const response = await fetch("/assets/opening-index-48a8c0e.json");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
      showOpening();
      search();
    } catch {
      $("opening-position").textContent = "Could not load opening names. Reopen this section to try again.";
    } finally {
      loading = false;
    }
  }
  panel.addEventListener("toggle", load);
  $("opening-search").addEventListener("input", search);
  return showOpening;
}
