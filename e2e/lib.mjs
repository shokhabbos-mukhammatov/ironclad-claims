// Shared helpers for the recorded e2e runs against the REAL system (demo.mjs, scenarios.mjs):
// HTTP + polling, worker restart, Diagrid history, the backend lease, and a captioned browser stage.
import { chromium } from "playwright";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

export const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, ...v] = a.replace(/^--/, "").split("=");
  return [k, v.length ? v.join("=") : "true"];
}));
export const UI = args.ui ?? "http://localhost:3000";
export const GRAPH = "http://127.0.0.1:7400", ORCH = "http://127.0.0.1:8002";
export const HERE = import.meta.dirname, ROOT = path.resolve(HERE, "..");
export const OUT = path.join(HERE, "output");
fs.mkdirSync(OUT, { recursive: true });
export const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

export const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const execFileP = promisify(execFile);

export async function api(method, url, body, timeoutMs = 15000) {
  const r = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${method} ${url} -> ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

export async function until(what, fn, timeoutMs, everyMs = 1000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch { /* backend may be down mid-crash: keep polling */ }
    await sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for: ${what}`);
}

export const timeline = (wf) => api("GET", `${GRAPH}/runs/${encodeURIComponent(wf)}/timeline`);
export const attempts = async (wf) => (await timeline(wf)).attempts ?? [];
export const workerStatus = () => api("GET", `${GRAPH}/worker/status`);
export const runStatus = (wf) => api("GET", `${ORCH}/runs/${encodeURIComponent(wf)}`, undefined, 5000);
export const nasiko = (wf) => api("GET", `${GRAPH}/runs/${encodeURIComponent(wf)}/nasiko`, undefined, 30000);

/** Start the orchestrator the only way that survives on Windows: a detached Start-Process (a child of node dies silently). `yaml` = a dev run file, default dev.yaml. */
export function startWorker(tag = stamp, yaml) {
  const q = (p) => `'${p.replace(/'/g, "''")}'`;
  const argList = ["'-NoProfile'", "'-ExecutionPolicy'", "'Bypass'", "'-File'", q(path.join(ROOT, "orchestrator", "run.ps1")),
    ...(yaml ? ["'-File'", q(yaml)] : [])].join(",");
  const ps = `Start-Process powershell.exe -WindowStyle Hidden -ArgumentList ${argList} `
    + `-RedirectStandardOutput ${q(path.join(OUT, `orchestrator-${tag}.log`))} -RedirectStandardError ${q(path.join(OUT, `orchestrator-${tag}.err.log`))}`;
  spawn("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "inherit" });
  log(`starting worker via Start-Process${yaml ? ` (${path.basename(yaml)})` : ""}`);
}
export const restartWorker = () => startWorker(stamp);

export const waitWorkerDown = () => until("worker down", async () => !(await workerStatus()).alive, 180000, 500);
export async function waitWorkerUp(notPid) {
  const w = await until("worker alive", async () => { const s = await workerStatus(); return s.alive && s.pid !== notPid ? s : null; }, 180000, 500);
  await until("orchestrator http up", () => api("GET", `${ORCH}/health`, undefined, 3000), 60000);
  return w;
}
/** Command lines of the orchestrator's `diagrid dev run` sessions (dev.yaml or e2e/dev-timeout.yaml). */
export async function devRunSessions() {
  const { stdout } = await execFileP("powershell.exe", ["-NoProfile", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name='diagrid.exe'\" | ForEach-Object { $_.CommandLine }"]);
  return stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => /dev run -f \S*\bdev(-timeout)?\.yaml/.test(s));
}
/** The dev session exits with its app; wait for that before starting a new one on the same app id. */
export const waitDevSessionGone = () => until("old dev session gone", async () => (await devRunSessions()).length === 0, 45000)
  .catch(() => log("an old dev session is still listed; starting anyway"));

/** Kill the worker right now (a maintenance restart, not a demo crash) and wait until its dev session is gone. */
export async function killWorkerNow(wf = "e2e-maintenance-restart") {
  const before = await workerStatus();
  await api("POST", `${ORCH}/chaos/kill`, { wf }).catch(() => {});
  await waitWorkerDown();
  await waitDevSessionGone();
  return before.pid;
}

/** Diagrid's own record of a run (history from Diagrid Cloud via the CLI): per-activity scheduled/completed/failed counts. */
export async function diagridRun(wf) {
  const exe = path.join(process.env.APPDATA, "npm", "node_modules", "@diagrid", "cli", "node_modules", "@diagrid", "cli-win32-x64", "bin", "diagrid.exe");
  const { stdout } = await execFileP(exe, ["workflow", "get", wf, "--id", "ironclad-orchestrator", "-p", "default", "-o", "json"],
    { env: { ...process.env, HOME: process.env.USERPROFILE }, maxBuffer: 64 << 20 });
  const j = JSON.parse(stdout);
  const steps = {}, events = {};
  for (const e of j.history ?? []) {
    events[e.eventType] = (events[e.eventType] ?? 0) + 1;
    const k = { TaskScheduled: "scheduled", TaskCompleted: "completed", TaskFailed: "failed" }[e.eventType];
    if (k && e.metadata?.name) (steps[e.metadata.name] ??= { scheduled: 0, completed: 0, failed: 0 })[k]++;
  }
  let output = null;
  try { output = JSON.parse(j.execution?.output ?? "null"); } catch { /* withheld or not JSON */ }
  // durable timers (retry backoff, approval timeout): fire_at looks like "2026-12-11 19:55:07.397148 +0000 UTC"
  const timers = (j.history ?? []).filter((e) => e.eventType === "TimerCreated" && e.metadata?.fire_at).map((e) => {
    const fireAt = e.metadata.fire_at.replace(" +0000 UTC", "Z").replace(" ", "T");
    return { createdAt: e.date, fireAt, seconds: Math.round((Date.parse(fireAt) - Date.parse(e.date)) / 1000) };
  });
  return { status: j.execution?.status, waitingExternalEvent: j.execution?.conditions?.waitingExternalEvent, output, steps, events, timers,
    consoleUrl: `https://catalyst.diagrid.io/workflows/ironclad-orchestrator/${wf}?project=default` };
}

// ---------------------------------------------------------------- backend lease: one actor changes live state at a time
const LEASE = path.join(ROOT, "..", "ironclad-data", "backend.lease");
export async function acquireLease(owner, purpose) {
  for (;;) {
    try {
      fs.writeFileSync(LEASE, `${owner} | ${purpose} | ${new Date().toISOString()}\n`, { flag: "wx" });
      log("lease acquired:", purpose);
      return;
    } catch (e) { if (e.code !== "EEXIST") throw e; }
    let held = "";
    try { held = fs.readFileSync(LEASE, "utf8").trim(); } catch { continue; } // released meanwhile: retry now
    const started = Date.parse(held.split("|").pop());
    if (Date.now() - started > 20 * 60000) throw new Error(`stale lease (${held}): delete the lease file by hand if its owner is gone`);
    log(`lease held (${held}); waiting 30 s`);
    await sleep(30000);
  }
}
export function releaseLease(owner) {
  try { if (fs.readFileSync(LEASE, "utf8").startsWith(owner)) { fs.unlinkSync(LEASE); log("lease released"); } } catch { /* not ours / gone */ }
}

// ---------------------------------------------------------------- captioned, recorded browser stage
// A visible mouse for recordings: headless video has no pointer, so draw one that follows real mouse events
// and ripples on every press. Its position survives navigation via sessionStorage.
const CURSOR_JS = `(() => {
  const KEY = "__cursor_xy";
  let el, x = 0, y = 0;
  const ensure = () => {
    if (el || !document.body) return el;
    el = document.createElement("div");
    el.id = "__cursor";
    el.innerHTML = '<svg width="34" height="34" viewBox="0 0 24 24"><path d="M4 2 L4 19 L8.6 14.9 L11.6 21.4 L14.6 20 L11.7 13.7 L18 13.4 Z" fill="#ffffff" stroke="#0b0d12" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    Object.assign(el.style, { position: "fixed", left: "0", top: "0", zIndex: "100000", pointerEvents: "none",
      filter: "drop-shadow(0 2px 4px rgba(0,0,0,.6))", transition: "transform 40ms linear", willChange: "transform" });
    document.body.appendChild(el);
    try { const v = JSON.parse(sessionStorage.getItem(KEY) || "null"); if (v) { x = v[0]; y = v[1]; } } catch {}
    place();
    return el;
  };
  const place = () => { if (el) el.style.transform = "translate(" + (x - 4) + "px," + (y - 2) + "px)"; };
  addEventListener("mousemove", (e) => { x = e.clientX; y = e.clientY; ensure(); place();
    try { sessionStorage.setItem(KEY, JSON.stringify([x, y])); } catch {} }, true);
  addEventListener("mousedown", (e) => {
    ensure();
    const r = document.createElement("div");
    Object.assign(r.style, { position: "fixed", left: (e.clientX - 22) + "px", top: (e.clientY - 22) + "px", width: "44px", height: "44px",
      borderRadius: "50%", border: "3px solid #e78728", background: "rgba(231,135,40,.28)", zIndex: "99999", pointerEvents: "none",
      transform: "scale(.4)", opacity: "1", transition: "transform 480ms ease-out, opacity 480ms ease-out" });
    document.body.appendChild(r);
    requestAnimationFrame(() => { r.style.transform = "scale(1.6)"; r.style.opacity = "0"; });
    setTimeout(() => r.remove(), 600);
  }, true);
  addEventListener("DOMContentLoaded", ensure);
})();`;

export async function openStage({ prefix = stamp, W = 1920, H = 1080, headed = false, video = true } = {}) {
  const browser = await chromium.launch({ channel: "msedge", headless: !headed });
  const context = await browser.newContext({
    viewport: { width: W, height: H },
    recordVideo: video ? { dir: OUT, size: { width: W, height: H } } : undefined,
  });
  await context.addInitScript(CURSOR_JS);
  const page = await context.newPage();
  await page.mouse.move(W / 2, H / 2);
  let current = "";
  /** Click like a presenter: wait until enabled, glide the visible cursor to the target, pause, then click. */
  async function glide(locator, { pause = 450 } = {}) {
    await locator.waitFor({ state: "visible", timeout: 60000 });
    const until = Date.now() + 60000;
    while (!(await locator.isEnabled().catch(() => false))) {
      if (Date.now() > until) throw new Error("glide: target never became enabled");
      await sleep(250);
    }
    await locator.scrollIntoViewIfNeeded().catch(() => {});
    const box = await locator.boundingBox();
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 28 });
    await sleep(pause);
    await locator.click();
    await sleep(250);
  }
  async function caption(text, holdMs = 0) {
    current = text;
    log("CAPTION:", text);
    await page.evaluate((t) => {
      let el = document.getElementById("__cap");
      if (!el) {
        el = document.createElement("div");
        el.id = "__cap";
        Object.assign(el.style, {
          position: "fixed", left: "50%", bottom: "26px", transform: "translateX(-50%)", zIndex: "99999",
          background: "rgba(8,10,14,.94)", color: "#fff", font: "500 24px/1.4 system-ui, 'Segoe UI', sans-serif",
          padding: "14px 28px", borderRadius: "14px", border: "1px solid rgba(255,255,255,.22)",
          maxWidth: "78vw", textAlign: "center", pointerEvents: "none",
        });
        document.body.appendChild(el);
      }
      el.textContent = t;
    }, text).catch(() => {}); // a navigation mid-caption is fine: the load handler re-applies it
    if (holdMs) await sleep(holdMs);
  }
  page.on("load", () => { if (current) caption(current).catch(() => {}); });
  const shots = [];
  async function shot(name) {
    const file = `${prefix}-${name}.png`;
    await page.screenshot({ path: path.join(OUT, file) });
    shots.push(file);
  }
  async function showSection(text) {
    // The run page keeps its reference panels behind tabs: open the matching tab first.
    const tab = page.getByRole("tab", { name: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") });
    if (await tab.count().catch(() => 0)) await glide(tab.first()).catch(() => {});
    await page.getByText(text, { exact: false }).first().scrollIntoViewIfNeeded().catch(() => {});
    await sleep(400);
  }
  async function scrollTop() { await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })).catch(() => {}); }
  /** Start an investigation from the claim queue like a presenter; returns the workflow instance id. */
  async function startRun(claim, mode = "durable") {
    if (page.url().replace(/\/$/, "") !== UI.replace(/\/$/, "")) await page.goto(UI, { waitUntil: "networkidle" });
    if (mode === "naive") {
      // Naive mode lives in the row's "..." menu on the desk.
      await glide(page.getByRole("button", { name: `More actions for claim ${claim}` }));
      await glide(page.getByRole("menuitem", { name: `Investigate claim ${claim} in naive mode` }));
    } else {
      await glide(page.getByRole("button", { name: `Investigate claim ${claim} with the durable workflow` }));
    }
    await page.waitForURL(/\/runs\/claim-/, { timeout: 30000 });
    if (page.url().includes("mock=1")) throw new Error("UI fell back to mock mode: backends not reachable from the browser");
    const wf = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
    log("run", wf);
    return wf;
  }
  /** Approve or deny in the adjuster card (enabled only while the gate is open and the worker is alive). */
  async function decide(approve) {
    const btn = page.getByRole("button", { name: approve ? "Approve payout" : "Deny payout" });
    await btn.waitFor({ state: "visible", timeout: 120000 });
    await until("decision button enabled", async () => btn.isEnabled(), 120000, 500);
    await btn.scrollIntoViewIfNeeded();
    await glide(btn);
  }
  /** Close the browser; the video is renamed to `<name>.webm`. Returns the file name or null. */
  async function close(name) {
    const v = page.video();
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    if (!v || !name) return null;
    const file = `${name}.webm`;
    fs.renameSync(await v.path(), path.join(OUT, file));
    log("video:", path.join(OUT, file));
    return file;
  }
  return { browser, context, page, caption, shot, shots, showSection, scrollTop, startRun, decide, close, glide };
}
