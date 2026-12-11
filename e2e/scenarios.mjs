// Failure-mode scenario suite on the REAL system (Diagrid, Nasiko, Relate, UI). Each scenario drives the
// Recovery Theater in Edge, records a captioned video + screenshots, asserts the outcome through the
// backends' own records (Relate timeline, Nasiko turns, Diagrid run history) and writes its row to RESULTS.json.
// It takes the backend lease itself (one actor changes live state at a time) and always leaves the normal orchestrator running.
//
// node scenarios.mjs --scenario=<name> [--claim=CLM-…] [--reset] [--headed] [--video=false]       node scenarios.mjs --list
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { args, GRAPH, ORCH, UI, HERE, ROOT, log, sleep, api, until, timeline, attempts, workerStatus, runStatus, nasiko,
  startWorker, waitWorkerDown, waitWorkerUp, waitDevSessionGone, killWorkerNow, devRunSessions, diagridRun,
  acquireLease, releaseLease, openStage, OUT } from "./lib.mjs";

const OWNER = "e2e-sweep-agent";
const TIMEOUT_YAML = path.join(HERE, "dev-timeout.yaml");
const RESULTS = path.join(HERE, "RESULTS.json");
let stamp = "";

const byStep = (atts, step) => atts.filter((a) => a.step === step);
const last = (xs) => xs[xs.length - 1];
const fmt = (n) => (n ?? 0).toLocaleString("en-US");
const gateOpen = async (wf) => byStep(await attempts(wf), "adjuster_gate").some((a) => a.status === "done");
const waitGate = (wf) => until("adjuster gate open", () => gateOpen(wf), 300000, 1500);
/** Diagrid's own view of a parked run: RUNNING, the approval timer created (>= minS ahead), no adjuster event yet. */
const parkedInDiagrid = (wf, minS) => until("Diagrid: parked on the adjuster gate", async () => {
  const d = await diagridRun(wf);
  return d.status === "running" && d.timers.some((t) => t.seconds >= minS) && !d.events.EventRaised ? d : null;
}, 90000, 3000).catch(() => null);

async function waitFinished(wf, ms = 300000) {
  return until("workflow finished", async () => { const s = await runStatus(wf); return ["COMPLETED", "FAILED", "TERMINATED"].includes(s.status) ? s : null; }, ms, 1500);
}
/** Nasiko records a turn when the agent replies; a dead worker's agent may reply a little after the run ends. */
async function waitNasiko(wf, minTurns) {
  return until(`Nasiko: >= ${minTurns} turns`, async () => { const n = await nasiko(wf); return n.available && n.totals.turns >= minTurns ? n : null; }, 120000, 3000)
    .catch(() => nasiko(wf));
}
async function restartAfterCrash(sc, deadPid) {
  await waitDevSessionGone();
  startWorker(`${sc.name}-${stamp}`);
  return waitWorkerUp(deadPid);
}
async function evidence(wf, minTurns) {
  const st = await waitFinished(wf);
  const [nas, tl, dg] = [await waitNasiko(wf, minTurns), await timeline(wf), await diagridRun(wf).catch((e) => ({ error: e.message, steps: {}, events: {} }))];
  return { st, nas, tl, dg };
}
const turns = (nas, step) => nas.byStep?.[step]?.turns ?? 0;
const totals = (nas) => ({ totalTurns: nas.totals?.turns, totalTokens: nas.totals?.tokens, costUsd: nas.totals?.costUsd });
const killedIn = (tl, step) => tl.chaos.some((x) => x.kind === "kill" && JSON.stringify(x.detail ?? "").includes(step));
const attemptLine = (a) => `#${a.attempt} ${a.status} pid ${a.pid}${a.ledgerHit ? " ledgerHit" : ""}${a.note && a.status === "failed" ? ` (${a.note.slice(0, 60)})` : ""}`;

async function tour(stage, text) {
  await stage.scrollTop();
  await stage.caption(text, 5000);
  await stage.shot("done");
  await stage.showSection("three-witness receipt");
  await sleep(2500);
  await stage.shot("receipt");
}

// ---------------------------------------------------------------- scenarios

async function crashInvestigate({ sc, stage, check, state }) {
  const naive = sc.mode === "naive";
  await stage.caption(naive
    ? "Scenario 2: the worker is killed mid-investigation in NAIVE mode (Relate ledger off)."
    : "Scenario 1: the worker is killed mid-investigation in DURABLE mode (Relate ledger on).", 4000);
  const wf = state.wf = await stage.startRun(sc.claim, sc.mode);
  const pid0 = (await workerStatus()).pid;
  await stage.page.getByRole("button", { name: "Kill the worker during the investigation step" }).click();
  state.armedPid = pid0;
  await stage.caption(`Run ${wf}: a real crash is armed 8 s into the investigation step.`, 3000);
  await until("investigate started", async () => byStep(await attempts(wf), "investigate").length > 0, 180000);
  await stage.caption("The investigator crew is thinking inside Nasiko...");
  await waitWorkerDown();
  state.armedPid = null;
  await stage.caption("Worker killed mid-investigation. The agent keeps thinking in Nasiko; Diagrid still holds the run.", 5000);
  await stage.shot("1-crash");
  await restartAfterCrash(sc, pid0);
  await stage.caption("Worker restarted with the same command. Nothing is re-sent: Diagrid hands the same run back.");
  const done2 = await until("investigate re-executed", async () => byStep(await attempts(wf), "investigate").find((a) => a.attempt >= 2 && a.status === "done"), 300000);
  await stage.caption(done2.ledgerHit
    ? "The re-executed investigation found the agent's saved answer in the Relate ledger: no second LLM call."
    : "No ledger: the re-executed investigation called the crew again. The same work is paid twice.", 5000);
  await stage.shot("2-recovered");
  await stage.caption("Fraud ring: the adjuster denies.");
  await stage.decide(false);

  const { st, nas, tl, dg } = await evidence(wf, naive ? 4 : 3);
  const inv = byStep(tl.attempts, "investigate");
  check("workflow COMPLETED", st.status === "COMPLETED", st.status);
  check("outcome denied-referred", st.output?.outcome === "denied-referred", st.output?.outcome);
  check("kill recorded during investigate", killedIn(tl, "investigate"), tl.chaos.map((x) => x.detail));
  for (const s of ["ingest_claim", "intake", "detect_ring"])
    check(`${s} executed once (replayed from Diagrid history after the restart)`, byStep(tl.attempts, s).length === 1, byStep(tl.attempts, s).map(attemptLine));
  check("investigate executed twice: killed attempt + re-execution on the new worker", inv.length === 2 && inv[0].pid !== inv[1].pid, inv.map(attemptLine));
  if (naive) {
    check("re-execution was NOT a ledger hit (ledger off)", last(inv)?.ledgerHit === false, last(inv)?.ledgerHit);
    check("Nasiko: 2 investigator turns (paid twice)", turns(nas, "investigate") === 2, nas.byStep?.investigate);
  } else {
    check("re-execution was a ledger hit", last(inv)?.ledgerHit === true, last(inv)?.ledgerHit);
    check("Nasiko: 1 investigator turn (paid once)", turns(nas, "investigate") === 1, nas.byStep?.investigate);
  }
  check("Diagrid: investigate scheduled once, completed once", dg.steps.investigate?.scheduled === 1 && dg.steps.investigate?.completed === 1, dg.steps.investigate ?? dg.error);
  check("no payout for a denied claim", !tl.payout, tl.payout);
  const i = nas.byStep?.investigate ?? { turns: 0, tokens: 0, costUsd: 0 };
  await tour(stage, `Completed. Nasiko: ${i.turns} investigator turn${i.turns === 1 ? "" : "s"} (${fmt(i.tokens)} tokens); whole run ${fmt(nas.totals?.tokens)} tokens, $${nas.totals?.costUsd}.`);
  return { st, nas, tl, dg, key: { investigateAttempts: inv.length, ledgerHit: last(inv)?.ledgerHit, investigateTurns: i.turns, investigateTokens: i.tokens, investigateCostUsd: i.costUsd, ...totals(nas) } };
}

/** Kill the worker (0 s delay) the moment `step` of `wf` starts, seen on the graph's SSE stream. settle takes ~50 ms,
 *  less than the orchestrator's 0.5 s minimum delay for `duringStep`, so an armed kill would land in the next step. */
async function killWhenStepStarts(wf, step) {
  const ctl = new AbortController();
  const res = await fetch(`${GRAPH}/events`, { signal: ctl.signal });
  const reader = res.body.getReader(), dec = new TextDecoder();
  const fired = (async () => {
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return null;
      buf += dec.decode(value, { stream: true }).replace(/\r/g, "");
      for (let i; (i = buf.indexOf("\n\n")) >= 0;) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!/^event: attempt_start$/m.test(frame)) continue;
        const a = JSON.parse(frame.match(/^data: (.*)$/m)[1]).data;
        if (a.wf !== wf || a.step !== step) continue;
        const t = Date.now();
        await api("POST", `${ORCH}/chaos/kill`, { delaySeconds: 0, wf }, 3000).catch(() => {}); // the worker dies while answering
        ctl.abort();
        return { attempt: a, reactedMs: Date.now() - t };
      }
    }
  })().catch(() => null);
  return { fired, stop: () => ctl.abort() };
}

async function crashSettle({ sc, stage, check, state }) {
  const claim0 = await api("GET", `${GRAPH}/claims/${sc.claim}`);
  await stage.caption(`Scenario 3: a clean $${fmt(claim0.amount)} claim. The adjuster approves, and the worker is killed inside settle, the step that pays.`, 4000);
  const wf = state.wf = await stage.startRun(sc.claim);
  const pid0 = (await workerStatus()).pid;
  const watcher = await killWhenStepStarts(wf, "settle");
  try {
    await stage.caption(`Run ${wf}: a watcher on the event stream will kill the worker the instant settle starts.`, 3000);
    await waitGate(wf);
    await stage.caption("Investigation done. The run is parked in Diagrid until the adjuster decides.", 3000);
    await stage.decide(true);
    await stage.caption("Approved: settle starts, and the worker dies...");
    await waitWorkerDown();
  } finally { watcher.stop(); }
  const fired = await watcher.fired;
  await stage.caption("Worker killed inside settle. Was the claim paid? Paid twice?", 5000);
  await stage.shot("1-crash");
  await restartAfterCrash(sc, pid0);
  await stage.caption("Worker restarted: Diagrid re-executes settle, the step it never saw finish.");

  const { st, nas, tl, dg } = await evidence(wf, 3);
  const settle = byStep(tl.attempts, "settle");
  const p = tl.payout;
  const paidBeforeCrash = !!(p && settle[1] && p.createdAt < settle[1].startedAt); // the killed attempt had already paid
  check("workflow COMPLETED", st.status === "COMPLETED", st.status);
  check("outcome approved", st.output?.outcome === "approved", st.output?.outcome);
  check("kill recorded for this run", tl.chaos.some((x) => x.kind === "kill" && x.wf === wf), tl.chaos.map((x) => x.wf));
  check("the crash interrupted settle: attempt 1 never finished, attempt 2 ran on the new worker",
    settle.length === 2 && settle[0].status === "running" && settle[0].pid === pid0 && settle[1].status === "done" && settle[1].pid !== pid0, { settle: settle.map(attemptLine), watcher: fired });
  check("exactly one Payout node for the claim, created by this run", p?.claimId === sc.claim && p?.wf === wf, p);
  check("payout amount = claim amount", p?.amount === claim0.amount, { payout: p?.amount, claim: claim0.amount });
  check("no double payment: duplicateAttempts = 1 if the killed attempt had already paid, else 0", p?.duplicateAttempts === (paidBeforeCrash ? 1 : 0),
    { paidBeforeCrash, duplicateAttempts: p?.duplicateAttempts });
  check("one decision recorded for this run (the re-executed write is a no-op)", tl.decisions.length === 1, tl.decisions.map((d) => d.outcome));
  check("Diagrid: settle scheduled once, completed once", dg.steps.settle?.scheduled === 1 && dg.steps.settle?.completed === 1, dg.steps.settle ?? dg.error);
  const claim = await api("GET", `${GRAPH}/claims/${sc.claim}`);
  check("claim status is paid", claim.status === "paid", claim.status);
  await tour(stage, `Completed: settle ran twice, ${paidBeforeCrash ? "the killed attempt had already paid, and the repeat was absorbed (duplicateAttempts 1)" : "the killed attempt died before paying"}; exactly one payout of $${fmt(p?.amount)}.`);
  return { st, nas, tl, dg, key: { payouts: p ? 1 : 0, payoutAmount: p?.amount, duplicateAttempts: p?.duplicateAttempts, settleAttempts: settle.length, paidBeforeCrash, killReactedMs: fired?.reactedMs, ...totals(nas) } };
}

async function rateLimit({ sc, stage, check, state }) {
  await stage.caption("Scenario 4: the model provider rate-limits us. Two HTTP 429s are injected before the run starts.", 4000);
  await api("POST", `${ORCH}/chaos/rate-limit`, { count: 2 });
  state.rateArmed = true;
  const wf = state.wf = await stage.startRun(sc.claim);
  await stage.caption(`Run ${wf}: the next two agent calls get 429 Too Many Requests.`);
  await until("intake succeeded", async () => byStep(await attempts(wf), "intake").some((a) => a.status === "done"), 180000);
  state.rateArmed = false;
  await stage.caption("Intake failed twice with 429; Diagrid's retry policy backed off and the third attempt succeeded.", 5000);
  await stage.shot("1-retried");

  const { st, nas, tl, dg } = await evidence(wf, 3);
  const intake = byStep(tl.attempts, "intake");
  const failed = intake.filter((a) => a.status === "failed");
  check("workflow COMPLETED", st.status === "COMPLETED", st.status);
  check("Relate: intake attempts = 2 failed (429) then 1 done", intake.length === 3 && failed.length === 2 && failed.every((a) => /429/.test(a.note ?? "")) && last(intake).status === "done", intake.map(attemptLine));
  check("Diagrid: intake scheduled 3x, failed 2x, completed 1x", dg.steps.intake?.scheduled === 3 && dg.steps.intake?.failed === 2 && dg.steps.intake?.completed === 1, dg.steps.intake ?? dg.error);
  check("Nasiko: 1 intake turn (the 429s cost no tokens)", turns(nas, "intake") === 1, nas.byStep?.intake);
  check("no other step retried", tl.attempts.filter((a) => a.step !== "intake").every((a) => a.attempt === 1), tl.attempts.filter((a) => a.step !== "intake").map((a) => `${a.step}${attemptLine(a)}`));
  const gaps = intake.slice(1).map((a, k) => Math.round((a.startedAt - intake[k].endedAt) / 100) / 10);
  await tour(stage, `Completed after 2 rate-limit failures: retried after ${gaps.join(" s and ")} s; outcome ${st.output?.outcome}, ${fmt(nas.totals?.tokens)} tokens.`);
  return { st, nas, tl, dg, key: { intakeAttempts: intake.length, intakeFailed: failed.length, retryGapsS: gaps, diagridIntake: dg.steps.intake, intakeTurns: turns(nas, "intake"), outcome: st.output?.outcome, payout: tl.payout ? tl.payout.amount : null, ...totals(nas) } };
}

async function crashWaiting({ sc, stage, check, state }) {
  await stage.caption("Scenario 5: the worker is killed while the run waits for a human adjuster.", 4000);
  const wf = state.wf = await stage.startRun(sc.claim);
  await waitGate(wf);
  const dgWait = await parkedInDiagrid(wf, 300);
  await stage.page.getByRole("button", { name: "Approve payout" }).scrollIntoViewIfNeeded().catch(() => {});
  await stage.caption("The run is parked in Diagrid, waiting for the event adjuster_decision.", 4000);
  await stage.shot("1-waiting");
  const pid0 = (await workerStatus()).pid;
  await stage.page.getByRole("button", { name: "Kill the orchestrator worker now" }).click();
  await waitWorkerDown();
  const dgDown = await diagridRun(wf).catch((e) => ({ error: e.message }));
  await stage.caption(`Worker killed while waiting. Diagrid still holds the run (status ${dgDown.status ?? "?"}).`, 5000);
  await stage.shot("2-crash");
  await restartAfterCrash(sc, pid0);
  await stage.caption("Worker restarted. The adjuster approves the same run.");
  await stage.decide(true);

  const { st, nas, tl, dg } = await evidence(wf, 3);
  const settle = byStep(tl.attempts, "settle"), gate = byStep(tl.attempts, "adjuster_gate");
  const p = tl.payout;
  check("Diagrid before the kill: RUNNING, parked on when_any(adjuster_decision, approval timer), no event raised yet", !!dgWait,
    dgWait ? { status: dgWait.status, timers: dgWait.timers, waitingExternalEvent: dgWait.waitingExternalEvent } : null);
  check("Diagrid kept the run RUNNING while the worker was dead", dgDown.status === "running", dgDown.status ?? dgDown.error);
  check("kill recorded for this run", tl.chaos.some((x) => x.kind === "kill" && x.wf === wf), tl.chaos.map((x) => x.wf));
  check("workflow COMPLETED", st.status === "COMPLETED", st.status);
  check("decision came from the adjuster after the restart", st.output?.decision?.approved === true && st.output?.decision?.approver === "adjuster.on.stage", st.output?.decision);
  check("adjuster_gate and investigate executed once (no step re-ran)", gate.length === 1 && byStep(tl.attempts, "investigate").length === 1, { gate: gate.map(attemptLine), investigate: byStep(tl.attempts, "investigate").map(attemptLine) });
  check("settle ran once, on the new worker", settle.length === 1 && settle[0].pid !== pid0, settle.map(attemptLine));
  check("one payout, no duplicates", p?.claimId === sc.claim && p?.wf === wf && p?.duplicateAttempts === 0, p);
  check("Diagrid: adjuster_decision raised once", dg.events?.EventRaised === 1, dg.events);
  await tour(stage, `Completed: the decision reached the restarted worker; one payout of $${fmt(p?.amount)}.`);
  return { st, nas, tl, dg, key: { workerPids: [pid0, settle[0]?.pid], diagridStatusWhileDown: dgDown.status, approvalTimerS: dgWait?.timers.map((t) => t.seconds), waitingExternalEventWhileParked: dgWait?.waitingExternalEvent, payouts: p ? 1 : 0, payoutAmount: p?.amount, duplicateAttempts: p?.duplicateAttempts, ...totals(nas) } };
}

async function approvalTimeout({ sc, stage, check, state }) {
  await stage.caption("Scenario 6: nobody answers. The orchestrator restarts with a 45 s approval timeout (production: 10 minutes).");
  const pid0 = await killWorkerNow();
  state.timeoutWorker = true;
  startWorker(`${sc.name}-${stamp}`, TIMEOUT_YAML);
  await waitWorkerUp(pid0);
  const sessions = await devRunSessions();
  check("live worker runs e2e/dev-timeout.yaml (IRONCLAD_APPROVAL_TIMEOUT_S=45)", sessions.length === 1 && sessions[0].includes("dev-timeout.yaml"),
    sessions.map((x) => x.replace(/^.*dev run -f \S*[\\/](e2e[\\/]dev-timeout\.yaml)/, "dev run -f $1"))); // no machine paths in RESULTS.json
  await stage.page.reload({ waitUntil: "networkidle" });
  const wf = state.wf = await stage.startRun(sc.claim);
  await waitGate(wf);
  const dgPark = await parkedInDiagrid(wf, 30);
  check("Diagrid parked the run on a 45 s approval timer (TimerCreated fire_at - created)", !!dgPark?.timers.some((t) => Math.abs(t.seconds - 45) <= 2),
    dgPark ? { timers: dgPark.timers, waitingExternalEvent: dgPark.waitingExternalEvent } : null);
  await stage.page.getByRole("button", { name: "Approve payout" }).scrollIntoViewIfNeeded().catch(() => {});
  await stage.caption("The run waits for an adjuster. Nobody answers... (the card counts down from the production 10 minutes)");
  await stage.shot("1-waiting");

  const { st, nas, tl, dg } = await evidence(wf, 3);
  const gate = byStep(tl.attempts, "adjuster_gate")[0], settle = byStep(tl.attempts, "settle")[0];
  const waitedS = gate && settle ? Math.round((settle.startedAt - gate.endedAt) / 1000) : null;
  check("workflow COMPLETED", st.status === "COMPLETED", st.status);
  check("auto-escalated: approver = timeout-escalated-to-senior-adjuster, not approved", st.output?.decision?.approver === "timeout-escalated-to-senior-adjuster" && st.output?.decision?.approved === false, st.output?.decision);
  check("outcome denied-referred", st.output?.outcome === "denied-referred", st.output?.outcome);
  check("escalated after the 45 s timer (not before)", waitedS >= 44, waitedS);
  check("no payout without a human", !tl.payout, tl.payout);
  check("Diagrid: timer fired, no adjuster event raised", (dg.events?.TimerFired ?? 0) >= 1 && !dg.events?.EventRaised, dg.events);
  await tour(stage, `No answer in 45 s: Diagrid's durable timer fired after ${waitedS} s and the claim was escalated to a senior adjuster. Nothing was paid.`);
  return { st, nas, tl, dg, key: { approver: st.output?.decision?.approver, outcome: st.output?.outcome, escalatedAfterS: waitedS, diagridTimerS: dgPark?.timers.map((t) => t.seconds), waitingExternalEventWhileParked: dgPark?.waitingExternalEvent, payouts: tl.payout ? 1 : 0, ...totals(nas) } };
}

const sweepRead = (wf) => api("GET", `${GRAPH}/sweeps/${encodeURIComponent(wf)}`);
const AGENT_STEPS = new Set(["intake", "investigate", "notify"]);

/** Ring sweep: a parent workflow fans out one Diagrid child workflow per ring member; the worker is killed mid-fan-out. */
async function ringSweepCrash({ sc, stage, check, state }) {
  const { page } = stage;
  // Soft reset (SAME_AS edges + ring flags only; evidence runs stay), so the sweep's resolve_ring reveals the ring live.
  log(execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "demo-reset.ps1")]).toString().trim());
  const exact = await api("GET", `${GRAPH}/claims/${sc.claim}/ring`);
  const refsBefore = await api("GET", `${GRAPH}/referrals`);
  await page.reload({ waitUntil: "networkidle" });
  await stage.caption(`Scenario 7: a team of agents sweeps a fraud ring, and the worker is killed in the middle of it. Identities are unresolved: exact matching links ${sc.claim} to ${Math.max(0, exact.unresolvedMembers.length - 1)} other claim(s).`, 5000);
  // The desk offers "Sweep ring" only on flagged claims (none after the reset); the claim's theater offers it for any ring claim.
  const prior = (await api("GET", `${GRAPH}/runs`)).find((r) => r.claimId === sc.claim && r.wf.startsWith("claim-") && r.mode === "durable");
  await page.goto(`${UI}/runs/${encodeURIComponent(prior.wf)}?claim=${sc.claim}`, { waitUntil: "networkidle" });
  const sweepBtn = page.getByRole("button", { name: `Sweep the ring: investigate every claim in ${sc.claim}'s ring in parallel` });
  await sweepBtn.waitFor({ state: "visible", timeout: 30000 });
  await stage.caption(`${sc.claim}'s earlier investigation. The adjuster now sweeps its whole ring: one parent workflow, one child workflow per claim.`, 4000);

  const pid0 = (await workerStatus()).pid;
  const armed = await api("POST", `${ORCH}/chaos/kill`, { duringStep: "investigate", delaySeconds: 8 });
  state.armedPid = pid0;
  await sweepBtn.click();
  await page.waitForURL(/\/sweeps\/sweep-/, { timeout: 30000 });
  const wf = state.wf = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
  log("sweep", wf, "kill armed", JSON.stringify(armed));
  check("live sweep page (no SIMULATED banner, no mock=1)", !page.url().includes("mock=1") && (await page.getByTestId("mock-banner").count()) === 0, page.url().replace(UI, ""));
  const members = (await until("ring resolved", async () => (await sweepRead(wf)).parent.members, 120000)) ?? [];
  await stage.caption(`Identity resolution reveals a ${members.length}-claim ring. ${members.length} investigator crews start in parallel; a real crash is armed 8 s into the first investigation.`);
  await until("first investigation started", async () => (await sweepRead(wf)).children.some((c) => c.currentStep === "investigate"), 240000);
  await stage.caption(`${members.length} child workflows are investigating inside Nasiko at once...`);
  await waitWorkerDown();
  state.armedPid = null;
  const atKill = await sweepRead(wf);
  const doneAtKill = atKill.children.filter((c) => c.status === "done").length;
  await stage.caption(`Worker killed mid-fan-out: ${doneAtKill} of ${members.length} investigations finished, ${members.length - doneAtKill} in flight. Diagrid still holds the parent and every child.`, 5000);
  await stage.shot("1-crash");
  const w1 = await restartAfterCrash(sc, pid0);
  const tUp = Date.now();
  await stage.caption("Worker restarted with the same command. Diagrid hands back every unfinished child; finished steps replay from history.");
  const kids = await until("every child recorded its recommendation", async () => {
    const s = await sweepRead(wf);
    return s.children.length === members.length && s.children.every((c) => c.status === "done") ? s.children : null;
  }, 600000, 2000);
  const tKidsDone = Date.now();
  const hits = kids.reduce((n, c) => n + c.ledgerHits, 0);
  await stage.caption(`All ${members.length} investigations finished. ${hits} agent result${hits === 1 ? " was" : "s were"} recovered from the Relate ledger instead of being paid for again.`, 5000);
  await until("ring adjuster gate open", async () => { const s = await sweepRead(wf); return s.parent.currentStep === "adjuster_gate" && s.referral?.status === "open"; }, 240000, 1500);
  await stage.caption("One SIU referral for the whole ring, filed once. The parent waits for one adjuster decision.", 4000);
  await stage.shot("2-gate");
  const confirm = page.getByRole("button", { name: "Confirm the SIU referral and deny every ring claim" });
  await confirm.waitFor({ state: "visible", timeout: 120000 });
  await until("ring decision enabled", async () => confirm.isEnabled(), 120000, 500);
  await confirm.scrollIntoViewIfNeeded();
  await confirm.click();
  await stage.caption("The adjuster confirms the referral: every ring claim is denied, nothing is paid.");

  // ---- evidence: Diagrid (parent + children), Relate (attempts, referral, payouts), Nasiko (turns per child)
  const st = await waitFinished(wf, 300000);
  const kidWfs = members.map((m) => `${wf}:${m}`);
  const [sw, refs, tl, nas, dg] = [await sweepRead(wf), await api("GET", `${GRAPH}/referrals`), await timeline(wf), await waitNasiko(wf, 1),
    await diagridRun(wf).catch((e) => ({ error: e.message, steps: {}, events: {} }))];
  const kidData = await Promise.all(kidWfs.map(async (k, i) => ({
    claimId: members[i], wf: k, st: await runStatus(k).catch((e) => ({ status: e.message })), tl: await timeline(k), nas: await waitNasiko(k, 2),
    dg: await diagridRun(k).catch((e) => ({ status: e.message, steps: {}, events: {} })),
  })));
  const kill = sw.chaos.find((x) => x.kind === "kill");
  const killTs = kill?.ts ?? 0;
  const lc = (s) => String(s ?? "").toLowerCase();
  const doneBefore = (a) => a.status === "done" && a.endedAt && a.endedAt < killTs;
  for (const k of kidData) {
    const atts = k.tl.attempts;
    k.finishedBeforeKill = atts.some((a) => a.step === "record_recommendation" && doneBefore(a));
    k.cut = atts.filter((a) => a.startedAt < killTs && !doneBefore(a)).map((c) => {
      const rerun = atts.find((a) => a.step === c.step && a.startedAt > killTs && a.status === "done");
      const recovery = !rerun ? "not re-run" : !AGENT_STEPS.has(c.step) ? "re-run (no agent)" : rerun.ledgerHit ? "ledger hit" : "re-sent (no agent had the call)";
      return { step: c.step, recovery, turns: turns(k.nas, c.step), recoveredInS: rerun ? Math.round((rerun.endedAt - rerun.startedAt) / 100) / 10 : null };
    });
  }
  const finished = kidData.filter((k) => k.finishedBeforeKill), inFlight = kidData.filter((k) => !k.finishedBeforeKill);
  const allRuns = [{ wf, atts: tl.attempts }, ...kidData.map((k) => ({ wf: k.wf, atts: k.tl.attempts }))];
  const doneSteps = allRuns.flatMap((r) => r.atts.filter(doneBefore).map((a) => ({ wf: r.wf, step: a.step })));
  const reRun = doneSteps.filter((d) => allRuns.find((r) => r.wf === d.wf).atts.some((a) => a.step === d.step && a.startedAt > killTs));
  const cuts = inFlight.flatMap((k) => k.cut.map((c) => ({ claimId: k.claimId, ...c })));
  const agentCuts = cuts.filter((c) => AGENT_STEPS.has(c.step));
  const workerLog = path.join(OUT, `orchestrator-${sc.name}-${stamp}.log`);
  const logText = fs.existsSync(workerLog) ? fs.readFileSync(workerLog, "utf8") : "";
  const ref = refs.filter((r) => r.ringKey === sw.parent.ringKey);

  check(`Diagrid: parent and all ${members.length} children COMPLETED`,
    lc(dg.status) === "completed" && st.status === "COMPLETED" && kidData.length >= 2 && kidData.every((k) => lc(k.dg.status) === "completed" && k.st.status === "COMPLETED"),
    { parent: dg.status ?? dg.error, children: Object.fromEntries(kidData.map((k) => [k.claimId, k.dg.status])) });
  check("kill recorded mid-fan-out (during a child's investigate)", !!kill && String(kill.wf).startsWith(`${wf}:`) && JSON.stringify(kill.detail ?? "").includes("investigate"), kill);
  check("Nasiko: exactly 1 investigator turn per child", kidData.every((k) => turns(k.nas, "investigate") === 1),
    Object.fromEntries(kidData.map((k) => [k.claimId, turns(k.nas, "investigate")])));
  check("Nasiko: no agent step paid twice (each child 1 intake turn, parent 1 notify turn)",
    kidData.every((k) => turns(k.nas, "intake") === 1) && turns(nas, "notify") === 1,
    { intake: Object.fromEntries(kidData.map((k) => [k.claimId, turns(k.nas, "intake")])), parentNotify: turns(nas, "notify") });
  check("children that finished before the kill have no attempts after it",
    finished.every((k) => k.tl.attempts.every((a) => a.startedAt < killTs)), { finishedBeforeKill: finished.map((k) => k.claimId) });
  check("steps finished before the kill were not re-executed (replayed from Diagrid history)", doneSteps.length > 0 && reRun.length === 0,
    { finishedBeforeKill: doneSteps.length, reExecuted: reRun });
  check("in-flight agent steps recovered: ledger hit, or re-sent with still exactly 1 Nasiko turn",
    agentCuts.length > 0 && cuts.every((c) => c.recovery !== "not re-run") && agentCuts.every((c) => c.recovery === "ledger hit" || (c.recovery.startsWith("re-sent") && c.turns === 1)), cuts);
  check("exactly 1 referral for the ring, filed by this sweep, confirmed (duplicateAttempts >= 0)",
    ref.length === 1 && refs.length === refsBefore.length + 1 && ref[0].wf === wf && ref[0].status === "confirmed" && ref[0].duplicateAttempts >= 0,
    ref.map((r) => ({ ringKey: r.ringKey, wf: r.wf, status: r.status, duplicateAttempts: r.duplicateAttempts, decidedBy: r.decidedBy })));
  check("one ring decision from the UI: adjuster_decision raised once on the parent", dg.events?.EventRaised === 1 && st.output?.decision?.approver === "adjuster.on.stage" && st.output?.decision?.approved === false,
    { events: dg.events?.EventRaised, decision: st.output?.decision });
  check("no payouts: ring denied, every member denied-referred", st.output?.payouts === 0 && st.output?.outcome === "denied-referred" && kidData.every((k) => !k.tl.payout) && sw.children.every((c) => c.outcome === "denied-referred"),
    { payouts: st.output?.payouts, outcome: st.output?.outcome, memberPayouts: kidData.filter((k) => k.tl.payout).map((k) => k.tl.payout), outcomes: sw.children.map((c) => c.outcome) });

  // ---- tour: the sweep view, then one recovered child's own theater (its three-witness receipt)
  await page.goto(`${UI}/sweeps/${encodeURIComponent(wf)}?claim=${sc.claim}`, { waitUntil: "networkidle" });
  const cost = Math.round((kidData.reduce((n, k) => n + (k.nas.totals?.costUsd ?? 0), 0) + (nas.totals?.costUsd ?? 0)) * 1000) / 1000;
  await stage.caption(`Completed: ${members.length} claims, ${members.length} investigator turns paid once each, ${hits} ledger hit${hits === 1 ? "" : "s"}, 1 referral, 0 payouts. Total $${cost}.`, 6000);
  await stage.shot("done");
  const show = inFlight.find((k) => k.cut.some((c) => c.step === "investigate")) ?? kidData[0];
  const how = show.cut.find((c) => c.step === "investigate")?.recovery;
  await page.goto(`${UI}/runs/${encodeURIComponent(show.wf)}?claim=${show.claimId}`, { waitUntil: "networkidle" });
  await stage.caption(`Child ${show.claimId}: ${how ? `its investigation was in flight at the crash (${how})` : "one of the ring's child workflows"}; Nasiko shows ${turns(show.nas, "investigate")} investigator turn.`, 4000);
  await stage.showSection("three-witness receipt");
  await sleep(3000);
  await stage.shot("child-receipt");

  const firstInv = Math.min(...kidData.flatMap((k) => byStep(k.tl.attempts, "investigate").map((a) => a.startedAt)));
  return { st, nas, dg, tl: { ...tl, chaos: sw.chaos }, key: {
    ringKey: sw.parent.ringKey, members, exactMatchMembersBefore: exact.unresolvedMembers, killedChild: kill?.wf, workerPids: [pid0, w1.pid],
    crash: { killAfterFirstInvestigateS: Math.round((killTs - firstInv) / 100) / 10, workerUpAfterKillS: Math.round((tUp - killTs) / 1000), allChildrenDoneAfterKillS: Math.round((tKidsDone - killTs) / 1000),
      finishedBeforeKill: finished.map((k) => k.claimId), stepsFinishedBeforeKill: doneSteps.length, reExecutedAfterKill: reRun.length,
      workerLogNoAgentLines: (logText.match(/no agent ever received the call/g) ?? []).length, workerLogLedgerHitLines: (logText.match(/ledger hit, reusing/g) ?? []).length },
    children: kidData.map((k) => ({ claimId: k.claimId, wf: k.wf, diagrid: k.dg.status, recommendation: sw.children.find((c) => c.claimId === k.claimId)?.recommendation,
      atKill: k.finishedBeforeKill ? "finished" : k.cut.length ? k.cut.map((c) => `${c.step}: ${c.recovery}${c.recoveredInS != null ? ` in ${c.recoveredInS} s` : ""}`).join("; ") : "between steps",
      relateAttempts: k.tl.attempts.map((a) => `${a.step}#${a.attempt} ${a.status} pid ${a.pid}${a.ledgerHit ? " ledgerHit" : ""}`),
      nasiko: { byStep: k.nas.byStep, totals: k.nas.totals, sessionUrl: k.nas.sessionUrl }, diagridSteps: k.dg.steps })),
    referral: ref[0] ? { ringKey: ref[0].ringKey, wf: ref[0].wf, status: ref[0].status, duplicateAttempts: ref[0].duplicateAttempts, referredClaims: ref[0].referredClaims } : null,
    payouts: st.output?.payouts, parentNasiko: nas.byStep, totalCostUsd: cost,
    totalTokens: kidData.reduce((n, k) => n + (k.nas.totals?.tokens ?? 0), 0) + (nas.totals?.tokens ?? 0), parentTotals: nas.totals } };
}

const SCENARIOS = [
  { name: "durable-crash-investigate", claim: "CLM-1017", mode: "durable", run: crashInvestigate, title: "Kill mid-investigation, durable: ledger hit on restart, investigation paid once" },
  { name: "naive-crash-investigate", claim: "CLM-1017", mode: "naive", run: crashInvestigate, title: "Kill mid-investigation, naive: investigation paid twice" },
  { name: "crash-during-settle", claim: "CLM-1011", mode: "durable", run: crashSettle, title: "Kill inside settle (the paying step) after approval: settle re-runs, exactly one payout" },
  { name: "rate-limit-retries", claim: "CLM-1012", mode: "durable", run: rateLimit, title: "Two injected 429s: failed attempts, retry with backoff, success" },
  { name: "crash-waiting-for-adjuster", claim: "CLM-1025", mode: "durable", run: crashWaiting, title: "Kill while waiting for the adjuster: resumes, approval lands, one payout" },
  { name: "approval-timeout-escalation", claim: "CLM-1002", mode: "durable", run: approvalTimeout, title: "No adjuster answer: durable timer escalates, nothing paid" },
  { name: "ring-sweep-crash", claim: "CLM-1017", mode: "sweep", run: ringSweepCrash, title: "Ring sweep: worker killed mid-fan-out; every child completes, 1 investigator turn each, 1 referral, no payout" },
];

// ---------------------------------------------------------------- runner

/** Leave the system as the next run expects: no armed chaos, normal orchestrator (dev.yaml: 600 s, nasiko) alive. */
async function restoreNormal(sc, state) {
  if (state.rateArmed) await api("POST", `${ORCH}/chaos/rate-limit`, { count: 0 }).catch(() => {});
  let w = await workerStatus().catch(() => ({}));
  const stale = state.timeoutWorker || (state.armedPid && w.alive && w.pid === state.armedPid); // an armed kill cannot be disarmed
  if (stale && w.alive) { await killWorkerNow(); w = {}; }
  if (!w.alive) {
    if ((await devRunSessions()).length === 0) startWorker(`${sc.name}-restore-${stamp}`);
    w = await waitWorkerUp();
  }
  const health = await api("GET", `${ORCH}/health`);
  const sessions = await devRunSessions();
  const ok = health.agents === "nasiko" && sessions.length === 1 && /-f dev\.yaml/.test(sessions[0]);
  return { ok, pid: w.pid, agents: health.agents, devRun: sessions.map((s) => s.replace(/^.*dev run/, "dev run")) };
}

function saveRow(row) {
  const all = fs.existsSync(RESULTS) ? JSON.parse(fs.readFileSync(RESULTS, "utf8")) : { scenarios: [] };
  all.scenarios = [...all.scenarios.filter((r) => r.scenario !== row.scenario), row]
    .sort((a, b) => SCENARIOS.findIndex((s) => s.name === a.scenario) - SCENARIOS.findIndex((s) => s.name === b.scenario));
  all.updatedAt = new Date().toISOString();
  fs.writeFileSync(RESULTS, JSON.stringify(all, null, 2) + "\n");
}

if (args.list) {
  SCENARIOS.forEach((s, i) => console.log(`${i + 1}. ${s.name.padEnd(30)} ${s.claim} ${s.mode.padEnd(8)} ${s.title}`));
  process.exit(0);
}
const sc = SCENARIOS.find((s) => s.name === args.scenario);
if (!sc) { console.error(`unknown --scenario; one of: ${SCENARIOS.map((s) => s.name).join(", ")}`); process.exit(2); }
if (args.claim) sc.claim = args.claim; // e.g. a claim that has no payout yet (a Payout is one per claim, forever)

const checks = [];
const check = (name, pass, actual) => { checks.push({ name, pass: !!pass, actual }); log(pass ? "PASS" : "FAIL", name, JSON.stringify(actual)); };
const state = {};
const startedAt = new Date().toISOString();
let stage, res = {}, error = null, video = null, after = null;

await acquireLease(OWNER, `e2e scenario ${sc.name}`);
stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19); // after the lease wait, so file names match the recording time
try {
  if (args.reset === "true") { // demo-reset.ps1: re-seed (identities unresolved) + re-register the naive baseline run
    log(execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "demo-reset.ps1")]).toString().trim());
  }
  await api("GET", `${GRAPH}/health`);
  await api("GET", `${ORCH}/health`);
  if (!(await workerStatus()).alive) throw new Error("worker not alive before the scenario");
  stage = await openStage({ prefix: `${sc.name}-${stamp}`, headed: args.headed === "true", video: args.video !== "false" });
  await stage.page.goto(UI, { waitUntil: "networkidle" });
  res = await sc.run({ sc, stage, check, state });
} catch (e) {
  error = e.message;
  log("FAILED:", e.message);
  await stage?.shot("failure").catch(() => {});
} finally {
  const passed = !error && checks.length > 0 && checks.every((c) => c.pass);
  if (stage) {
    await stage.caption(`${passed ? "PASS" : "FAIL"}: ${checks.filter((c) => c.pass).length}/${checks.length} checks${error ? ` (${error.slice(0, 80)})` : ""}`, 3000);
    video = await stage.close(`${sc.name}-${state.wf ?? "no-run"}-${stamp}`).catch((e) => { log("video not saved:", e.message); return null; });
  }
  try { after = await restoreNormal(sc, state); } catch (e) { after = { ok: false, error: e.message }; }
  const { st, nas, tl, dg } = res;
  saveRow({
    scenario: sc.name, n: SCENARIOS.indexOf(sc) + 1, title: sc.title, claim: sc.claim, mode: sc.mode, wf: state.wf ?? null,
    pass: passed, error, key: res.key ?? null, checks, video, screenshots: stage?.shots ?? [],
    evidence: tl ? {
      output: st?.output ?? null,
      relateAttempts: tl.attempts.map((a) => ({ step: a.step, attempt: a.attempt, status: a.status, pid: a.pid, ledgerHit: a.ledgerHit, note: a.status === "failed" ? a.note : undefined })),
      payout: tl.payout, chaos: tl.chaos.map((x) => ({ kind: x.kind, detail: x.detail, wf: x.wf })),
      nasiko: nas?.available ? { sessionUrl: nas.sessionUrl, totals: nas.totals, byStep: nas.byStep } : { available: false },
      diagrid: dg ? { status: dg.status, steps: dg.steps, events: dg.events, consoleUrl: dg.consoleUrl, error: dg.error } : null,
    } : null,
    startedAt, finishedAt: new Date().toISOString(), liveStateAfter: after,
  });
  if (after?.ok) releaseLease(OWNER);
  else log("NOT releasing the lease: the orchestrator is not back to normal", JSON.stringify(after));
  log(`${passed ? "PASS" : "FAIL"} ${sc.name} ${state.wf ?? ""} -> ${path.relative(process.cwd(), RESULTS)}`);
  process.exitCode = passed ? 0 : 1;
}
