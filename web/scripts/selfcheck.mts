// Self-check for the replayed / re-executed / ledger derivation, run on the mock simulator with a virtual clock.
// Run: npm run selfcheck
import assert from "node:assert/strict";
import { createSim } from "../lib/mock.ts";
import { derive } from "../lib/derive.ts";
import { MOCK_RING, createSweepSim, deriveSweep, normSweep } from "../lib/sweep.ts";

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
{
  // Ring sweep (mock): 5 children on one worker, one kill mid-fan-out, every child resumes, ONE referral.
  const RING = ["CLM-1017", "CLM-1013", "CLM-1004", "CLM-1009", "CLM-1022"];
  const sim = createSweepSim({ wf: "sweep-CLM-1017-t1", claimId: "CLM-1017", start: 0 });
  let t = 0;
  let mid: ReturnType<typeof deriveSweep> | null = null;
  while (!sim.finished && t < 600_000) {
    sim.tick((t += 100));
    const s = sim.snapshot(t);
    if (!mid && !s.worker.alive) mid = deriveSweep({ ...s, now: t }); // first moment the worker is dead
  }
  const s = sim.snapshot(t);
  const v = deriveSweep({ ...s, now: t, amounts: MOCK_RING });
  const kinds = (c: (typeof v.children)[number], step: string) => c.d.lanes.find((l) => l.step === step)!.segments.map((x) => x.kind).join(",");
  assert.ok(sim.finished && v.finished);
  assert.deepEqual(v.children.map((c) => c.claimId), RING);
  assert.ok(v.children.every((c) => c.status === "done"), v.children.map((c) => c.status).join());
  assert.equal(v.crashes.length, 1);
  assert.equal(v.crashes[0].inferred, false);
  assert.ok(v.crashes[0].restartAt! > v.crashes[0].at);
  assert.ok(v.children.every((c) => c.d.crashes.length === 1 && c.d.crashes[0].at === v.crashes[0].at), "one shared crash");
  assert.deepEqual(v.crashes[0].inFlight, RING);
  assert.deepEqual(v.crashes[0].resumed, RING);
  assert.equal(v.children.filter((c) => kinds(c, "investigate") === "interrupted,ledger").length, 4);
  // The first child was already settling: Diagrid replays its investigate, the in-flight settle re-executes.
  assert.equal(kinds(v.children[0], "investigate"), "done,replayed");
  assert.equal(kinds(v.children[0], "settle"), "interrupted,reexec");
  assert.ok(v.children.every((c) => c.recommendation === "deny-refer"));
  assert.ok(mid && mid.children.every((c) => c.status === "interrupted"), "every in-flight child shows interrupted");
  assert.equal(mid!.parent[1].kind, "waiting"); // the parent's wait on its children lives in Diagrid
  // Referral filed exactly once; the retried file_referral only bumped duplicateAttempts (MERGE).
  assert.ok(s.sweep.referral);
  assert.deepEqual(s.sweep.referral!.claims, RING);
  assert.equal(s.sweep.referral!.duplicateAttempts, 1);
  assert.equal(v.parent.filter((p) => p.step === "file_referral").length, 1);
  assert.deepEqual(v.parent.map((p) => p.kind), ["done", "done", "done"]);
  // Summary counts match the children.
  const hits = s.kids.flatMap((k) => k.attempts).filter((a) => a.ledgerHit).length;
  assert.deepEqual(v.summary, {
    done: 5,
    total: 5,
    ledgerHits: hits,
    crashesSurvived: 1,
    tokens: s.kids.reduce((n, k) => n + k.nasiko!.totals.tokens, 0),
    tokenSource: "nasiko",
  });
  assert.ok(hits >= 3);
  assert.equal(v.children[0].amount, 48_500);
  assert.ok(v.worker.some((w) => !w.alive) && v.worker[v.worker.length - 1].alive);

  // normSweep: the proposed API shape (ISO times, chaos detail as JSON text), a flat variant, and an empty body.
  const n = normSweep(
    {
      sweep: { wf: "sweep-CLM-1017-r1", claimId: "CLM-1017", startedAt: "2026-12-11T19:00:00" },
      members: RING,
      children: RING.map((c) => ({ wf: `claim-${c}-r1`, claimId: c })),
      referral: { id: "SIU-1", wf: "sweep-CLM-1017-r1", claims: RING, createdAt: 1797018300000, duplicateAttempts: "1" },
      chaos: [{ kind: "kill", detail: '{"pid": 30936, "duringStep": "investigate"}', wf: "claim-CLM-1013-r1", ts: 1797018284841 }],
    },
    "sweep-CLM-1017-r1",
  );
  assert.equal(n.startedAt, Date.parse("2026-12-11T19:00:00Z"));
  assert.equal(n.children[1].wf, "claim-CLM-1013-r1");
  assert.equal(n.referral!.duplicateAttempts, 1);
  assert.equal(n.chaos[0].pid, 30936);
  const flat = normSweep({ claimId: "CLM-1017", children: ["claim-CLM-1004-r1"], referral: null }, "sweep-CLM-1017-r1");
  assert.deepEqual(flat.members, ["CLM-1004"]);
  assert.equal(flat.referral, null);
  const empty = normSweep(null, "sweep-CLM-1017-x1");
  assert.equal(empty.claimId, "CLM-1017");
  assert.deepEqual([empty.members, empty.children, empty.chaos, empty.referral], [[], [], [], null]);
  // The graph service's in-progress variant: `parent` wrapper, child wf "<sweep>:<claim>", referral keyed by ringKey,
  // children that stop after investigate (no notify) but report status "done" themselves.
  const B = 1797018000000; // epoch ms, like the graph service writes
  const real = normSweep(
    {
      parent: { wf: "sweep-CLM-1017-r2", claimId: "CLM-1017", startedAt: B + 1000, members: RING, ringKey: "ring:x" },
      children: RING.map((c) => ({ wf: `sweep-CLM-1017-r2:${c}`, claimId: c, status: "done", recommendation: "deny_refer" })),
      referral: { ringKey: "ring:x", members: RING, createdAt: B + 9000, duplicateAttempts: 0 },
      chaos: [],
    },
    "sweep-CLM-1017-r2",
  );
  assert.deepEqual([real.members, real.referral!.id, real.referral!.claims, real.children[0].claimId], [RING, "ring:x", RING, "CLM-1017"]);
  const att = (wf: string, step: string, s: number, e: number) => ({ id: `${wf}:${step}`, wf, step, attempt: 1, pid: 1, startedAt: s, endedAt: e, status: "done", tokensIn: 0, tokensOut: 0, ledgerHit: false, note: "" });
  const rk = real.children.map((c) => ({ wf: c.wf, claimId: c.claimId, run: null, attempts: [att(c.wf, "ingest_claim", B + 2000, B + 2500), att(c.wf, "investigate", B + 2600, B + 8000), att(c.wf, "record_recommendation", B + 8200, B + 8500)], ledger: [], chaos: [], nasiko: null }));
  const rv = deriveSweep({ sweep: real, kids: rk, worker: null, now: B + 20_000 });
  assert.ok(rv.children.every((c) => c.status === "done" && c.recommendation === "deny_refer"));
  assert.ok(rv.finished && rv.tEnd === B + 9000);
  assert.deepEqual(rv.parent.map((p) => [p.step, p.kind]), [["fan_out", "done"], ["await_children", "done"], ["file_referral", "done"]]);
  assert.equal(rv.parent[1].end, B + 8500); // children end on record_recommendation, not on a drawn step
  // A sweep with no children yet derives without throwing: every member queued, the parent still fanning out.
  const q = deriveSweep({ sweep: { ...n, children: [], referral: null, chaos: [] }, kids: [], worker: null, now: 1797018300000 });
  assert.ok(q.children.every((c) => c.status === "queued") && q.parent[0].kind === "running");
}
console.log("selfcheck ok");
