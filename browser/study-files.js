import { el } from "/assets/board.js";
import { downloadText } from "/assets/study-transfer.js";
import { makePgn } from "chessops/pgn";
import { deleteStudy, listStudies, restoreStudies, saveStudy } from "./study-library.js";
import { gameTitle, readPgn, readPgnStream, studyTree } from "./study-pgn.js";

const $ = (id) => document.getElementById(id);
const slug = (value) => value.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "game";

export function setupStudyFiles({ loadStudy, currentGame, markSaved, currentFen, positionLink }) {
  const panel = $("study-files");
  const select = $("pgn-games");
  const text = $("pgn-text");
  const file = $("pgn-file");
  const list = $("library-games");
  let games = [];
  let saved = [];
  let libraryRevision = 0;
  const message = (value) => { $("study-files-status").textContent = value; };
  const libraryMessage = (value) => { $("library-status").textContent = value; };

  let previewVersion = 0;
  async function preview(pgn, { reveal = false } = {}) {
    const version = ++previewVersion;
    games = [];
    $("pgn-selection").hidden = true;
    $("library-restore").hidden = true;
    try {
      if (pgn === null) throw new Error("No PGN data was returned.");
      const result = typeof pgn === "string" ? readPgn(pgn) : await readPgnStream(pgn);
      if (version !== previewVersion) return;
      if (reveal) panel.open = true;
      games = result.games;
      const options = document.createDocumentFragment();
      games.forEach(({ headers }, index) => options.append(el("option", { value: String(index), text: `${index + 1}. ${gameTitle(headers)}` })));
      select.replaceChildren(options);
      $("pgn-selection").hidden = false;
      $("library-restore").hidden = false;
      message(`${games.length} ${games.length === 1 ? "game" : "games"} found.`);
      if (panel.open && (reveal || panel.contains(document.activeElement))) select.focus();
    } catch (error) {
      if (version !== previewVersion) return;
      if (reveal && error.name !== "AbortError") open();
      message(error.message);
    }
  }

  function renderLibrary() {
    const query = $("library-search").value.trim().toLocaleLowerCase();
    const matches = saved.filter(({ name, title, collection }) =>
      `${name} ${title} ${collection}`.toLocaleLowerCase().includes(query));
    const existing = list.value;
    const options = document.createDocumentFragment();
    for (const { id, name, collection } of matches) options.append(el("option", { value: id, text: collection ? `${collection}: ${name}` : name }));
    list.replaceChildren(options);
    if (matches.some(({ id }) => id === existing)) list.value = existing;
    $("library-entries").hidden = !matches.length;
    $("library-download").disabled = !saved.length;
    $("library-count").textContent = !saved.length ? "No games saved on this device." :
      `${matches.length} of ${saved.length} ${saved.length === 1 ? "game" : "games"}`;
  }

  async function refreshLibrary() {
    const revision = ++libraryRevision;
    try {
      const entries = await listStudies();
      if (revision !== libraryRevision) return;
      saved = entries.sort((a, b) => b.updated - a.updated);
      renderLibrary();
    } catch {
      if (revision === libraryRevision) libraryMessage("This browser couldn't open the local library. You can still download your PGN.");
    }
  }

  panel.addEventListener("toggle", () => { if (panel.open) refreshLibrary(); });
  window.addEventListener("focus", () => { if (panel.open) refreshLibrary(); });
  $("pgn-form").addEventListener("submit", (event) => {
    event.preventDefault();
    preview(text.value);
  });
  file.addEventListener("change", () => {
    const chosen = file.files[0];
    if (!chosen) return;
    text.value = "";
    message(`Reading ${chosen.name}…`);
    preview(chosen.stream());
  });
  $("pgn-open").addEventListener("click", () => {
    if (!games.length) return;
    try {
      const game = games[Number(select.value)];
      if (!loadStudy(game, { initialPly: Number(game.headers.get("FlagfallPly")) })) return;
      $("library-name").value = game.headers.get("FlagfallName") ?? gameTitle(game.headers);
      $("library-collection").value = game.headers.get("FlagfallCollection") ?? "";
      message("Game opened. Connected analysis is off for this game.");
    } catch (error) {
      message(error.message);
    }
  });
  $("library-restore").addEventListener("click", async (event) => {
    const current = games.slice();
    if (!current.length) return;
    const button = event.currentTarget;
    button.disabled = true;
    const restored = [];
    try {
      for (const game of current) {
        try { studyTree(game); } catch { continue; }
        const title = gameTitle(game.headers);
        const name = game.headers.get("FlagfallName") ?? title;
        const collection = game.headers.get("FlagfallCollection") ?? "";
        game.headers.set("FlagfallName", name);
        restored.push({ id: crypto.randomUUID(), title, name, collection, ply: Number(game.headers.get("FlagfallPly")) || 0,
          updated: Date.now(), pgn: makePgn(game) });
      }
      if (restored.length) await restoreStudies(restored);
      message(`Added ${restored.length} of ${current.length} ${current.length === 1 ? "game" : "games"} to the library.`);
      await refreshLibrary();
    } catch {
      message("Couldn't add the PGN to the library.");
    } finally {
      button.disabled = false;
    }
  });
  $("pgn-download-study").addEventListener("click", () => {
    const { exportPgn, title } = currentGame();
    downloadText(exportPgn(), `${slug(title)}.pgn`);
  });
  async function copy(value, label) {
    try {
      await navigator.clipboard.writeText(value);
      message(`${label} copied.`);
    } catch {
      const manual = $("study-copy-text");
      manual.hidden = false;
      manual.value = value;
      manual.setAttribute("aria-label", `${label} to copy`);
      manual.focus();
      manual.select();
      message(`Copy the selected ${label}.`);
    }
  }
  $("copy-fen").addEventListener("click", () => copy(currentFen(), "FEN"));
  $("copy-position-link").addEventListener("click", () => copy(positionLink(), "Position link"));
  $("library-search").addEventListener("input", renderLibrary);
  $("library-save-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("library-save");
    const { id, title, exportPgn, ply, path, root } = currentGame();
    const name = $("library-name").value.trim() || title;
    const collection = $("library-collection").value.trim();
    const tags = [["FlagfallName", name], ["FlagfallCollection", collection], ["FlagfallPly", String(ply)], ["FlagfallLine", path.join(" ")]];
    const pgn = exportPgn(tags);
    const game = {
      id: id ?? crypto.randomUUID(), title, pgn, ply, updated: Date.now(), name, collection,
    };
    button.disabled = true;
    try {
      await saveStudy(game);
      markSaved(game.id, root, tags);
      libraryMessage(`Saved ${game.name} on this device.`);
      await refreshLibrary();
      if ([...list.options].some(({ value }) => value === game.id)) list.value = game.id;
    } catch {
      libraryMessage("Couldn't save this game. Download a PGN copy instead.");
    } finally {
      button.disabled = false;
    }
  });
  $("library-open").addEventListener("click", () => {
    const entry = saved.find(({ id }) => id === list.value);
    if (!entry) return;
    try {
      const [game] = readPgn(entry.pgn).games;
      if (loadStudy(game, { id: entry.id, initialPly: entry.ply })) {
        $("library-name").value = entry.name;
        $("library-collection").value = entry.collection;
        libraryMessage(`Opened ${entry.name}.`);
      }
    } catch (error) {
      libraryMessage(error.message);
    }
  });
  $("library-delete").addEventListener("click", async () => {
    const entry = saved.find(({ id }) => id === list.value);
    if (!entry || !window.confirm(`Remove ${entry.name} from this device's library?`)) return;
    try {
      await deleteStudy(entry.id);
      libraryMessage(`Removed ${entry.name} from the library.`);
      await refreshLibrary();
    } catch {
      libraryMessage("Couldn't remove the selected game.");
    }
  });
  $("library-download").addEventListener("click", () => {
    const entries = saved.map(({ pgn }) => pgn);
    if (entries.length) downloadText(entries.join("\n"), "flagfall-library.pgn");
  });

  function open() {
    panel.open = true;
    panel.querySelector("summary").focus({ preventScroll: true });
    panel.scrollIntoView({ block: "start" });
  }

  return { preview, message, open };
}
