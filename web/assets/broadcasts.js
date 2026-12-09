import {
  analysisDelay, analysisKey, cachedAnalysis, directory, evaluate, getPublicGame, getRoundGames,
  getRoundInfo, getTour, mayHaveTablebase, parseSource, phaseStarts, publicId, replayGame,
} from "./broadcast-data.js";

const CHAMPIONSHIP = "qfkdt8mn";
const REFRESH = 30_000;
const $ = (id) => document.getElementById(id);

function route({ tour, round, board, game }) {
  const params = new URLSearchParams();
  if (tour) params.set("broadcast", tour);
  if (round) params.set("round", round);
  if (board) params.set("board", board);
  if (game) params.set("game", game);
  return `/?${params}`;
}

function dateTime(time) {
  return new Date(time).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function waitText(time) {
  return `Next check at ${new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
}

export function setupBroadcasts({ el, present, mirrorGames, championship, disabledSources, selected, setAnalysis, setContext, setStatus, announce }) {
  let nextPage = 1;
  let loadingDirectory = false;
  const seen = new Set([CHAMPIONSHIP]);
  const dialog = $("event-dialog");
  const groups = new Map();
  let source;
  let refreshTimer;
  let refreshAt = 0;
  let refreshing = false;
  let refreshAgain = false;
  let analysisTimer;
  let analysis;
  let selectedKey;

  function eventGroup(title) {
    if (!groups.has(title)) {
      const rows = el("div");
      groups.set(title, rows);
      $("event-results").append(el("section", {}, el("h3", { text: title }), rows));
    }
    return groups.get(title);
  }

  function appendEvents(title, previews, status) {
    let first;
    for (const { tour, round } of previews) {
      if (!publicId(tour?.id) || seen.has(tour.id) || !tour.name) continue;
      seen.add(tour.id);
      const href = route({ tour: tour.id });
      const current = tour.id === source?.tour;
      const detail = status === "Upcoming" && round?.startsAt ? `Starts ${dateTime(round.startsAt)}` : round?.name;
      const link = el("a", { class: "event-row", href, "aria-current": current ? "page" : null, "data-live": String(status === "Live") },
        el("span", {}, tour.name, detail ? el("small", {}, el("br"), detail) : ""),
        el("span", { text: status }),
      );
      eventGroup(title).append(link);
      first ??= link;
    }
    return first;
  }

  async function showEvents(moveFocus = false) {
    if (loadingDirectory || nextPage === null) return;
    loadingDirectory = true;
    $("directory-action")?.remove();
    const status = el("p", { id: "directory-action", class: "lines-empty", role: "status", text: "Loading events from Lichess." });
    $("event-results").append(status);
    try {
      const data = await directory(nextPage);
      status.remove();
      if (nextPage === 1) {
        const active = data.active ?? [];
        appendEvents("Live now", active.filter(({ round }) => round?.ongoing), "Live");
        appendEvents("Upcoming", data.upcoming ?? [], "Upcoming");
        appendEvents("Other events", active.filter(({ round }) => !round?.ongoing), "");
      }
      const first = appendEvents("Finished", data.past.currentPageResults, "");
      nextPage = data.past.nextPage ?? null;
      if (nextPage !== null) {
        const more = el("button", { id: "directory-action", class: "quiet", type: "button", text: "Show more finished events" });
        more.addEventListener("click", () => showEvents(true));
        $("event-results").append(more);
      }
      if (moveFocus && dialog.open) (first ?? $("directory-action") ?? $("championship-link")).focus();
    } catch (error) {
      status.textContent = error.status === 429 ? `Lichess asked for a pause. ${waitText(error.retryAt)}` : "Lichess didn't respond.";
      const retry = el("button", { class: "quiet", type: "button", text: "Try again" });
      retry.addEventListener("click", () => showEvents(true));
      status.append(retry);
    } finally {
      loadingDirectory = false;
    }
  }

  function openDialog() {
    dialog.showModal();
    (dialog.querySelector('[aria-current="page"]') ?? $("championship-link")).focus();
    if (nextPage === 1) showEvents();
  }

  $("source-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const input = $("source-input");
    const button = form.querySelector("button");
    const message = $("source-error");
    const target = parseSource(input.value);
    if (!target) {
      message.textContent = "Paste a Lichess broadcast or game link, or an 8-character ID.";
      input.setAttribute("aria-invalid", "true");
      return;
    }
    if (!target.id) {
      location.assign(route(target));
      return;
    }
    button.disabled = true;
    input.removeAttribute("aria-invalid");
    message.textContent = "Checking Lichess…";
    try {
      try {
        await getTour(target.id);
        if (dialog.open) location.assign(route({ tour: target.id }));
      } catch (error) {
        if (error.status !== 404) throw error;
        try {
          await getRoundInfo(target.id);
          if (dialog.open) location.assign(route({ round: target.id }));
        } catch (error) {
          if (error.status !== 404) throw error;
          if (dialog.open) location.assign(route({ game: target.id }));
        }
      }
    } catch (error) {
      message.textContent = error.status === 429 ? `Lichess asked for a pause. ${waitText(error.retryAt)}` : "Lichess didn't respond.";
    } finally {
      button.disabled = false;
    }
  });

  function scheduleRefresh(delay) {
    clearTimeout(refreshTimer);
    refreshAt = Date.now() + delay;
    if (!document.hidden) refreshTimer = setTimeout(refresh, Math.min(delay, 2_147_483_647));
  }

  async function refresh() {
    if (!source) return;
    if (refreshing) {
      // The mirror can restart while an earlier check is still running.
      refreshAgain = true;
      return;
    }
    if (document.hidden) {
      refreshAt ||= Date.now();
      return;
    }
    if (refreshAt > Date.now()) {
      scheduleRefresh(refreshAt - Date.now());
      return;
    }
    refreshAt = 0;
    refreshing = true;
    try {
      if (source.mirror) await refreshMirror(source);
      else await refreshRound();
    } finally {
      refreshing = false;
    }
    if (refreshAgain) {
      refreshAgain = false;
      refresh();
    }
  }

  // Without the local engine, follow the championship's current round from Lichess directly.
  async function refreshMirror(current) {
    let delay = REFRESH;
    try {
      const { rounds, defaultRoundId } = await getTour(CHAMPIONSHIP);
      const round = rounds.find((entry) => entry.ongoing) ?? rounds.find((entry) => entry.id === defaultRoundId) ??
        rounds.findLast((entry) => entry.finished) ?? rounds[0];
      const next = rounds.find((entry) => !entry.finished && !entry.ongoing && entry !== round);
      if (!round || source !== current) return;
      if (round.ongoing || round.id !== current.round?.id || (round.finished && !current.final)) {
        const games = await getRoundGames(round.id, undefined, { urlIds: true });
        if (source !== current) return;
        current.round = round;
        current.final = round.finished && games.size > 0 && [...games.values()].every((game) => game.result !== "*");
        const shown = mirrorGames(games);
        if (shown) choose(shown, false, false, true);
      } else {
        const shown = selected();
        if (shown) choose(shown, false, false, true);
      }
      if (round.ongoing) {
        setStatus("connected", "Local engine offline. Following Lichess with remote analysis.");
      } else if (round.finished && !current.final) {
        setStatus("offline", "Local engine offline. Waiting for the final game update from Lichess.");
      } else if (next?.startsAt > Date.now()) {
        setStatus("upcoming", `Local engine offline. ${next.name} starts ${dateTime(next.startsAt)}.`);
        delay = next.startsAt - Date.now();
      } else {
        setStatus("offline", "Local engine offline. Showing the latest Lichess game.");
        delay = next ? REFRESH : 10 * 60_000;
      }
    } catch (error) {
      if (source !== current) return;
      if (error.retryAt) delay = Math.max(REFRESH, error.retryAt - Date.now());
      setStatus("reconnecting", error.retryAt ? `Lichess asked for a pause. ${waitText(error.retryAt)}` :
        "Local engine offline, and Lichess didn't respond. Checking again shortly.");
    }
    if (source === current) scheduleRefresh(delay);
  }

  function startMirror() {
    if (source?.mirror) return;
    source = { mirror: true, round: null };
    refreshAt = 0;
    refresh();
  }

  function stopMirror() {
    if (!source?.mirror) return;
    source = null;
    clearTimeout(refreshTimer);
    refreshAt = 0;
    selectedKey = null;
    clearAnalysis();
  }

  async function refreshRound() {
    try {
      const games = source.game ? await getPublicGame(source.game) : await getRoundGames(source.round.id);
      const shown = present(games, source.board);
      source.board = shown?.id;
      if (shown) choose(shown, false, false, true);
      const unfinished = !games.size || [...games.values()].some((game) => game.result === "*");
      source.finished ||= !unfinished;
      const beforeStart = !source.round?.ongoing && source.round?.startsAt > Date.now();
      if (source.finished) setStatus("offline", "Lichess game snapshot");
      else if (beforeStart) setStatus("upcoming", `Starts ${dateTime(source.round.startsAt)}`);
      else setStatus("connected", source.game ? "Lichess delays moves from ongoing games" : "Checking Lichess every 30 s");
      if (!source.finished) scheduleRefresh(beforeStart ? source.round.startsAt - Date.now() : REFRESH);
    } catch (error) {
      if (error.status === 404 || error.status === 403) {
        setStatus("unavailable", "Lichess has no public game or round with that ID.");
        setContext({ emptyTitle: "Game or round unavailable" });
      } else {
        const delay = error.retryAt ? Math.max(REFRESH, error.retryAt - Date.now()) : REFRESH;
        setStatus("reconnecting", error.retryAt ? `Lichess asked for a pause. ${waitText(error.retryAt)}` : "Lichess didn't respond. Checking again shortly.");
        scheduleRefresh(delay);
      }
    }
  }

  function updateAnalysis(game, result) {
    const current = selected();
    if (current && current.id === game.id && current.published_analysis === game.published_analysis &&
        analysisKey(current) === analysisKey(game)) setAnalysis(current, result);
  }

  function clearAnalysis() {
    clearTimeout(analysisTimer);
    analysis?.abort();
  }

  function queueAnalysis(game, { delay = 600, fallback = false } = {}) {
    clearAnalysis();
    if (document.hidden) return;
    const wait = Math.max(delay, analysisDelay());
    analysisTimer = setTimeout(async () => {
      if (document.hidden) return;
      const controller = new AbortController();
      analysis = controller;
      if (fallback) updateAnalysis(game, { state: "cloud_waiting", lines: [], provider: "Stockfish Online" });
      try {
        const result = await evaluate(game, controller.signal, {
          fallback, championship, disabled: disabledSources(),
          onExact(exact) {
            if (!game.exact_analysis && !controller.signal.aborted) updateAnalysis(game, exact);
          },
        });
        if (!controller.signal.aborted) updateAnalysis(game, result);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (game.published_analysis) {
          if (error.retryAt) queueAnalysis(game, { delay: error.retryAt - Date.now() });
          return;
        }
        const provider = fallback ? "Stockfish Online" : "Remote analysis";
        if (error.status === 429) {
          updateAnalysis(game, { state: "cloud_paused", lines: [], provider, message: `${provider} asked for a pause. ${waitText(error.retryAt)}` });
          queueAnalysis(game, { delay: error.retryAt - Date.now(), fallback });
        } else {
          updateAnalysis(game, { state: fallback ? "cloud_missing" : "cloud_retry", lines: [], message: `${provider} didn't respond.` });
        }
      }
    }, Math.min(wait, 2_147_483_647));
  }

  // `renew` checks the same position again once its cached remote analysis expires.
  function choose(game, fromClick = false, force = false, renew = false) {
    if (fromClick && !source.game) {
      source.board = game.id;
      const path = route({ tour: source.tour, round: source.round.id, board: publicId(game.id) });
      history.replaceState(null, "", path);
    }
    // A refresh must not replace the analysis of an earlier move the viewer is looking at.
    const viewed = selected();
    if (viewed?.id !== game.id || analysisKey(viewed) !== analysisKey(game)) return;
    game = viewed;
    const key = [game.id, analysisKey(game), game.published_analysis, game.public_game ? game.result : ""].join(" ");
    const disabled = disabledSources();
    const cached = cachedAnalysis(game, disabled);
    const repeat = key === selectedKey && !(renew && !cached);
    if (!force && repeat) return;
    selectedKey = key;
    clearAnalysis();
    if (game.published_analysis) {
      if (!disabled.includes("tablebase") && !game.terminal && mayHaveTablebase(game) && !game.exact_analysis) {
        if (cached) updateAnalysis(game, cached);
        else queueAnalysis(game);
      }
      return;
    }
    if (game.terminal || (game.public_game && game.result === "*")) {
      updateAnalysis(game, { state: "cloud_unavailable", lines: [], message: game.terminal ? "This game has no moves left to analyse." : "Cloud analysis opens when this game finishes." });
      return;
    }
    if (disabled.length === 4) {
      updateAnalysis(game, { state: "cloud_disabled", lines: [], message: "Remote analysis sources are off." });
      return;
    }
    if (cached) updateAnalysis(game, cached);
    else {
      // Lines already shown for this position stay until the new check returns.
      if (!game.lines?.length) updateAnalysis(game, { state: "cloud_waiting", lines: [] });
      queueAnalysis(game);
    }
  }

  $("cloud-action").addEventListener("click", () => {
    const game = selected();
    if (!game) return;
    const fallback = game.analysis_state === "cloud_missing";
    if (fallback && disabledSources().includes("online")) return;
    updateAnalysis(game, { state: "cloud_waiting", lines: [], provider: fallback ? "Stockfish Online" : undefined });
    queueAnalysis(game, { delay: 0, fallback });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(refreshTimer);
      clearAnalysis();
    } else {
      if (source && refreshAt) scheduleRefresh(Math.max(0, refreshAt - Date.now()));
      const game = selected();
      if (game?.published_analysis) choose(game, false, true);
      else if (game?.analysis_state === "cloud_waiting" || game?.analysis_state === "cloud_paused") {
        queueAnalysis(game, { fallback: game.provider === "Stockfish Online" });
      }
    }
  });

  async function openRoute() {
    const params = new URLSearchParams(location.search);
    try {
      if (params.has("game")) {
        const game = publicId(params.get("game"));
        if (!game) throw Object.assign(new Error(), { status: 404 });
        source = { game };
        setContext({ name: "Lichess game", emptyTitle: "Loading game" });
      } else {
        let tourId = publicId(params.get("broadcast"));
        const roundId = publicId(params.get("round"));
        if (!tourId && !roundId) throw Object.assign(new Error(), { status: 404 });
        if (!tourId) tourId = (await getRoundInfo(roundId)).tour.id;
        const { tour, rounds, defaultRoundId } = await getTour(tourId);
        const preferred = roundId ?? defaultRoundId;
        const round = rounds.find(({ id }) => id === preferred) ?? rounds.find((entry) => entry.ongoing) ??
          rounds.findLast((entry) => entry.finished) ?? rounds[0];
        const picker = $("round-select");
        picker.replaceChildren(...rounds.map((entry) => el("option", { value: entry.id, text: entry.name })));
        picker.hidden = !round;
        if (round) picker.value = round.id;
        picker.addEventListener("change", () => location.assign(route({ tour: tour.id, round: picker.value })));
        setContext({ name: tour.name, round: round?.name, emptyTitle: round ? "No games in this round yet" : "No rounds published yet" });
        if (!round) {
          setStatus("offline", "No rounds published yet");
          return;
        }
        source = { tour: tour.id, round, board: publicId(params.get("board")), finished: Boolean(round.finished) };
      }
      await refresh();
      if (selected()) announce(`Opened ${$("event-name").textContent}.`);
    } catch (error) {
      const missing = error.status === 404 || error.status === 403;
      const detail = missing ? "Lichess has no public event with that ID." : error.retryAt ?
        `Lichess asked for a pause. ${waitText(error.retryAt)}` : "Lichess didn't respond. Try opening this event again.";
      setContext({ emptyTitle: missing ? "Event unavailable" : "Could not open event" });
      setStatus("unavailable", detail);
    }
  }

  return {
    openDialog, openRoute, choose, startMirror, stopMirror, cancelAnalysis: clearAnalysis, replay: replayGame, phaseStarts,
  };
}
