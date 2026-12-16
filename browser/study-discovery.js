import { makeFen } from "chessops/fen";
import { makeSan } from "chessops/san";
import { parseUci } from "chessops/util";
import { el } from "/assets/board.js";

const $ = (id) => document.getElementById(id);
const stats = new Intl.NumberFormat();
const outcomes = {
  win: "Loss", loss: "Win", draw: "Draw", "cursed-win": "Draw (50-move rule)", "blessed-loss": "Draw (50-move rule)",
  "syzygy-win": "Loss without move limit", "syzygy-loss": "Win without move limit",
};
let chesscomRetryAt = 0;

async function chesscomArchive(user, month, signal) {
  if (Date.now() < chesscomRetryAt) throw new Error("Chess.com asked for a pause. Try again in a minute.");
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) throw new Error("Choose an archive month.");
  const response = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user.toLowerCase())}/games/${month.replace("-", "/")}/pgn`, {
    credentials: "omit", signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) {
      chesscomRetryAt = Date.now() + 60_000;
      throw new Error("Chess.com asked for a pause. Try again in a minute.");
    }
    throw new Error("Couldn't read this Chess.com archive. Check the name and month.");
  }
  return response.body;
}

export function setupStudyDiscovery({ getPosition, variant, canSendPosition, viewFiles, play }) {
  let positionSearch;
  const showMessage = (id, message) => { $(id).textContent = message; };
  function tieToPosition() {
    positionSearch?.abort();
    positionSearch = new AbortController();
    return positionSearch.signal;
  }
  function clearPositionSearch() {
    positionSearch?.abort();
    if (!positionSearch) return;
    positionSearch = undefined;
    $("explorer-moves").replaceChildren();
    $("tablebase-moves").replaceChildren();
    showMessage("position-data-status", "");
    $("opening-moves-button").disabled = false;
    $("tablebase-button").disabled = false;
  }

  $("opening-moves-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    clearPositionSearch();
    if (!canSendPosition()) { showMessage("position-data-status", "Turn off Keep this game offline to look up this position."); return; }
    if (variant() !== "standard") { showMessage("position-data-status", "Opening statistics are available for standard chess."); return; }
    const signal = tieToPosition();
    const position = getPosition();
    const source = $("explorer-source").value;
    $("opening-moves-button").disabled = true;
    showMessage("position-data-status", "Looking up this position…");
    try {
      const { openingMoves } = await import("/assets/broadcast-data.js");
      const result = await openingMoves(source, makeFen(position.toSetup(), { epd: true }), signal);
      if (signal.aborted) return;
      const rows = (result.moves ?? []).flatMap(({ uci, white, draws, black }) => {
        const move = parseUci(uci);
        if (!move || !position.isLegal(move)) return [];
        const button = el("button", { type: "button", class: "quiet", text: makeSan(position, move) });
        button.addEventListener("click", () => play(move));
        return [el("tr", {}, el("td", {}, button), ...[white, draws, black].map((count) => el("td", { text: stats.format(count) })))];
      });
      $("explorer-moves").replaceChildren(...rows);
      showMessage("position-data-status", rows.length ? `${stats.format(result.white + result.draws + result.black)} matching games.` : "No indexed games for this position.");
    } catch (error) {
      if (!signal.aborted) showMessage("position-data-status", error.status === 429 ? "The explorer asked for a pause." : "The explorer couldn't return results.");
    } finally {
      if (!signal.aborted) $("opening-moves-button").disabled = false;
    }
  });

  $("tablebase-button").addEventListener("click", async () => {
    clearPositionSearch();
    if (!canSendPosition()) { showMessage("position-data-status", "Turn off Keep this game offline to look up this position."); return; }
    const position = getPosition();
    const game = { fen: makeFen(position.toSetup()), variant: variant() };
    const signal = tieToPosition();
    $("tablebase-button").disabled = true;
    showMessage("position-data-status", "Checking the endgame…");
    try {
      const { tablebaseDetails } = await import("/assets/broadcast-data.js");
      const result = await tablebaseDetails(game, signal);
      if (signal.aborted) return;
      const rows = (result?.moves ?? []).flatMap((move) => {
        const parsed = parseUci(move.uci);
        if (!parsed || !position.isLegal(parsed)) return [];
        const button = el("button", { type: "button", class: "quiet", text: makeSan(position, parsed) });
        button.addEventListener("click", () => play(parsed));
        return [el("tr", {}, el("td", {}, button), el("td", { text: outcomes[move.category] ?? "Unknown" }),
          el("td", { text: Number.isFinite(move.dtz) ? String(Math.abs(move.dtz)) : "Unknown" }))];
      });
      $("tablebase-moves").replaceChildren(...rows);
      showMessage("position-data-status", rows.length ? "Outcomes for the side to move. DTZ is distance to a pawn move or capture." : "No tablebase moves found for this position.");
    } catch (error) {
      if (!signal.aborted) showMessage("position-data-status", error.status === 429 ? "The tablebase asked for a pause." : "The tablebase couldn't return results.");
    } finally {
      if (!signal.aborted) $("tablebase-button").disabled = false;
    }
  });

  const source = $("public-games-provider");
  const month = $("public-games-month");
  const dates = $("public-games-dates");
  let archive;
  function syncMonth() {
    const needsMonth = source.value === "chesscom";
    month.required = needsMonth;
    month.disabled = !needsMonth;
    $("public-games-month-row").hidden = !needsMonth;
    dates.hidden = needsMonth;
  }
  source.addEventListener("change", syncMonth);
  syncMonth();
  const now = new Date();
  month.value = now.toISOString().slice(0, 7);
  $("public-games-cancel").addEventListener("click", () => archive?.abort());
  $("public-games-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("public-games-button");
    button.disabled = true;
    const user = $("public-games-user").value.trim();
    const provider = source.value;
    archive = new AbortController();
    const { signal } = archive;
    $("public-games-cancel").hidden = false;
    showMessage("public-games-status", "Loading public games…");
    try {
      const since = $("public-games-since").valueAsNumber;
      const end = $("public-games-until").valueAsNumber;
      const until = Number.isFinite(end) ? end + 86_400_000 - 1 : undefined;
      if (provider === "lichess" && since > until) { showMessage("public-games-status", "Choose an end date on or after the start date."); return; }
      const pgn = provider === "chesscom" ? await chesscomArchive(user, month.value, signal) :
        await (await import("/assets/broadcast-data.js")).publicGameHistory(user, since, until, signal);
      await viewFiles(pgn);
      showMessage("public-games-status", signal.aborted ? "Game import stopped." : "See Games and library for the import.");
    } catch (error) {
      showMessage("public-games-status", signal.aborted ? "Game import stopped." : error.status === 429 ? "Lichess asked for a pause." :
        provider === "chesscom" && error.name === "Error" ? error.message : "Couldn't load public games for this account.");
    } finally {
      button.disabled = false;
      archive = undefined;
      $("public-games-cancel").hidden = true;
    }
  });

  let studyRequest;
  $("public-study-cancel").addEventListener("click", () => studyRequest?.abort());
  $("public-study-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("public-study-button");
    button.disabled = true;
    studyRequest = new AbortController();
    const { signal } = studyRequest;
    $("public-study-cancel").hidden = false;
    showMessage("public-study-status", "Loading the study…");
    try {
      const value = $("public-study-url").value.trim();
      const url = new URL(value.startsWith("lichess.org/") ? `https://${value}` : value);
      const path = url.pathname.match(/^\/study\/([A-Za-z0-9]{8})(?:\/([A-Za-z0-9]{8}))?\/?$/);
      if (url.origin !== "https://lichess.org" || !path) throw new TypeError("Invalid link");
      const { publicStudyPgn } = await import("/assets/broadcast-data.js");
      const pgn = await publicStudyPgn(path[1], path[2], signal);
      await viewFiles(pgn);
      showMessage("public-study-status", signal.aborted ? "Study import stopped." : "See Games and library for the study import.");
    } catch (error) {
      showMessage("public-study-status", signal.aborted ? "Study import stopped." : error instanceof TypeError ? "Paste a public Lichess study or chapter link, or open its exported PGN." :
        "Couldn't load this study. If it needs sign-in, download the PGN from Lichess and open it here.");
    } finally {
      button.disabled = false;
      studyRequest = undefined;
      $("public-study-cancel").hidden = true;
    }
  });

  $("fide-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("fide-button");
    button.disabled = true;
    $("fide-results").replaceChildren();
    showMessage("fide-status", "Looking up FIDE players…");
    try {
      const { fidePlayers } = await import("/assets/broadcast-data.js");
      const players = await fidePlayers($("fide-query").value.trim(), AbortSignal.timeout(12_000));
      $("fide-results").replaceChildren(...players.filter(({ id }) => Number.isInteger(id)).map((player) =>
        el("li", {}, el("a", { href: `https://ratings.fide.com/profile/${player.id}`, text: `${player.title ?? ""} ${player.name}`.trim() }),
          el("p", { class: "study-help", text: [player.federation, ...[["Classical", player.standard], ["Rapid", player.rapid],
            ["Blitz", player.blitz]].filter(([, rating]) => rating > 0).map(([label, rating]) => `${label} ${rating}`)].filter(Boolean).join(", ") }))));
      showMessage("fide-status", players.length ? "Ratings from the FIDE lists via Lichess." : "No matching FIDE players.");
    } catch {
      showMessage("fide-status", "Couldn't load FIDE players. Try again later.");
    } finally {
      button.disabled = false;
    }
  });

  return clearPositionSearch;
}
