// Self-check for the replayed / re-executed / ledger derivation, run on the mock simulator with a virtual clock.
// Run: npm run selfcheck
import assert from "node:assert/strict";
import { createSim } from "../lib/mock.ts";
import { derive } from "../lib/derive.ts";

type Setup = (s: ReturnType<typeof createSim>) => void;
function run(mode: "durable" | "naive", setup?: Setup, autoApprove = false) {
  const sim = createSim({ wf: `wf-${mode}`, claimId: "C-1042", mode, autoCrash: !setup, autoApproveMs: 2000, autoApprove, start: 0 });
  setup?.(sim);
  let t = 0;
  while (!sim.finished && t < 300_000) sim.tick((t += 100));
  const s = sim.snapshot(t);
  const d = derive({ ...s, wf: s.run.wf, runStartedAt: 0, now: t });
  const kinds = (step: string) => d.lanes.find((l) => l.step === step)!.segments.map((x) => x.kind).join(",");
  const w = (step: string) => d.witnesses.find((x) => x.step === step)!;
  return { s, d, kinds, w };
}

{
  // Durable: killed mid-investigate while the agent turn is still running; the turn finishes anyway, the
  // re-executed step gets a ledger hit, Nasiko shows ONE investigator turn for two Relate attempts.
  const { s, d, kinds, w } = run("durable");
  assert.equal(d.crashes.length, 1);
  assert.equal(d.crashes[0].inferred, false);
  assert.ok(d.crashes[0].restartAt! > d.crashes[0].at);
  assert.equal(kinds("ingest_claim"), "done,replayed");
  assert.equal(kinds("intake"), "done,replayed");
  assert.equal(kinds("detect_ring"), "done,replayed");
  assert.equal(kinds("investigate"), "interrupted,ledger");
  assert.equal(kinds("adjuster_gate"), "done,waiting");
  assert.equal(w("investigate").relateAttempts, 2);
  assert.equal(w("investigate").nasikoTurns, 1);
  assert.equal(w("investigate").proof, true);
  assert.equal(d.totals.source, "nasiko");
  assert.equal(d.totals.savedTokens, 31_778);
  assert.deepEqual(d.totals.savedSteps, ["investigate"]);
  assert.equal(d.totals.wastedTokens, 0);
  assert.equal(d.totals.investigateTurns, 1);
  assert.equal(s.payout, null); // auto decision is deny, like the real CLM-1017 run
  assert.ok(d.witnesses.every((x) => !x.mismatch), JSON.stringify(d.witnesses));
  assert.ok(d.finished);
}
{
  // Naive = no ledger (plain at-least-once): Diagrid still replays steps 1-3, the in-flight step runs twice.
  const { d, kinds, w } = run("naive");
  assert.equal(kinds("intake"), "done,replayed");
  assert.equal(kinds("investigate"), "interrupted,reexec");
  assert.equal(w("investigate").nasikoTurns, 2);
  assert.ok(w("investigate").mismatch);
  assert.equal(d.totals.savedTokens, 0);
  assert.equal(d.totals.wastedTokens, 31_778);
  assert.equal(d.totals.investigateTurns, 2);
}
{
  // Kill during settle: payout is MERGEd, the re-executed settle only bumps duplicateAttempts.
  const { s, kinds } = run("durable", (sim) => sim.killDuring("settle"), true);
  assert.equal(kinds("settle"), "interrupted,reexec");
  assert.equal(s.payout!.duplicateAttempts, 1);
}
{
  // Injected 429: failed attempt (no Nasiko turn), then a retry; no crash involved.
  const { d, kinds, w } = run("durable", (sim) => sim.rateLimit(1));
  assert.equal(d.crashes.length, 0);
  assert.equal(kinds("intake"), "failed,retry");
  assert.equal(w("intake").nasikoTurns, 1);
}
{
  // Missed chaos event: crash inferred from the pid change between attempts.
  const { s } = run("durable");
  const d = derive({ ...s, chaos: [], wf: s.run.wf, runStartedAt: 0, now: 1e6 });
  assert.equal(d.crashes.length, 1);
  assert.equal(d.crashes[0].inferred, true);
  assert.equal(d.lanes.find((l) => l.step === "intake")!.segments.map((x) => x.kind).join(","), "done,replayed");
}
{
  // Without Nasiko the figures fall back to Relate attempts.
  const { s } = run("durable");
  const d = derive({ ...s, nasiko: null, wf: s.run.wf, runStartedAt: 0, now: 1e6 });
  assert.equal(d.totals.source, "relate");
  assert.equal(d.totals.tokens, 2881 + 4500);
}
{
  // Kill while parked on the adjuster event: the wait lives in Diagrid, the gate is replayed, payout happens once.
  const sim = createSim({ wf: "wf-wait", claimId: "C-1042", mode: "durable", autoCrash: false, autoApproveMs: 15_000, autoApprove: true, start: 0 });
  let t = 0;
  let killed = false;
  while (!sim.finished && t < 300_000) {
    sim.tick((t += 100));
    if (!killed && sim.snapshot(t).attempts.some((a) => a.step === "adjuster_gate" && a.endedAt != null)) {
      sim.kill(t + 1000);
      killed = true;
    }
  }
  const s = sim.snapshot(t);
  const d = derive({ ...s, wf: "wf-wait", runStartedAt: 0, now: t });
  const kinds = (step: string) => d.lanes.find((l) => l.step === step)!.segments.map((x) => x.kind).join(",");
  assert.equal(kinds("adjuster_gate"), "done,waiting,replayed");
  assert.equal(kinds("investigate"), "done,replayed");
  assert.equal(s.attempts.filter((a) => a.step === "settle").length, 1);
  assert.equal(s.payout!.duplicateAttempts, 0);
}
console.log("selfcheck ok");
