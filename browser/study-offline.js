const cacheName = "flagfall-analysis-offline-v1";
const engine = "/assets/stockfish/19.0.2/stockfish-19-lite-single";
const files = [
  "/analysis/", "/assets/analysis.js", "/assets/analysis.css", "/assets/style.css", "/assets/board.js",
  "/assets/relay.js", "/assets/study-transfer.js", "/assets/game-accuracy.js", "/assets/favicon.svg", "/assets/opening-index-48a8c0e.json",
  "/assets/fonts/instrument-sans-latin.woff2", "/assets/fonts/instrument-sans-extended.woff2", "/assets/boards/wood4-v1.webp",
  "/assets/fonts/literata-latin-600-normal.woff2", "/assets/fonts/literata-latin-ext-600-normal.woff2",
  ...["b", "w"].flatMap((color) => [..."KQRBNP"].map((piece) => `/assets/pieces/maestro/${color}${piece}.svg`)),
];

export function setupOfflineAnalysis() {
  const button = document.getElementById("offline-download");
  const remove = document.getElementById("offline-remove");
  const engineCheckbox = document.getElementById("offline-include-engine");
  const status = document.getElementById("offline-status");

  if (!("serviceWorker" in navigator) || !("caches" in window)) {
    button.disabled = true;
    engineCheckbox.disabled = true;
    status.textContent = "Offline downloads are unavailable in this browser.";
    return;
  }

  button.addEventListener("click", async () => {
    button.disabled = remove.disabled = true;
    status.textContent = "Downloading Analysis for offline use…";
    try {
      const include = engineCheckbox.checked;
      const cache = await caches.open(cacheName);
      const engineFiles = [`${engine}.js`, `${engine}.wasm`];
      await cache.addAll([...files, ...(include ? engineFiles : [])].map((url) => new Request(url, { cache: "reload" })));
      if (!include) await Promise.all(engineFiles.map((url) => cache.delete(url)));
      await navigator.serviceWorker.register("/offline-analysis.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      status.textContent = include ? "Analysis and Stockfish are available offline on this device." : "Analysis is available offline on this device.";
      remove.hidden = false;
    } catch {
      status.textContent = "Couldn't complete the offline download. Try again while connected.";
    } finally {
      button.disabled = remove.disabled = false;
    }
  });
  remove.addEventListener("click", async () => {
    button.disabled = remove.disabled = true;
    try {
      await caches.delete(cacheName);
      const registration = await navigator.serviceWorker.getRegistration("/");
      if (registration?.active?.scriptURL === new URL("/offline-analysis.js", location.origin).href) await registration.unregister();
      status.textContent = "Offline downloads removed. Your saved games are still in the library.";
      remove.hidden = true;
    } catch {
      status.textContent = "Couldn't remove the offline download.";
    } finally {
      button.disabled = remove.disabled = false;
    }
  });
  caches.match("/analysis/", { cacheName }).then((response) => { remove.hidden = !response; }).catch(() => {});
}
