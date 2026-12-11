// Mock mode: a tiny simulator of the orchestrator + graph service, emitting the same records the real
// backends write (StepAttempts, ledger, chaos kill, payout). Used with ?mock=1 or when :7400 is unreachable.
// It is interactive: Kill / 429 / Approve drive it exactly like the real chaos endpoints.
import { STEPS } from "./types.ts";
import type {
  Attempt,
  Baseline,
  CaseGraph,
  ChaosEvent,
  ClaimSummary,
  Decision,
  DiagridState,
  Evidence,
  LedgerEntry,
  Mode,
  Payout,
  Ring,
  WorkerState,
} from "./types.ts";

type Step = (typeof STEPS)[number];
const DUR: Record<Step, number> = {
  ingest_claim: 1500,
  intake: 5200,
  detect_ring: 1800,
  investigate: 9500,
  adjuster_gate: 300, // instant activity; the wait for adjuster_decision happens in Diagrid after it
  settle: 2200,
  notify: 4200,
};
const TOKENS: Partial<Record<Step, [number, number]>> = {
  intake: [3120, 640],
  investigate: [9840, 2210],
  notify: [1450, 380],
};
const DOWNTIME = 6500;
const RATIONALE = "Linked to a 4-claim ring via a shared phone, repair shop and payee account; the damage itself is real. Pay, and refer the ring to SIU.";
const BACKOFF_429 = 900;

export const MOCK_CLAIMS: ClaimSummary[] = [
  { id: "C-1042", amount: 48200, type: "auto collision", status: "open", narrative: "Rear-ended at a light on Mission St; vehicle towed to Apex Auto Body. Claimant reports neck injury.", flagged: true },
  { id: "C-1043", amount: 3150, type: "windshield", status: "open", narrative: "Rock chip spread across windshield on I-280.", flagged: false },
  { id: "C-1044", amount: 126500, type: "property fire", status: "open", narrative: "Kitchen fire spread to second floor; family displaced for six weeks.", flagged: false },
  { id: "C-1045", amount: 22800, type: "auto theft", status: "open", narrative: "Vehicle stolen from driveway overnight; recovered stripped two days later.", flagged: true },
  { id: "C-1046", amount: 7400, type: "water damage", status: "open", narrative: "Burst pipe under bathroom sink flooded the hallway.", flagged: false },
  { id: "C-1047", amount: 15900, type: "auto collision", status: "open", narrative: "Side-swipe in parking garage; other party fled the scene.", flagged: false },
];

type Opts = {
  wf: string;
  claimId: string;
  mode: Mode;
  autoCrash: boolean; // crash once during investigate, like the live demo
  autoApproveMs: number; // auto-approve so an unattended run still finishes
  start: number;
};

export type Sim = ReturnType<typeof createSim>;

export function createSim(o: Opts) {
  let pid = 4412;
  let alive = true;
  let downSince: number | null = null;
  let restartAt = 0;
  let stepIdx = 0;
  let nextStartAt = o.start + 400;
  let finished = false;
  let autoCrashed = false;
  let pending429 = 0;
  let killDuring: string | null = null;
  let decision: { approved: boolean; approver: string } | null = null;
  let waitSince: number | null = null; // Diagrid-side wait_for_external_event, survives worker crashes
  let n = 0;
  type Cur = { a: Attempt; endAt: number; ledgerAt: number | null; payoutAt: number | null; failAt: number | null };
  let cur: Cur | null = null;

  const attempts: Attempt[] = [];
  const ledger = new Map<string, LedgerEntry>();
  const chaos: ChaosEvent[] = [];
  const decisions: Decision[] = [];
  const evidence: Evidence[] = [];
  let payout: Payout | null = null;
  const claim = MOCK_CLAIMS.find((c) => c.id === o.claimId) ?? MOCK_CLAIMS[0];

  function kill(now: number, why: string) {
    if (!alive || finished) return;
    chaos.push({ kind: "kill", detail: `pid ${pid} killed ${why}`, at: now, pid });
    if (o.mode === "naive") waitSince = null; // a naive worker held the wait in memory
    alive = false;
    downSince = now;
    cur = null; // the in-flight attempt is never ended: that is what a kill looks like in Relate
    restartAt = now + DOWNTIME;
  }

  function startStep(now: number) {
    const step = STEPS[stepIdx];
    const key = `${o.wf}:${step}`;
    const a: Attempt = {
      id: `att-${++n}`,
      wf: o.wf,
      step,
      attempt: 1 + attempts.filter((x) => x.step === step).length,
      pid,
      startedAt: now,
      endedAt: null,
      status: "running",
      tokensIn: 0,
      tokensOut: 0,
      ledgerHit: false,
      note: "",
    };
    attempts.push(a);
    const llm = step in TOKENS;
    const hit = o.mode === "durable" && ledger.get(key)?.status === "done";
    cur = {
      a,
      endAt: now + (hit ? 450 : DUR[step]),
      ledgerAt: llm && !hit && o.mode === "durable" ? now + DUR[step] * 0.6 : null,
      payoutAt: step === "settle" ? now + DUR[step] * 0.5 : null,
      failAt: null,
    };
    if (hit) a.note = "ledger hit: result already in Relate";
    if (llm && !hit && pending429 > 0) {
      pending429--;
      cur.failAt = now + 700;
    }
  }

  function endStep(now: number) {
    const c = cur!;
    const step = c.a.step as Step;
    c.a.endedAt = now;
    c.a.status = "ok";
    const hit = o.mode === "durable" && c.ledgerAt == null && ledger.get(`${o.wf}:${step}`)?.status === "done";
    if (hit) {
      c.a.ledgerHit = true;
    } else if (TOKENS[step]) {
      [c.a.tokensIn, c.a.tokensOut] = TOKENS[step]!;
    }
    if (step === "intake" && !evidence.length) {
      evidence.push(
        { id: "ev-1", kind: "red_flag", text: "Injury reported 9 days after incident", step },
        { id: "ev-2", kind: "entity", text: "Repair shop: Apex Auto Body", step },
        { id: "ev-3", kind: "red_flag", text: "Phone shared with 2 prior claimants", step },
      );
    }
    if (step === "adjuster_gate") {
      c.a.note = "waiting for adjuster decision";
      waitSince = now;
    }
    if (step === "settle" && decision) {
      decisions.push({
        id: `dec-${decisions.length + 1}`,
        outcome: decision.approved ? "approved" : "denied-referred",
        rationale: `${decision.approver}: ${RATIONALE}`,
        createdAt: now,
      });
    }
    cur = null;
    stepIdx++;
    nextStartAt = now + 250;
    if (stepIdx >= STEPS.length) finished = true;
  }

  function tick(now: number) {
    if (finished) return;
    if (!alive) {
      if (now < restartAt) return;
      alive = true;
      downSince = null;
      pid = pid === 4412 ? 5120 : pid + 708;
      if (o.mode === "naive") {
        stepIdx = 0; // naive worker has no history: start over, and ask the adjuster again
        decision = null;
        waitSince = null;
      }
      // durable: Diagrid replays completed steps from history (no attempts written), resumes at stepIdx
      nextStartAt = now + 300;
      return;
    }
    if (!cur) {
      const blocked = STEPS[stepIdx] === "settle" && waitSince != null && !decision;
      if (blocked && now >= waitSince! + o.autoApproveMs) decision = { approved: true, approver: "senior.adjuster (auto)" };
      if (now >= nextStartAt && !blocked) startStep(now);
      return;
    }
    const c = cur;
    const step = c.a.step;
    const key = `${o.wf}:${step}`;
    if (c.failAt != null && now >= c.failAt) {
      c.a.endedAt = now;
      c.a.status = "failed";
      c.a.tokensIn = 410; // the prompt was sent before the 429 came back
      c.a.note = "429 Too Many Requests (injected)";
      cur = null;
      nextStartAt = now + BACKOFF_429; // Diagrid activity retry policy
      return;
    }
    if (c.ledgerAt != null && now >= c.ledgerAt && !ledger.has(key)) {
      const t = TOKENS[step as Step]!;
      ledger.set(key, {
        key,
        status: "done",
        resultJson: JSON.stringify(
          step === "investigate"
            ? { tokens: t[0] + t[1], recommendation: "approve", confidence: 0.74, rationale: RATIONALE }
            : { tokens: t[0] + t[1] },
        ),
        owner: `pid-${pid}`,
        createdAt: c.a.startedAt,
        completedAt: now,
      });
    }
    if (c.payoutAt != null && now >= c.payoutAt) {
      c.payoutAt = null;
      if (!decision?.approved) return;
      if (payout) payout.duplicateAttempts++;
      else payout = { claimId: claim.id, amount: claim.amount, approvedBy: decision?.approver ?? "adjuster", createdAt: now, duplicateAttempts: 0 };
    }
    if (killDuring === step && now >= c.a.startedAt + Math.max(DUR[step as Step], 3000) * 0.5) {
      killDuring = null;
      return kill(now, `during ${step}`);
    }
    if (o.autoCrash && !autoCrashed && step === "investigate" && now >= c.a.startedAt + DUR.investigate * 0.72) {
      autoCrashed = true;
      return kill(now, "during investigate");
    }
    if (now >= c.endAt) endStep(now);
  }

  return {
    tick,
    kill: (now: number) => kill(now, "on demand"),
    killDuring: (step: string) => (killDuring = step),
    rateLimit: (count: number) => (pending429 += count),
    decide: (approved: boolean, approver: string) => {
      if (alive && !cur && STEPS[stepIdx] === "settle" && waitSince != null && !decision) decision = { approved, approver };
    },
    snapshot(now: number) {
      const worker: WorkerState = { pid, alive, lastBeat: alive ? now : downSince, downSince };
      const diagrid: DiagridState = {
        status: finished ? "COMPLETED" : "RUNNING",
        currentStep: null, // like the real orchestrator: GET /runs/{wf} returns {status, output} only
        reachable: alive,
        checkedAt: now,
      };
      return {
        run: { wf: o.wf, claimId: claim.id, mode: o.mode, startedAt: o.start },
        claim,
        attempts: attempts.map((a) => ({ ...a })),
        ledger: [...ledger.values()],
        decisions: [...decisions],
        payout: payout ? { ...payout } : null,
        evidence: [...evidence],
        worker,
        diagrid,
        chaos: [...chaos],
        finished,
      };
    },
    get finished() {
      return finished;
    },
  };
}

// Headless run on a virtual clock: the naive-mode baseline the durable run is compared against.
export function recordBaseline(claimId: string, mode: Mode = "naive"): Baseline {
  const start = 0;
  const sim = createSim({ wf: `claim-${claimId}-baseline`, claimId, mode, autoCrash: true, autoApproveMs: 3000, start });
  let t = start;
  while (!sim.finished && t < 600_000) sim.tick((t += 100));
  const s = sim.snapshot(t);
  return { wf: `claim-${claimId}-naive-recorded`, attempts: s.attempts, payout: s.payout, startedAt: start, recorded: true };
}

// The case graph grows as the run writes evidence, a decision and the payout.
export function mockGraph(claimId: string, snap: ReturnType<Sim["snapshot"]> | null): { graph: CaseGraph; ring: Ring | null } {
  const c = MOCK_CLAIMS.find((x) => x.id === claimId) ?? MOCK_CLAIMS[0];
  const N = (id: string, label: string, caption: string, props: Record<string, unknown> = {}) => ({ id, label, caption, props });
  const nodes = [
    N(`claim:${c.id}`, "Claim", c.id, { id: c.id, amount: c.amount }),
    N("person:p1", "Person", "Dana Whitfield"),
    N("phone:415-555-0142", "Phone", "415-555-0142", { number: "415-555-0142" }),
    N("addr:1", "Address", "88 Alder Ct, Daly City", { line: "88 Alder Ct, Daly City" }),
    N("shop:apex", "Shop", "Apex Auto Body", { id: "apex" }),
    N("bank:DE89", "BankAccount", "DE89 •••• 3000", { iban: "DE89370400440532013000" }),
    N("claim:C-0917", "Claim", "C-0917", { id: "C-0917" }),
    N("claim:C-0988", "Claim", "C-0988", { id: "C-0988" }),
    N("claim:C-1011", "Claim", "C-1011", { id: "C-1011" }),
    N("person:p2", "Person", "Rick Lomax"),
    N("person:p3", "Person", "Tara Ng"),
    N("person:p4", "Person", "Joel Brandt"),
    N("addr:2", "Address", "14 Ocean Ave, SF", { line: "14 Ocean Ave, SF" }),
    N("phone:650-555-0199", "Phone", "650-555-0199", { number: "650-555-0199" }),
  ];
  const E = (from: string, to: string, type: string) => ({ id: `${from}>${type}>${to}`, from, to, type });
  const edges = [
    E(`claim:${c.id}`, "person:p1", "FILED_BY"),
    E("person:p1", "phone:415-555-0142", "HAS_PHONE"),
    E("person:p1", "addr:1", "LIVES_AT"),
    E(`claim:${c.id}`, "shop:apex", "REPAIRED_AT"),
    E(`claim:${c.id}`, "bank:DE89", "PAYS_TO"),
    E("claim:C-0917", "person:p2", "FILED_BY"),
    E("person:p2", "phone:415-555-0142", "HAS_PHONE"),
    E("claim:C-0917", "shop:apex", "REPAIRED_AT"),
    E("claim:C-0988", "person:p3", "FILED_BY"),
    E("person:p3", "addr:2", "LIVES_AT"),
    E("claim:C-0988", "bank:DE89", "PAYS_TO"),
    E("claim:C-1011", "person:p4", "FILED_BY"),
    E("person:p4", "phone:415-555-0142", "HAS_PHONE"),
    E("person:p4", "phone:650-555-0199", "HAS_PHONE"),
    E("claim:C-1011", "shop:apex", "REPAIRED_AT"),
  ];
  for (const ev of snap?.evidence ?? []) {
    nodes.push(N(`evidence:${ev.id}`, "Evidence", ev.kind === "red_flag" ? "red flag" : ev.kind, { text: ev.text }));
    edges.push(E(`evidence:${ev.id}`, `claim:${c.id}`, "ABOUT"));
  }
  for (const d of snap?.decisions ?? []) {
    nodes.push(N(`decision:${d.id}`, "Decision", d.outcome.replaceAll("_", " "), { rationale: d.rationale }));
    for (const ev of snap?.evidence ?? []) edges.push(E(`decision:${d.id}`, `evidence:${ev.id}`, "BASED_ON"));
  }
  if (snap?.payout) {
    nodes.push(N(`payout:${c.id}`, "Payout", `$${snap.payout.amount.toLocaleString("en-US")}`, { ...snap.payout }));
    edges.push(E(`payout:${c.id}`, `claim:${c.id}`, "SETTLES"));
  }
  const ringReady = snap?.attempts.some((a) => a.step === "detect_ring" && a.endedAt != null);
  const ring: Ring | null = ringReady
    ? {
        members: [c.id, "C-0917", "C-0988", "C-1011"],
        links: [
          { from: c.id, to: "C-0917", via: "415-555-0142", kind: "shared phone" },
          { from: c.id, to: "C-1011", via: "415-555-0142", kind: "shared phone" },
          { from: c.id, to: "C-0917", via: "apex", kind: "same repair shop" },
          { from: c.id, to: "C-0988", via: "DE89370400440532013000", kind: "same payee account" },
        ],
        score: 0.87,
        explanation: "4 claims in 14 months share a phone, a repair shop and a payee account.",
      }
    : null;
  return { graph: { nodes, edges }, ring };
}
