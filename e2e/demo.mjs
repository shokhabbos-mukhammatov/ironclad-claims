// Recorded end-to-end demo of Ironclad Claims against the REAL system (Diagrid, Nasiko, Relate, UI).
// Drives the Recovery Theater like a presenter: start an investigation, arm a crash during the
// investigation, restart the killed worker, decide as the adjuster, then show the evidence panels.
// Output: e2e/output/<name>.webm (video) + PNG screenshots. Captions are overlaid for the viewer.
//
// node demo.mjs [--mode=durable|naive] [--claim=CLM-1017] [--decision=deny|approve]
//               [--reset] [--headed] [--video=false] [--width=1920 --height=1080]
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? "true"];
}));
const CLAIM = args.claim ?? "CLM-1017";
const MODE = args.mode ?? "durable";
const DECISION = args.decision ?? "deny";
const W = Number(args.width ?? 1920), H = Number(args.height ?? 1080);
const UI = args.ui ?? "http://localhost:3000";
const GRAPH = "http://127.0.0.1:7400", ORCH = "http://127.0.0.1:8002";
const HERE = import.meta.dirname, ROOT = path.resolve(HERE, "..");
const OUT = path.join(HERE, "output");
fs.mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${url} -> ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

async function until(what, fn, timeoutMs, everyMs = 1000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch { /* backend may be down mid-crash: keep polling */ }
    await sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for: ${what}`);
}

const attempts = async (wf) => (await api("GET", `${GRAPH}/runs/${wf}/timeline`)).attempts ?? [];

function restartWorker() {
  // A detached node child died silently on Windows; Start-Process makes an independent worker that outlives us.
  const q = (p) => `'${p.replace(/'/g, "''")}'`;
  const ps = `Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${q(path.join(ROOT, "orchestrator", "run.ps1"))} `
    + `-RedirectStandardOutput ${q(path.join(OUT, `orchestrator-${stamp}.log`))} -RedirectStandardError ${q(path.join(OUT, `orchestrator-${stamp}.err.log`))}`;
  spawn("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "inherit" });
  log("restarting worker via Start-Process");
}

// ---------------------------------------------------------------- preflight
await api("GET", `${GRAPH}/health`);
await api("GET", `${ORCH}/health`);
if (args.reset === "true") {
  await api("POST", `${GRAPH}/admin/seed?reset=true&resolve=false`);
  await api("POST", `${GRAPH}/runs`, { wf: "claim-CLM-1017-n1", claimId: "CLM-1017", mode: "naive" });
  log("demo data reset (identities unresolved, naive baseline re-registered)");
}

const browser = await chromium.launch({ channel: "msedge", headless: args.headed !== "true" });
const context = await browser.newContext({
  viewport: { width: W, height: H },
  recordVideo: args.video === "false" ? undefined : { dir: OUT, size: { width: W, height: H } },
});
const page = await context.newPage();

let current = "";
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
  }, text);
  if (holdMs) await sleep(holdMs);
}
page.on("load", () => { if (current) caption(current).catch(() => {}); });
const shot = (name) => page.screenshot({ path: path.join(OUT, `${stamp}-${name}.png`) });
async function showSection(text) {
  const loc = page.getByText(text, { exact: false }).first();
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(400);
}

let wf = "?";
try {
  // 1. What we built
  await page.goto(UI, { waitUntil: "networkidle" });
  await caption("Ironclad Claims: CrewAI agents in Nasiko investigate insurance claims, orchestrated by a durable Diagrid workflow, with Relate as the case graph.", 5000);

  // 2. Start the investigation
  await page.getByRole("button", { name: `Investigate claim ${CLAIM} ${MODE === "naive" ? "in naive mode" : "with the durable workflow"}` }).click();
  await page.waitForURL(/\/runs\/claim-/, { timeout: 30000 });
  if (page.url().includes("mock=1")) throw new Error("UI fell back to mock mode: backends not reachable from the browser");
  wf = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
  log("run", wf);

  // 3. Arm the crash for the investigation step
  await page.getByRole("button", { name: "Kill the worker during the investigation step" }).click();
  await caption(`Run ${wf}${MODE === "naive" ? " (naive: no ledger)" : ""}. A real crash is armed: the worker will be killed in the middle of the investigation.`, 4000);

  // 4. Identity resolution reveals the ring
  await until("detect_ring done", async () => (await attempts(wf)).some((a) => a.step === "detect_ring" && a.status === "done"), 120000);
  const ring = await api("POST", `${GRAPH}/claims/${CLAIM}/ring`);
  await showSection("Case graph");
  await caption(`Relate identity resolution: exact match finds ${ring.unresolvedMembers?.length ?? "?"} claims (score ${ring.unresolvedScore}); resolved, it is a ${ring.members.length}-claim ring (score ${ring.score}, $${ring.totalAmount?.toLocaleString?.() ?? ring.totalAmount}).`, 6000);
  await shot("1-ring");
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));

  // 5. The crash
  await caption("The investigator crew is thinking inside Nasiko...");
  await until("worker killed", async () => !(await api("GET", `${GRAPH}/worker/status`)).alive, 120000, 500);
  await caption("Worker killed mid-investigation. The screen keeps running, the agent keeps thinking in Nasiko, and Diagrid still holds the run.", 7000);
  await shot("2-crash");

  // 6. Restart: same command, nothing re-sent
  restartWorker();
  await caption("Restarting the worker. Nothing is re-sent: Diagrid hands the same run back to the new worker.");
  await until("worker alive again", async () => (await api("GET", `${GRAPH}/worker/status`)).alive, 120000, 500);

  // 7. The re-executed step
  const done2 = await until("investigate attempt 2 done", async () =>
    (await attempts(wf)).find((a) => a.step === "investigate" && a.attempt >= 2 && a.status === "done"), 240000);
  await caption(done2.ledgerHit
    ? "Finished steps were replayed from Diagrid's history (0 tokens). The investigation reused the agent's answer from the Relate ledger: 0 tokens."
    : "Finished steps were replayed from Diagrid's history, but with no ledger the investigation ran again: paid for twice.", 7000);
  await shot("3-recovered");

  // 8. Human in the loop
  const btn = page.getByRole("button", { name: DECISION === "approve" ? "Approve payout" : "Deny payout" });
  await btn.waitFor({ state: "visible", timeout: 60000 });
  await until("decision button enabled", async () => btn.isEnabled(), 60000, 500);
  await btn.scrollIntoViewIfNeeded();
  await caption(DECISION === "approve" ? "The adjuster approves: the decision arrives as a durable workflow event." : "Fraud ring confirmed: the adjuster denies. The decision arrives as a durable workflow event.", 3000);
  await btn.click();

  // 9. Done: the evidence
  await until("workflow completed", async () => (await api("GET", `${ORCH}/runs/${wf}`)).status === "COMPLETED", 180000);
  const nas = await until("Nasiko record", async () => { const n = await api("GET", `${GRAPH}/runs/${wf}/nasiko`); return n.available && n.totals.turns ? n : null; }, 30000);
  const inv = nas.byStep?.investigate ?? { turns: 0, tokens: 0 };
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await caption(`Completed. Nasiko recorded ${inv.turns} investigator turn${inv.turns === 1 ? "" : "s"} (${inv.tokens.toLocaleString()} tokens); whole run ${nas.totals.tokens.toLocaleString()} tokens, $${nas.totals.costUsd}.`, 6000);
  await shot("4-done-top");
  await showSection("three-witness receipt");
  await caption("Three independent records: Diagrid run history, Nasiko's own turn accounting, Relate's attempts and ledger.", 7000);
  await shot("5-receipt");
  await showSection("cost ledger");
  await caption(MODE === "durable" ? "Same crash without the ledger: the investigation is paid twice. With it: once." : "Without the ledger the interrupted investigation is paid twice.", 6000);
  await shot("6-cost");
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await caption("At-least-once infrastructure, effectively-once outcomes: no claim lost, no LLM work paid twice, no payout made twice.", 6000);
  log("RESULT", JSON.stringify({ wf, mode: MODE, investigateTurns: inv.turns, investigateTokens: inv.tokens, totalTokens: nas.totals.tokens, costUsd: nas.totals.costUsd, ledgerHit: done2.ledgerHit }));
} catch (e) {
  log("FAILED:", e.message);
  await shot("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  const video = page.video();
  await context.close();
  await browser.close();
  if (video) {
    const target = path.join(OUT, `ironclad-${MODE}-${wf}-${stamp}.webm`);
    fs.renameSync(await video.path(), target);
    log("video:", target);
  }
}
