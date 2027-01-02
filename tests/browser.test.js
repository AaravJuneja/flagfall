// Drives both pages in headless Chrome against the local viewer. Every other host is blocked.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(60_000);

const PGN = '[White "Ada"]\n[Black "Bo"]\n\n1. e4 e5 2. Nf3 Qg5 3. Nxg5 *';
const SERVER = `
import asyncio, sys
from chess_live import parse_games, snapshot
from viewer import Viewer, serve

async def main():
    viewer = Viewer()
    viewer.set_game(snapshot(*parse_games(sys.argv[1]))[1])
    async with serve(viewer, int(sys.argv[2])):
        await asyncio.Event().wait()

asyncio.run(main())
`;

const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const { port } = probe;
await probe.stop(true);
const root = `http://127.0.0.1:${port}`;
let server;

beforeAll(async () => {
  server = Bun.spawn(["uv", "run", "--locked", "python", "-c", SERVER, PGN, String(port)], { stdout: "ignore", stderr: "inherit" });
  while (!await fetch(root).then(({ ok }) => ok, () => false)) {
    if (server.exitCode !== null) throw new Error("The local viewer stopped");
    await Bun.sleep(100);
  }
});

afterAll(() => server?.kill());

async function open(path) {
  const view = new Bun.WebView({
    width: 1280, height: 900,
    backend: { type: "chrome", argv: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] },
  });
  const errors = [];
  await view.navigate("about:blank");
  view.addEventListener("Runtime.exceptionThrown", ({ data }) => {
    errors.push(data.exceptionDetails.exception?.description ?? data.exceptionDetails.text);
  });
  await view.cdp("Runtime.enable");
  await view.navigate(root + path);
  return {
    errors,
    text: (selector) => view.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? ""`),
    run: (script) => view.evaluate(script),
    async until(script, timeout = 30_000) {
      const deadline = Date.now() + timeout;
      while (!await view.evaluate(script)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${script}. Page errors: ${errors.join("\n") || "none"}`);
        await Bun.sleep(50);
      }
    },
    [Symbol.dispose]: () => view.close(),
  };
}

test("Watch shows a published game and replays it", async () => {
  using page = await open("/");
  await page.until(`document.title.includes("Ada v Bo")`);
  expect(await page.run(`document.querySelectorAll("#board .pc").length`)).toBe(31);
  await page.run(`document.getElementById("move-first").click()`);
  await page.until(`document.querySelectorAll("#board .pc").length === 32`);
  expect(page.errors).toEqual([]);
});

test("Analysis plays moves and runs Stockfish in the browser", async () => {
  using page = await open("/analysis/");
  await page.until(`!document.getElementById("browser-engine").disabled`);
  for (const move of ["e4", "e7e5"]) {
    await page.run(`(() => {
      document.getElementById("move-input").value = ${JSON.stringify(move)};
      document.getElementById("move-input-form").requestSubmit();
    })()`);
  }
  expect(await page.text("#ply-count")).toBe("2 of 2 plies");
  await page.run(`document.getElementById("browser-engine").click()`);
  await page.until(`document.querySelectorAll("#lines .line-move").length === 3`);
  expect(page.errors).toEqual([]);
});

test("Game Review finds a blunder in an imported game", async () => {
  using page = await open("/analysis/");
  await page.run(`(() => {
    document.getElementById("pgn-text").value = ${JSON.stringify(PGN)};
    document.getElementById("pgn-form").requestSubmit();
  })()`);
  await page.until(`!document.getElementById("pgn-selection").hidden`);
  await page.run(`document.getElementById("pgn-open").click()`);
  await page.until(`!document.getElementById("game-review-run").disabled`);
  await page.run(`(() => {
    document.getElementById("game-review-time").value = 0.1;
    document.getElementById("game-review-recheck-time").value = 0.2;
    document.getElementById("game-review-run").click();
  })()`);
  await page.until(`document.getElementById("game-review-status").textContent.startsWith("Reviewed 6 of 6")`);
  expect(await page.text("#game-review-moments")).toMatch(/2\.\.\.Qg5.*Blunder/);
  expect(page.errors).toEqual([]);
});
