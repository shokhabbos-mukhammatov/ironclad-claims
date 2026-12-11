// Recorded end-to-end demo of Ironclad Claims against the REAL system (Diagrid, Nasiko, Relate, UI).
// Drives the Recovery Theater like a presenter: start an investigation, arm a crash during the
// investigation, restart the killed worker, decide as the adjuster, then show the evidence panels.
// Output: e2e/output/<name>.webm (video) + PNG screenshots. Captions are overlaid for the viewer.
//
// node demo.mjs [--mode=durable|naive] [--claim=CLM-1017] [--decision=deny|approve]
//               [--reset] [--headed] [--video=false] [--width=1920 --height=1080]
import { args, UI, GRAPH, ORCH, stamp, log, api, until, attempts, restartWorker, openStage } from "./lib.mjs";

const CLAIM = args.claim ?? "CLM-1017";
const MODE = args.mode ?? "durable";
const DECISION = args.decision ?? "deny";

// ---------------------------------------------------------------- preflight
await api("GET", `${GRAPH}/health`);
await api("GET", `${ORCH}/health`);
if (args.reset === "true") {
  await api("POST", `${GRAPH}/admin/seed?reset=true&resolve=false`);
  await api("POST", `${GRAPH}/runs`, { wf: "claim-CLM-1017-n1", claimId: "CLM-1017", mode: "naive" });
  log("demo data reset (identities unresolved, naive baseline re-registered)");
}

const stage = await openStage({ W: Number(args.width ?? 1920), H: Number(args.height ?? 1080), headed: args.headed === "true", video: args.video !== "false" });
const { page, caption, shot, showSection, scrollTop } = stage;

let wf = "?";
try {
  // 1. What we built
  await page.goto(UI, { waitUntil: "networkidle" });
  await caption("Ironclad Claims: CrewAI agents in Nasiko investigate insurance claims, orchestrated by a durable Diagrid workflow, with Relate as the case graph.", 5000);

  // 2. Start the investigation
  wf = await stage.startRun(CLAIM, MODE);

  // 3. Arm the crash for the investigation step
  await stage.glide(page.getByRole("button", { name: "Kill the worker during the investigation step" }));
  await caption(`Run ${wf}${MODE === "naive" ? " (naive: no ledger)" : ""}. A real crash is armed: the worker will be killed in the middle of the investigation.`, 4000);

  // 4. Identity resolution reveals the ring
  await until("detect_ring done", async () => (await attempts(wf)).some((a) => a.step === "detect_ring" && a.status === "done"), 120000);
  const ring = await api("POST", `${GRAPH}/claims/${CLAIM}/ring`);
  await showSection("Case graph");
  await caption(`Relate identity resolution: exact match finds ${ring.unresolvedMembers?.length ?? "?"} claims (score ${ring.unresolvedScore}); resolved, it is a ${ring.members.length}-claim ring (score ${ring.score}, $${ring.totalAmount?.toLocaleString?.() ?? ring.totalAmount}).`, 6000);
  await shot("1-ring");
  await scrollTop();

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
  await caption(DECISION === "approve" ? "The adjuster approves: the decision arrives as a durable workflow event." : "Fraud ring confirmed: the adjuster denies. The decision arrives as a durable workflow event.");
  await stage.decide(DECISION === "approve");

  // 9. Done: the evidence
  await until("workflow completed", async () => (await api("GET", `${ORCH}/runs/${wf}`)).status === "COMPLETED", 180000);
  const nas = await until("Nasiko record", async () => { const n = await api("GET", `${GRAPH}/runs/${wf}/nasiko`); return n.available && n.totals.turns ? n : null; }, 30000);
  const inv = nas.byStep?.investigate ?? { turns: 0, tokens: 0 };
  await scrollTop();
  await caption(`Completed. Nasiko recorded ${inv.turns} investigator turn${inv.turns === 1 ? "" : "s"} (${inv.tokens.toLocaleString()} tokens); whole run ${nas.totals.tokens.toLocaleString()} tokens, $${nas.totals.costUsd}.`, 6000);
  await shot("4-done-top");
  await showSection("three-witness receipt");
  await caption("Three independent records: Diagrid run history, Nasiko's own turn accounting, Relate's attempts and ledger.", 7000);
  await shot("5-receipt");
  await showSection("cost ledger");
  await caption(MODE === "durable" ? "Same crash without the ledger: the investigation is paid twice. With it: once." : "Without the ledger the interrupted investigation is paid twice.", 6000);
  await shot("6-cost");
  await scrollTop();
  await caption("At-least-once infrastructure, effectively-once outcomes: no claim lost, no LLM work paid twice, no payout made twice.", 6000);
  log("RESULT", JSON.stringify({ wf, mode: MODE, investigateTurns: inv.turns, investigateTokens: inv.tokens, totalTokens: nas.totals.tokens, costUsd: nas.totals.costUsd, ledgerHit: done2.ledgerHit }));
} catch (e) {
  log("FAILED:", e.message);
  await shot("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  await stage.close(`ironclad-${MODE}-${wf}-${stamp}`);
}
