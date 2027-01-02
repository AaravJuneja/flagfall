import {
  acceptLiveSesse, analysisDelay, analysisKey, broadcastPlayers, cachedAnalysis, directory, evaluate, featuredEvent, followsSesse, getPublicGame,
  getRoundGames, getRoundInfo, getTour, liveSesse, mayHaveTablebase, parseSource, phaseStarts, publicId, replayGame, savedFeaturedEvent,
  streamRoundGames, tvChannels,
} from "./broadcast-data.js";
import { downloadCalendar } from "./study-transfer.js";

const REFRESH = 30_000;
const ROUND_REFRESH = 10_000;
const METADATA_REFRESH = 60_000;
const $ = (id) => document.getElementById(id);
const watchlistKey = "flagfall.watchlist";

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

export function setupBroadcasts({ el, present, mirrorGames, setHomeEvent, exploring, championship, disabledSources, selected, setAnalysis, setContext, setStatus, announce }) {
  let nextPage = 1;
  let loadingDirectory = false;
  const seen = new Set();
  const dialog = $("event-dialog");
  const groups = new Map();
  let source;
  let refreshTimer;
  let refreshAt = 0;
  let refreshing = false;
  let refreshAgain = false;
  let roundStream;
  let analysisTimer;
  let analysis;
  let sesseWatch;
  let selectedKey;
  let watchlist = [];
  try { watchlist = JSON.parse(localStorage.getItem(watchlistKey)) ?? []; } catch {}

  function listing() {
    return source?.game ? { href: route({ game: source.game }), name: `Game ${source.game}` } :
      source?.round ? { href: route({ tour: source.tour ?? source.event?.id, round: source.round.id, board: source.board }),
        name: [source.tourName, source.round.name].filter(Boolean).join(": ") } : null;
  }

  function renderWatchlist() {
    const entry = listing();
    $("watchlist-toggle").disabled = !entry;
    $("watchlist-toggle").textContent = watchlist.some(({ href }) => href === entry?.href) ? "Remove from watchlist" : "Save current game or round";
    const links = document.createDocumentFragment();
    for (const { href, name } of watchlist) {
      if (href?.startsWith("/?")) links.append(el("a", { class: "event-row", href }, el("span", { text: name })));
    }
    $("watchlist-results").replaceChildren(links);
  }

  $("watchlist-toggle").addEventListener("click", () => {
    const entry = listing();
    if (!entry) return;
    const saved = watchlist.some(({ href }) => href === entry.href);
    const next = saved ? watchlist.filter(({ href }) => href !== entry.href) : [...watchlist, entry];
    try {
      localStorage.setItem(watchlistKey, JSON.stringify(next));
      watchlist = next;
      renderWatchlist();
      $("watchlist-status").textContent = saved ? "Removed from this device's watchlist." : "Saved to this device's watchlist.";
    } catch {
      $("watchlist-status").textContent = "This browser couldn't save the watchlist.";
    }
  });

  let tvRequest;
  const tv = $("event-tv").closest("details");
  const standings = $("event-standings").closest("details");
  tv.addEventListener("toggle", async () => {
    tvRequest?.abort();
    if (!tv.open) return;
    tvRequest = new AbortController();
    const { signal } = tvRequest;
    $("tv-results").textContent = "Loading games from Lichess TV…";
    try {
      const channels = await tvChannels(signal);
      if (!dialog.open || signal.aborted) return;
      const rows = Object.entries(channels).flatMap(([channel, game]) => !publicId(game.gameId) ? [] :
        [el("a", { class: "event-row", href: route({ game: game.gameId }) }, el("span", { text: game.user?.name ?? channel }),
          el("span", { text: channel.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase()) }))]);
      $("tv-results").replaceChildren(...rows);
      if (!rows.length) $("tv-results").textContent = "No TV games are available right now.";
    } catch {
      if (!signal.aborted) $("tv-results").textContent = "Couldn't load Lichess TV. Try again later.";
    }
  });

  standings.addEventListener("toggle", async () => {
    const results = $("standings-results");
    if (!standings.open || results.getAttribute("aria-busy") === "true") return;
    const id = source?.tour ?? source?.event?.id;
    if (!publicId(id)) return;
    results.setAttribute("aria-busy", "true");
    results.textContent = "Loading broadcast standings…";
    try {
      const players = await broadcastPlayers(id);
      const fragment = document.createDocumentFragment();
      for (const player of players) {
        const name = [player.rank && `${player.rank}.`, player.title, player.name].filter(Boolean).join(" ");
        const result = Number.isFinite(player.score) ? `${player.score}${Number.isFinite(player.played) ? ` / ${player.played}` : ""}` : player.team ?? "";
        fragment.append(el("p", { class: "event-row" }, el("span", { text: name }), el("span", { text: result })));
      }
      results.replaceChildren(fragment);
      if (!players.length) results.textContent = "No standings or player list were published for this broadcast.";
    } catch {
      results.textContent = "Couldn't load the published standings.";
    } finally {
      results.removeAttribute("aria-busy");
    }
  });

  dialog.addEventListener("close", () => {
    tv.open = standings.open = false;
    tvRequest?.abort();
    $("tv-results").replaceChildren();
  });

  function showSourceLink(href) {
    const link = $("broadcast-source");
    link.hidden = !href;
    if (href) link.href = href;
  }

  function lichessRoundLink(round) {
    return `https://lichess.org/broadcast/-/-/${round.id}`;
  }

  $("round-calendar").addEventListener("click", () => {
    const round = source?.round;
    if (!round || !Number.isFinite(round.startsAt)) return;
    downloadCalendar({ id: round.id, startsAt: round.startsAt, title: `${source.tourName ?? "Lichess broadcast"}: ${round.name}`,
      url: lichessRoundLink(round) });
  });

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
      const current = tour.id === (source?.tour ?? source?.event?.id);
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
    dialog.scrollTop = 0;
    renderWatchlist();
    standings.hidden = !source?.tour && !source?.mirror;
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
      input.focus();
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
    delay = Math.max(0, delay);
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
      else await refreshRound(source);
    } finally {
      refreshing = false;
    }
    if (refreshAgain) {
      refreshAgain = false;
      refresh();
    }
  }

  function stopRoundStream() {
    const stream = roundStream;
    roundStream = null;
    stream?.controller.abort();
  }

  function showRoundGames(current, games, { seen, final = false } = {}) {
    const merged = new Map(current.games);
    let changed = false;
    for (const [id, game] of games) {
      const previous = merged.get(id);
      const sameHistory = previous?.starting_fen === game.starting_fen && previous &&
        game.moves.every((san, ply) => san === previous.moves[ply]);
      if (sameHistory && (!seen?.has(id) || previous.result !== "*") && !final &&
          (game.moves.length < previous.moves.length || (previous.result !== "*" && game.result === "*"))) continue;
      seen?.add(id);
      if (previous && JSON.stringify({ ...previous, received_at: null }) === JSON.stringify({ ...game, received_at: null })) continue;
      merged.set(id, game);
      changed = true;
    }
    if (!changed) return;
    current.games = merged;
    const display = new Map([...merged].map(([id, game]) => [id, { ...game }]));
    const shown = current.mirror ? mirrorGames(display, current.round?.name) : present(display, merged.has(current.board) ? current.board : undefined);
    if (shown) {
      if (!current.mirror) current.board ??= shown.id;
      choose(shown);
    }
  }

  async function followRound(current, round) {
    if (document.hidden) return ROUND_REFRESH;
    if (current.round?.id !== round.id) {
      stopRoundStream();
      current.games = new Map();
      current.streamRetryAt = 0;
      current.streamDenied = false;
      current.final = false;
    }
    current.round = round;
    showSourceLink(lichessRoundLink(round));
    $("round-calendar").hidden = !Number.isFinite(round.startsAt);
    if (round.finished) stopRoundStream();
    if (!round.finished && (!round.startsAt || round.startsAt <= Date.now() || round.ongoing)) {
      if (roundStream) return METADATA_REFRESH;
      if (!(current.streamRetryAt > Date.now())) {
        const controller = new AbortController();
        const stream = { controller };
        roundStream = stream;
        const seen = new Set();
        setStatus(current.games?.size ? "reconnecting" : "connecting", "Opening the Lichess broadcast stream.");
        (async () => {
          let error;
          try {
            for await (const games of streamRoundGames(round.id, controller, { urlIds: current.mirror })) {
              if (roundStream !== stream || source !== current) return;
              current.streamDenied = false;
              setStatus("connected", "Following the live Lichess stream.");
              showRoundGames(current, games, { seen });
            }
          } catch (cause) {
            error = cause;
          }
          if (roundStream !== stream || source !== current) return;
          stopRoundStream();
          const denied = error?.status === 401 || error?.status === 403;
          const deniedAgain = denied && current.streamDenied;
          current.streamDenied = denied;
          current.streamRetryAt = Math.max(Date.now() + (deniedAgain ? 5 * METADATA_REFRESH : METADATA_REFRESH), error?.retryAt ?? 0);
          current.streamMessage = error?.retryAt ? `Lichess asked for a pause. ${waitText(error.retryAt)}` : deniedAgain ?
            "Lichess is still refusing the stream. Open the official broadcast for live moves." : current.games?.size ?
              "The stream stopped. Keeping the last position while reconnecting." : "Could not open the stream. Retrying shortly.";
          setStatus("reconnecting", current.streamMessage);
          scheduleRefresh(Math.max(METADATA_REFRESH, (error?.retryAt ?? 0) - Date.now()));
        })();
        return METADATA_REFRESH;
      }
    }
    // Round exports are for completed rounds. Reconnect the stream for live moves.
    if (round.finished && !current.final) {
      const games = await getRoundGames(round.id, undefined, { urlIds: current.mirror });
      if (source !== current || document.hidden) return ROUND_REFRESH;
      showRoundGames(current, games, { final: round.finished });
      current.final = round.finished && games.size > 0 && [...games.values()].every((game) => game.result !== "*");
    }
    return round.finished ? ROUND_REFRESH : METADATA_REFRESH;
  }

  async function chooseHomeEvent(current) {
    // Never swap the event under a live round or someone looking through a game.
    if (current.event && (current.round?.ongoing || exploring())) return;
    const event = await featuredEvent();
    if (source !== current || event.id === current.event?.id || (current.event && exploring())) return;
    stopRoundStream();
    current.event = event;
    current.round = null;
    showSourceLink(`https://lichess.org/broadcast/-/${event.id}`);
    setHomeEvent(event);
  }

  // Follow the home event's current round without polling its PGN while the stream is healthy.
  async function refreshMirror(current) {
    let delay = current.round?.ongoing ? ROUND_REFRESH : REFRESH;
    try {
      await chooseHomeEvent(current);
      if (source !== current) return;
      const { tour, rounds, defaultRoundId } = await getTour(current.event.id);
      current.tourName = tour?.name;
      // Lichess points a finished event's default back to its first round.
      const round = rounds.find((entry) => entry.ongoing) ??
        (rounds.every((entry) => entry.finished) ? rounds.at(-1) : rounds.find((entry) => entry.id === defaultRoundId)) ??
        rounds.findLast((entry) => entry.finished) ?? rounds[0];
      const next = rounds.find((entry) => !entry.finished && !entry.ongoing && entry !== round);
      if (!round || source !== current) return;
      delay = await followRound(current, round);
      if (source !== current) return;
      if (round.ongoing) {
        if (!roundStream) setStatus("reconnecting", current.streamMessage ?? "Waiting for the Lichess stream.");
      } else if (round.finished && !current.final) {
        delay = ROUND_REFRESH;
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
      if (roundStream) {
        scheduleRefresh(Math.max(METADATA_REFRESH, (error.retryAt ?? 0) - Date.now()));
        return;
      }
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
    showSourceLink(null);
    $("round-calendar").hidden = true;
    stopRoundStream();
    clearTimeout(refreshTimer);
    refreshAt = 0;
    selectedKey = null;
    clearAnalysis();
  }

  async function refreshRound(current) {
    const interval = current.game ? REFRESH : METADATA_REFRESH;
    try {
      if (current.game) {
        const games = await getPublicGame(current.game);
        showRoundGames(current, games);
        const finished = games.size > 0 && [...games.values()].every((game) => game.result !== "*");
        setStatus(finished ? "offline" : "connected", finished ? "Lichess game snapshot" : "Lichess delays moves from ongoing games");
        if (!finished) scheduleRefresh(interval);
        return;
      }
      current.tour ??= (await getRoundInfo(current.requestedRound)).tour.id;
      const { tour, rounds, defaultRoundId } = await getTour(current.tour);
      if (source !== current) return;
      current.metadataDenied = false;
      const round = current.round ? rounds.find(({ id }) => id === current.round.id) ?? current.round :
        setupRoundPicker(current, tour, rounds, defaultRoundId);
      if (!round) {
        setStatus("offline", "No rounds published yet");
        return;
      }
      const delay = await followRound(current, round);
      const beforeStart = !round.ongoing && round.startsAt > Date.now();
      if (current.final) setStatus("offline", "Lichess game snapshot");
      else if (beforeStart) setStatus("upcoming", `Starts ${dateTime(round.startsAt)}`);
      else if (!roundStream) setStatus("reconnecting", current.streamMessage ?? "Waiting for the Lichess stream.");
      if (!current.final) scheduleRefresh(beforeStart ? round.startsAt - Date.now() : delay);
    } catch (error) {
      if (source !== current) return;
      if (roundStream) {
        scheduleRefresh(Math.max(METADATA_REFRESH, (error.retryAt ?? 0) - Date.now()));
        return;
      }
      if (error.status === 404 || (current.game && error.status === 403)) {
        setStatus("unavailable", "Lichess has no public game or round with that ID.");
        setContext({ emptyTitle: "Game or round unavailable" });
      } else {
        const denied = error.status === 401 || error.status === 403;
        const deniedAgain = denied && current.metadataDenied;
        current.metadataDenied = denied;
        const delay = Math.max(deniedAgain ? 5 * interval : interval, (error.retryAt ?? 0) - Date.now());
        const message = error.retryAt ? `Lichess asked for a pause. ${waitText(error.retryAt)}` : deniedAgain ?
          "Lichess is still refusing access. Try opening the official page." : "Lichess didn't respond. Checking again shortly.";
        setStatus("reconnecting", message);
        scheduleRefresh(delay);
      }
    }
  }

  function updateAnalysis(game, result) {
    const current = selected();
    if (current && current.id === game.id && current.result === game.result && current.published_analysis === game.published_analysis &&
        analysisKey(current) === analysisKey(game)) setAnalysis(current, result);
  }

  function cancelEvaluation() {
    clearTimeout(analysisTimer);
    analysis?.abort();
  }

  function clearAnalysis() {
    cancelEvaluation();
    stopSesse();
  }

  function stopSesse() {
    sesseWatch?.controller.abort();
    sesseWatch = null;
  }

  function showSesse(game, disabled, report) {
    const result = acceptLiveSesse(game, disabled, report);
    if (result) updateAnalysis(game, result);
  }

  function followSesse(game, disabled) {
    if (document.hidden || !followsSesse(game, disabled)) {
      stopSesse();
      return;
    }
    if (sesseWatch?.gameId === game.id) {
      if (sesseWatch.report) showSesse(game, disabled, sesseWatch.report);
      return;
    }
    stopSesse();
    const controller = new AbortController();
    const watch = { controller, gameId: game.id, report: null };
    sesseWatch = watch;
    (async () => {
      for await (const report of liveSesse(game, controller.signal)) {
        if (sesseWatch !== watch) return;
        watch.report = report;
        const current = selected();
        const preferences = disabledSources();
        if (current?.id === game.id && followsSesse(current, preferences)) showSesse(current, preferences, report);
      }
    })().catch(() => {});
  }

  function queueAnalysis(game, { delay = 600, fallback = false } = {}) {
    cancelEvaluation();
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
        } else if (!selected()?.lines?.length || fallback) {
          updateAnalysis(game, { state: fallback ? "cloud_missing" : "cloud_retry", lines: [], message: `${provider} didn't respond.` });
        }
      }
    }, Math.min(wait, 2_147_483_647));
  }

  function choose(game, fromClick = false, force = false) {
    if (fromClick && source?.round) {
      source.board = game.id;
      const path = route({ tour: source.tour, round: source.round.id, board: publicId(game.id) });
      history.replaceState(null, "", path);
    }
    // A refresh must not replace the analysis of an earlier move the viewer is looking at.
    const viewed = selected();
    if (viewed?.id !== game.id || analysisKey(viewed) !== analysisKey(game)) return;
    game = viewed;
    const key = [game.id, analysisKey(game), game.published_analysis, game.result].join(" ");
    const disabled = disabledSources();
    const cached = cachedAnalysis(game, disabled);
    if (!force && key === selectedKey) return;
    selectedKey = key;
    cancelEvaluation();
    if (!followsSesse(game, disabled)) stopSesse();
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
    followSesse(game, disabled);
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
      if (roundStream) {
        stopRoundStream();
        refreshAt = Date.now();
      }
      clearAnalysis();
    } else {
      if (source && refreshAt) scheduleRefresh(Math.max(0, refreshAt - Date.now()));
      const game = selected();
      if (game?.published_analysis) choose(game, false, true);
      else if (game?.provider === "Stockfish Online" && ["cloud_waiting", "cloud_paused"].includes(game.analysis_state)) {
        queueAnalysis(game, { fallback: game.provider === "Stockfish Online" });
      } else if (game) choose(game, false, true);
    }
  });

  function setupRoundPicker(current, tour, rounds, defaultRoundId) {
    current.tourName = tour.name;
    const preferred = current.requestedRound ?? defaultRoundId;
    const round = rounds.find(({ id }) => id === preferred) ?? rounds.find((entry) => entry.ongoing) ??
      rounds.findLast((entry) => entry.finished) ?? rounds[0];
    const picker = $("round-select");
    picker.replaceChildren(...rounds.map((entry) => el("option", { value: entry.id, text: entry.name })));
    picker.hidden = !round;
    if (round) picker.value = round.id;
    picker.addEventListener("change", () => location.assign(route({ tour: tour.id, round: picker.value })));
    setContext({ name: tour.name, round: round?.name, emptyTitle: round ? "No games in this round yet" : "No rounds published yet" });
    return round;
  }

  async function openRoute() {
    const params = new URLSearchParams(location.search);
    try {
      if (params.has("game")) {
        const game = publicId(params.get("game"));
        if (!game) throw Object.assign(new Error(), { status: 404 });
        source = { game };
        showSourceLink(`https://lichess.org/${game}`);
        setContext({ name: "Lichess game", emptyTitle: "Loading game" });
      } else {
        const tourId = publicId(params.get("broadcast"));
        const roundId = publicId(params.get("round"));
        if (!tourId && !roundId) throw Object.assign(new Error(), { status: 404 });
        showSourceLink(roundId ? lichessRoundLink({ id: roundId }) : `https://lichess.org/broadcast/-/${tourId}`);
        source = { tour: tourId, requestedRound: roundId, board: publicId(params.get("board")) };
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
    openDialog, openRoute, choose, startMirror, stopMirror, savedFeaturedEvent, cancelAnalysis: clearAnalysis, replay: replayGame, phaseStarts,
  };
}
