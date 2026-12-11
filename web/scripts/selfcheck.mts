// Self-check for the replayed / re-executed derivation, run on the mock simulator with a virtual clock.
// Run: node scripts/selfcheck.mts
import assert from "node:assert/strict";
import { createSim } from "../lib/mock.ts";
import { derive } from "../lib/derive.ts";

function run(mode: "durable" | "naive", setup?: (s: ReturnType<typeof createSim>) => void) {
  const sim = createSim({ wf: `wf-${mode}`, claimId: "C-1042", mode, autoCrash: !setup, autoApproveMs: 2000, start: 0 });
  setup?.(sim);
  let t = 0;
  while (!sim.finished && t < 300_000) sim.tick((t += 100));
  const s = sim.snapshot(t);
  const d = derive({ attempts: s.attempts, chaos: s.chaos, worker: s.worker, diagrid: s.diagrid, ledger: s.ledger, wf: s.run.wf, runStartedAt: 0, now: t });
  const kinds = (step: string) => d.lanes.find((l) => l.step === step)!.segments.map((x) => x.kind).join(",");
  return { s, d, kinds };
}

{
  const { s, d, kinds } = run("durable");
  assert.equal(d.crashes.length, 1);
  assert.equal(d.crashes[0].inferred, false);
  assert.ok(d.crashes[0].restartAt! > d.crashes[0].at);
  assert.equal(kinds("ingest_claim"), "done,replayed");
  assert.equal(kinds("intake"), "done,replayed");
  assert.equal(kinds("detect_ring"), "done,replayed");
  assert.equal(kinds("investigate"), "interrupted,ledger");
  assert.equal(kinds("settle"), "done");
  assert.equal(kinds("adjuster_gate"), "done,waiting");
  assert.equal(d.totals.savedTokens, 3760 + 12050);
  assert.equal(d.totals.wastedTokens, 0);
  assert.equal(s.payout!.duplicateAttempts, 0);
  assert.ok(d.witnesses.every((w) => !w.mismatch), JSON.stringify(d.witnesses));
  assert.ok(d.finished);
}
{
  const { d, kinds } = run("naive");
  assert.equal(kinds("intake"), "done,duplicate");
  assert.equal(kinds("investigate"), "interrupted,reexec");
  assert.equal(d.totals.savedTokens, 0);
  assert.equal(d.totals.wastedTokens, 3760);
  assert.ok(d.witnesses.find((w) => w.step === "intake")!.mismatch);
}
{
  // Kill during settle: payout is MERGEd, the re-executed settle only bumps duplicateAttempts.
  const { s, kinds } = run("durable", (sim) => sim.killDuring("settle"));
  assert.equal(kinds("settle"), "interrupted,reexec");
  assert.equal(s.payout!.duplicateAttempts, 1);
}
{
  // Injected 429s: failed attempt, then a retry; no crash involved.
  const { d, kinds } = run("durable", (sim) => sim.rateLimit(1));
  assert.equal(d.crashes.length, 0);
  assert.equal(kinds("intake"), "failed,retry");
}
{
  // Missed chaos event: crash inferred from the pid change between attempts.
  const { s } = run("durable");
  const d = derive({ attempts: s.attempts, chaos: [], worker: s.worker, diagrid: s.diagrid, ledger: s.ledger, wf: s.run.wf, runStartedAt: 0, now: 1e6 });
  assert.equal(d.crashes.length, 1);
  assert.equal(d.crashes[0].inferred, true);
  assert.equal(d.lanes.find((l) => l.step === "intake")!.segments.map((x) => x.kind).join(","), "done,replayed");
}
{
  // Kill while parked on the adjuster event: the wait lives in Diagrid, the gate is replayed, payout happens once.
  const sim = createSim({ wf: "wf-wait", claimId: "C-1042", mode: "durable", autoCrash: false, autoApproveMs: 15_000, start: 0 });
  let t = 0;
  let killed = false;
  while (!sim.finished && t < 300_000) {
    sim.tick((t += 100));
    const s = sim.snapshot(t);
    if (!killed && s.attempts.some((a) => a.step === "adjuster_gate" && a.endedAt != null)) {
      sim.kill(t + 1000);
      killed = true;
    }
  }
  const s = sim.snapshot(t);
  const d = derive({ attempts: s.attempts, chaos: s.chaos, worker: s.worker, diagrid: s.diagrid, ledger: s.ledger, wf: "wf-wait", runStartedAt: 0, now: t });
  const kinds = (step: string) => d.lanes.find((l) => l.step === step)!.segments.map((x) => x.kind).join(",");
  assert.equal(kinds("adjuster_gate"), "done,waiting,replayed");
  assert.equal(kinds("investigate"), "done,replayed");
  assert.equal(s.attempts.filter((a) => a.step === "settle").length, 1);
  assert.equal(s.payout!.duplicateAttempts, 0);
}
console.log("selfcheck ok");
