#!/usr/bin/env node
/* global console, fetch, performance, process, setTimeout, WebSocket */
/**
 * Automated headless Chrome (CDP) UI smoothness benchmark for EKO.
 * Zero external dependencies — uses Node 22 built-in fetch + WebSocket + installed Chrome.
 *
 * Usage:
 *   node scripts/perf-bench.mjs [--out baseline.json] [--cpu 4] [--albums 2500] [--tracks 25000]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function parseArgs(argv) {
  const out = {
    cpu: 4,
    albums: 2500,
    tracks: 25000,
    outFile: null,
    skin: "porcelain",
    theme: "dark",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out.outFile = argv[++i];
    else if (a === "--cpu") out.cpu = Number(argv[++i]);
    else if (a === "--albums") out.albums = Number(argv[++i]);
    else if (a === "--tracks") out.tracks = Number(argv[++i]);
    else if (a === "--skin") out.skin = argv[++i];
    else if (a === "--theme") out.theme = argv[++i];
  }
  return out;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(e));
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "Runtime.evaluate failed",
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function startVite(port) {
  const proc = spawn("npx", ["vite", "--port", String(port), "--host", "127.0.0.1"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, FORCE_COLOR: "0" },
  });
  let logs = "";
  proc.stdout.on("data", (d) => (logs += String(d)));
  proc.stderr.on("data", (d) => (logs += String(d)));
  return { proc, getLogs: () => logs };
}

async function startChrome(debugPort, userDataDir) {
  const proc = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=1280,800",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`, 15000);
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const page = targets.find((t) => t.type === "page") ?? targets[0];
  if (!page?.webSocketDebuggerUrl) throw new Error("No Chrome page target found");
  return { proc, wsUrl: page.webSocketDebuggerUrl };
}

function round(n, digits = 1) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const vitePort = await getFreePort();
  const debugPort = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eko-bench-"));

  const vite = startVite(vitePort);
  let chrome = null;
  let cdp = null;

  try {
    const url = `http://127.0.0.1:${vitePort}/harness.html?bench=1&albums=${opts.albums}&tracks=${opts.tracks}&skin=${opts.skin}&theme=${opts.theme}`;
    await waitForHttp(`http://127.0.0.1:${vitePort}/harness.html`, 25000);

    chrome = await startChrome(debugPort, tmpDir);
    cdp = new CDPClient(chrome.wsUrl);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    if (opts.cpu > 1) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: opts.cpu });
    }

    // 1. Initial Mount
    const navStart = performance.now();
    await cdp.send("Page.navigate", { url });
    const mountStats = await cdp.eval(`
      new Promise((resolve) => {
        const start = performance.now();
        function check() {
          if (document.querySelector('.card')) {
            requestAnimationFrame(() => requestAnimationFrame(() => {
              resolve({
                domNodes: document.querySelectorAll('*').length,
                cardNodes: document.querySelectorAll('.card').length,
                imgNodes: document.querySelectorAll('.grid img').length,
                pageMountMs: performance.now() - start,
              });
            }));
          } else {
            setTimeout(check, 16);
          }
        }
        check();
      })
    `);
    const initialMountMs = round(performance.now() - navStart);

    // Install longtask observer + helper utilities in page
    await cdp.eval(`
      window.__benchLongTasks = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__benchLongTasks.push({ start: e.startTime, duration: e.duration });
        }
      }).observe({ type: 'longtask', buffered: false });

      window.__resetLongTasks = () => { window.__benchLongTasks = []; };
      window.__tbt = () => window.__benchLongTasks.reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0);

      window.__setReactInput = (el, value) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };

      window.__measureClick = async (findEl, waitCondition) => {
        const el = typeof findEl === 'function' ? findEl() : document.querySelector(findEl);
        if (!el) throw new Error('Element not found for click');
        const t0 = performance.now();
        el.click();
        const handlerMs = performance.now() - t0;
        if (waitCondition) {
          await new Promise((resolve) => {
            function poll() {
              if (waitCondition()) {
                requestAnimationFrame(() => resolve());
              } else {
                requestAnimationFrame(poll);
              }
            }
            requestAnimationFrame(poll);
          });
        } else {
          await new Promise((r) => requestAnimationFrame(() => r()));
        }
        const paintMs = performance.now() - t0;
        return { handlerMs, paintMs };
      };

      window.__measureScroll = async (selector, steps = 24, delta = 420) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error('Scroll container not found: ' + selector);
        el.scrollTop = 0;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const frames = [];
        let last = performance.now();
        let running = true;
        const loop = () => {
          const now = performance.now();
          frames.push(now - last);
          last = now;
          if (running) requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        for (let i = 0; i < steps; i++) {
          el.scrollTop += delta;
          await new Promise((r) => setTimeout(r, 45));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        running = false;
        const totalTime = frames.reduce((a, b) => a + b, 0);
        const fps = totalTime > 0 ? (frames.length / totalTime) * 1000 : 0;
        return {
          frames,
          fps,
          dropped: frames.filter((d) => d > 20).length,
          jank: frames.filter((d) => d > 50).length,
          maxFrameMs: Math.max(0, ...frames),
        };
      };
    `);

    // Let initial render settle
    await sleep(300);

    // 2. Search Typing (10 keystrokes + clear)
    const searchResult = await cdp.eval(`
      (async () => {
        window.__resetLongTasks();
        const input = document.querySelector('.search input');
        const chars = ['a','m','b','e','r',' ','h','o','r','i'];
        let cur = '';
        const latencies = [];
        for (const ch of chars) {
          cur += ch;
          const t0 = performance.now();
          window.__setReactInput(input, cur);
          await new Promise((r) => requestAnimationFrame(() => r()));
          latencies.push(performance.now() - t0);
          await new Promise((r) => setTimeout(r, 50));
        }
        // Clear search
        const tc = performance.now();
        window.__setReactInput(input, '');
        await new Promise((r) => requestAnimationFrame(() => r()));
        const clearMs = performance.now() - tc;
        await new Promise((r) => setTimeout(r, 250));
        return { latencies, clearMs, tbtMs: window.__tbt() };
      })()
    `);

    // 3. Albums Grid Rapid Scroll
    const albumsScroll = await cdp.eval(`window.__measureScroll('.grid', 24, 480)`);

    // 4. Click Responsiveness: Sort toggles
    const sortTitle = await cdp.eval(`
      window.__measureClick(() => [...document.querySelectorAll('.seg-btn')].find(b => b.textContent === 'Title'))
    `);
    const sortYear = await cdp.eval(`
      window.__measureClick(() => [...document.querySelectorAll('.seg-btn')].find(b => b.textContent === 'Year'))
    `);
    const sortArtist = await cdp.eval(`
      window.__measureClick(() => [...document.querySelectorAll('.seg-btn')].find(b => b.textContent === 'Artist'))
    `);

    // 5. Right-click Context Menu on Album Card
    const ctxMenu = await cdp.eval(`
      (async () => {
        const card = document.querySelector('.card');
        const rect = card.getBoundingClientRect();
        const t0 = performance.now();
        card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 20 }));
        const handlerMs = performance.now() - t0;
        await new Promise((r) => requestAnimationFrame(() => r()));
        const paintMs = performance.now() - t0;
        // close menu
        document.body.click();
        await new Promise((r) => requestAnimationFrame(() => r()));
        return { handlerMs, paintMs };
      })()
    `);

    // 6. Album Card Click -> Detail View Visible
    const albumClick = await cdp.eval(`
      window.__measureClick('.card', () => Boolean(document.querySelector('.view.detail')))
    `);
    // Wait for tracks to settle, then go back
    await sleep(250);
    const backClick = await cdp.eval(`
      window.__measureClick('.view.detail .back', () => Boolean(document.querySelector('.grid')))
    `);

    // 7. Sidebar Section Switches: Albums -> Artists -> Tracks (25k!) -> Scroll Tracks -> Click Track -> Albums
    const toArtists = await cdp.eval(`
      window.__measureClick(() => [...document.querySelectorAll('.side .nav-item, .side [role="button"], .side button, .side li, .side a, .side div')].find(el => el.textContent?.trim() === 'Artists' && el.children.length <= 2))
    `);
    await sleep(100);

    const toTracks = await cdp.eval(`
      window.__measureClick(() => [...document.querySelectorAll('.side .nav-item, .side [role="button"], .side button, .side li, .side a, .side div')].find(el => el.textContent?.trim() === 'Tracks' && el.children.length <= 2), () => Boolean(document.querySelector('.tracklist .trow')))
    `);
    const tracksDom = await cdp.eval(`({
      domNodes: document.querySelectorAll('*').length,
      rowNodes: document.querySelectorAll('.tracklist .trow').length,
    })`);

    const tracksScroll = await cdp.eval(`window.__measureScroll('.tracklist', 24, 600)`);

    const trackRowClick = await cdp.eval(`
      window.__measureClick('.tracklist .trow', () => Boolean(document.querySelector('.tracklist .trow.playing')))
    `);

    const toAlbums = await cdp.eval(`
      window.__measureClick(() => [...document.querySelectorAll('.side .nav-item, .side [role="button"], .side button, .side li, .side a, .side div')].find(el => el.textContent?.trim() === 'Albums' && el.children.length <= 2), () => Boolean(document.querySelector('.grid')))
    `);

    const report = {
      config: {
        cpuThrottle: opts.cpu,
        albums: opts.albums,
        tracks: opts.tracks,
        skin: opts.skin,
        theme: opts.theme,
      },
      initialMount: {
        ms: initialMountMs,
        domNodes: mountStats.domNodes,
        cardNodes: mountStats.cardNodes,
        imgNodes: mountStats.imgNodes,
      },
      search: {
        p50Ms: round(percentile(searchResult.latencies, 50)),
        p95Ms: round(percentile(searchResult.latencies, 95)),
        maxMs: round(Math.max(...searchResult.latencies)),
        clearMs: round(searchResult.clearMs),
        tbtMs: round(searchResult.tbtMs),
      },
      albumsScroll: {
        fps: round(albumsScroll.fps),
        p95FrameMs: round(percentile(albumsScroll.frames, 95)),
        maxFrameMs: round(albumsScroll.maxFrameMs),
        droppedFrames: albumsScroll.dropped,
        jankFrames: albumsScroll.jank,
      },
      tracksView: {
        switchToTracksMs: round(toTracks.paintMs),
        domNodes: tracksDom.domNodes,
        rowNodes: tracksDom.rowNodes,
        scrollFps: round(tracksScroll.fps),
        scrollP95FrameMs: round(percentile(tracksScroll.frames, 95)),
        scrollMaxFrameMs: round(tracksScroll.maxFrameMs),
        scrollJankFrames: tracksScroll.jank,
      },
      clicks: {
        sortTitleMs: round(sortTitle.paintMs),
        sortYearMs: round(sortYear.paintMs),
        sortArtistMs: round(sortArtist.paintMs),
        contextMenuMs: round(ctxMenu.paintMs),
        albumOpenMs: round(albumClick.paintMs),
        albumBackMs: round(backClick.paintMs),
        toArtistsMs: round(toArtists.paintMs),
        toTracksMs: round(toTracks.paintMs),
        trackPlayMs: round(trackRowClick.paintMs),
        toAlbumsMs: round(toAlbums.paintMs),
      },
    };

    if (opts.outFile) {
      fs.writeFileSync(opts.outFile, JSON.stringify(report, null, 2) + "\n");
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (cdp) cdp.close();
    if (chrome?.proc) chrome.proc.kill("SIGKILL");
    if (vite?.proc) vite.proc.kill("SIGKILL");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
