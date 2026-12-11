// Mock mode: a tiny simulator of the orchestrator + graph service + Nasiko, emitting the same records the real
// backends write (StepAttempts, ledger, chaos kill, payout, Nasiko turns). Used with ?mock=1 or when :7400 is
// unreachable. It is interactive: Kill / 429 / Approve drive it exactly like the real chaos endpoints.
//
// Semantics match the real system: agents run in their own service, so an agent turn that was in flight when the
// worker died still finishes (Nasiko records it). Both modes resume through Diagrid, which replays finished
// steps. Durable mode has the Relate ledger, so the re-executed step reuses that finished turn. Naive mode
// (no ledger, plain at-least-once) pays for a second turn.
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
  NasikoRun,
  Payout,
  Ring,
  WorkerState,
} from "./types.ts";

type Step = (typeof STEPS)[number];
const DUR: Record<Step, number> = {
  ingest_claim: 1500,
  intake: 5200,
  detect_ring: 3200, // identity resolution lands in here
  investigate: 9500,
  adjuster_gate: 300, // instant activity; the wait for adjuster_decision happens in Diagrid after it
  settle: 2200,
  notify: 4200,
};
// Sized like the real CLM-1017 run in Nasiko (intake 2,881 · investigator 31,778 · communicator 4,500).
const TOKENS: Partial<Record<Step, [number, number]>> = {
  intake: [2012, 869],
  investigate: [24100, 7678],
  notify: [2972, 1528],
};
const ROLE: Record<string, string> = { intake: "intake", investigate: "investigator", notify: "communicator" };
const USD_PER_TOKEN = 5.1e-6;
const AGENT_SHARE = 0.6; // the agent's turn returns 60% into the step; the worker then writes evidence etc.
const DOWNTIME = 6500;
const BACKOFF_429 = 900;
const RATIONALE =
  "Linked to a 4-claim ring via a payee account, a phone and a repair shop spelled differently on each claim. Hold the payment and refer the ring to SIU.";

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
  autoApproveMs: number; // auto-decide so an unattended run still finishes
  autoApprove?: boolean; // the auto decision; default deny, matching the investigator's recommendation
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
  let resolvedAt: number | null = null; // identity resolution (SAME_AS) lands during detect_ring
  let ringFrom: number | null = null;
  let n = 0;
  type Cur = { a: Attempt; endAt: number; payoutAt: number | null; failAt: number | null; hit: boolean };
  let cur: Cur | null = null;
  // Agent turns run in the agent service, not the worker: they finish even if the worker is killed.
  const agents: { step: Step; doneAt: number; startedAt: number }[] = [];

  const attempts: Attempt[] = [];
  const ledger = new Map<string, LedgerEntry>();
  const chaos: ChaosEvent[] = [];
  const decisions: Decision[] = [];
  const evidence: Evidence[] = [];
  const turns: NasikoRun["turns"] = [];
  let payout: Payout | null = null;
  const claim = MOCK_CLAIMS.find((c) => c.id === o.claimId) ?? MOCK_CLAIMS[0];

  function kill(now: number, why: string) {
    if (!alive || finished) return;
    chaos.push({ kind: "kill", detail: `pid ${pid} killed ${why}`, at: now, pid });
    alive = false;
    downSince = now;
    cur = null; // the in-flight attempt is never ended: that is what a kill looks like in Relate
    restartAt = now + DOWNTIME;
  }

  function finishAgents(now: number) {
    for (const g of agents.filter((x) => x.doneAt <= now)) {
      agents.splice(agents.indexOf(g), 1);
      const [tin, tout] = TOKENS[g.step]!;
      turns.push({ step: g.step, role: ROLE[g.step], tokens: tin + tout, costUsd: (tin + tout) * USD_PER_TOKEN, calls: 1, turnStart: g.startedAt });
      const key = `${o.wf}:${g.step}`;
      if (o.mode === "durable" && !ledger.has(key))
        ledger.set(key, {
          key,
          status: "done",
          resultJson: JSON.stringify(
            g.step === "investigate"
              ? { tokens: tin + tout, recommendation: "deny_refer", confidence: 0.91, rationale: RATIONALE }
              : { tokens: tin + tout },
          ),
          owner: `agent:${ROLE[g.step]}`,
          createdAt: g.startedAt,
          completedAt: g.doneAt,
        });
    }
  }

  function startStep(now: number) {
    const step = STEPS[stepIdx];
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
    // Durable: the ledger already has the result, or the crashed worker's agent turn is still finishing it.
    const inFlight = agents.find((g) => g.step === step);
    const hit = o.mode === "durable" && llm && (ledger.get(`${o.wf}:${step}`)?.status === "done" || !!inFlight);
    cur = {
      a,
      endAt: hit ? Math.max(now + 450, (inFlight?.doneAt ?? 0) + 300) : now + DUR[step],
      payoutAt: step === "settle" ? now + DUR[step] * 0.5 : null,
      failAt: null,
      hit,
    };
    if (hit) a.note = "ledger hit: result already in Relate";
    else if (llm && pending429 > 0) {
      pending429--;
      cur.failAt = now + 700; // the router rejects the call: no turn is recorded
    } else if (llm) agents.push({ step, doneAt: now + DUR[step] * AGENT_SHARE, startedAt: now });
  }

  function endStep(now: number) {
    const c = cur!;
    const step = c.a.step as Step;
    c.a.endedAt = now;
    c.a.status = "done";
    if (c.hit) c.a.ledgerHit = true;
    else if (TOKENS[step]) [c.a.tokensIn, c.a.tokensOut] = TOKENS[step]!;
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
    finishAgents(now);
    if (!alive) {
      if (now < restartAt) return;
      alive = true;
      downSince = null;
      pid = pid === 4412 ? 5120 : pid + 708;
      // Both modes: Diagrid replays completed steps from history (no attempts written) and resumes at stepIdx.
      nextStartAt = now + 300;
      return;
    }
    if (!cur) {
      const blocked = STEPS[stepIdx] === "settle" && waitSince != null && !decision;
      if (blocked && now >= waitSince! + o.autoApproveMs) decision = { approved: !!o.autoApprove, approver: "senior.adjuster (auto)" };
      if (now >= nextStartAt && !blocked) startStep(now);
      return;
    }
    const c = cur;
    const step = c.a.step;
    if (step === "detect_ring") {
      ringFrom ??= c.a.startedAt;
      if (resolvedAt == null && now >= c.a.startedAt + DUR.detect_ring * 0.55) resolvedAt = now;
    }
    if (c.failAt != null && now >= c.failAt) {
      c.a.endedAt = now;
      c.a.status = "failed";
      c.a.note = "429 Too Many Requests (injected)";
      cur = null;
      nextStartAt = now + BACKOFF_429; // Diagrid activity retry policy
      return;
    }
    if (c.payoutAt != null && now >= c.payoutAt) {
      c.payoutAt = null;
      if (decision?.approved) {
        if (payout) payout.duplicateAttempts++;
        else payout = { claimId: claim.id, amount: claim.amount, approvedBy: decision.approver, createdAt: now, duplicateAttempts: 0 };
      }
    }
    if (killDuring === step && now >= c.a.startedAt + Math.max(DUR[step as Step], 3000) * 0.5) {
      killDuring = null;
      return kill(now, `during ${step}`);
    }
    if (o.autoCrash && !autoCrashed && step === "investigate" && now >= c.a.startedAt + DUR.investigate * 0.45) {
      autoCrashed = true; // like the real run: killed ~8 s in, while the investigator's turn is still running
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
        nasiko: nasikoOf(turns),
        resolvedAt,
        ringFrom,
        finished,
      };
    },
    get finished() {
      return finished;
    },
  };
}

function nasikoOf(turns: NasikoRun["turns"]): NasikoRun {
  const byStep: NasikoRun["byStep"] = {};
  for (const t of turns) {
    const b = (byStep[t.step] ??= { turns: 0, tokens: 0, costUsd: 0 });
    b.turns++;
    b.tokens += t.tokens;
    b.costUsd += t.costUsd;
  }
  const totals = { turns: turns.length, tokens: turns.reduce((n, t) => n + t.tokens, 0), costUsd: turns.reduce((n, t) => n + t.costUsd, 0) };
  return { available: true, sessionUrl: null, turns: turns.map((t) => ({ ...t })), byStep, totals };
}

// Headless run on a virtual clock: the comparison run (the other mode, same crash) for the cost ledger.
export function recordBaseline(claimId: string, mode: Mode = "naive"): Baseline {
  const start = 0;
  const sim = createSim({ wf: `claim-${claimId}-baseline`, claimId, mode, autoCrash: true, autoApproveMs: 3000, start });
  let t = start;
  while (!sim.finished && t < 600_000) sim.tick((t += 100));
  const s = sim.snapshot(t);
  return { wf: `claim-${claimId}-${mode}-recorded`, attempts: s.attempts, payout: s.payout, startedAt: start, recorded: true, nasiko: s.nasiko };
}

// The case graph grows as the run writes evidence, a decision and the payout. Before identity resolution only
// C-0917 is reachable (exact phone + shop); SAME_AS edges then pull in C-0988 and C-1011 through other spellings.
export function mockGraph(claimId: string, snap: ReturnType<Sim["snapshot"]> | null): { graph: CaseGraph; ring: Ring | null } {
  const c = MOCK_CLAIMS.find((x) => x.id === claimId) ?? MOCK_CLAIMS[0];
  const resolved = snap?.resolvedAt != null;
  const N = (id: string, label: string, caption: string, props: Record<string, unknown> = {}) => ({ id, label, caption, props });
  const E = (from: string, to: string, type: string, props: Record<string, unknown> = {}) => ({ id: `${from}>${type}>${to}`, from, to, type, props });
  const nodes = [
    N(`claim:${c.id}`, "Claim", c.id, { id: c.id, amount: c.amount }),
    N("person:p1", "Person", "Dana Whitfield", { name: "Dana Whitfield" }),
    N("phone:415-555-0142", "Phone", "415-555-0142", { number: "415-555-0142" }),
    N("addr:1", "Address", "88 Alder Ct, Daly City", { line: "88 Alder Ct, Daly City" }),
    N("shop:apex", "Shop", "Apex Auto Body", { name: "Apex Auto Body" }),
    N("bank:DE89", "BankAccount", "DE89 3704 0044 0532 0130 00", { iban: "DE89 3704 0044 0532 0130 00" }),
    N("claim:C-0917", "Claim", "C-0917", { id: "C-0917" }),
    N("person:p2", "Person", "Rick Lomax", { name: "Rick Lomax" }),
  ];
  const edges = [
    E(`claim:${c.id}`, "person:p1", "FILED_BY"),
    E("person:p1", "phone:415-555-0142", "HAS_PHONE"),
    E("person:p1", "addr:1", "LIVES_AT"),
    E(`claim:${c.id}`, "shop:apex", "REPAIRED_AT"),
    E(`claim:${c.id}`, "bank:DE89", "PAYS_TO"),
    E("claim:C-0917", "person:p2", "FILED_BY"),
    E("person:p2", "phone:415-555-0142", "HAS_PHONE"),
    E("claim:C-0917", "shop:apex", "REPAIRED_AT"),
  ];
  if (resolved) {
    nodes.push(
      N("claim:C-0988", "Claim", "C-0988", { id: "C-0988" }),
      N("person:p3", "Person", "Tara Ng", { name: "Tara Ng" }),
      N("bank:DE89b", "BankAccount", "DE89370400440532013000", { iban: "DE89370400440532013000" }),
      N("claim:C-1011", "Claim", "C-1011", { id: "C-1011" }),
      N("person:p4", "Person", "Joel Brandt", { name: "Joel Brandt" }),
      N("phone:4155550142", "Phone", "(415) 555-0142", { number: "(415) 555-0142" }),
      N("shop:apex2", "Shop", "APEX AUTOBODY", { name: "APEX AUTOBODY" }),
    );
    const same = (method: string) => ({ method, confidence: 0.99 });
    edges.push(
      E("claim:C-0988", "person:p3", "FILED_BY"),
      E("claim:C-0988", "bank:DE89b", "PAYS_TO"),
      E("bank:DE89", "bank:DE89b", "SAME_AS", same("iban-normalized")),
      E("claim:C-1011", "person:p4", "FILED_BY"),
      E("person:p4", "phone:4155550142", "HAS_PHONE"),
      E("phone:415-555-0142", "phone:4155550142", "SAME_AS", same("phone-e164")),
      E("claim:C-1011", "shop:apex2", "REPAIRED_AT"),
      E("shop:apex", "shop:apex2", "SAME_AS", same("name-normalized")),
    );
  }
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
  const exact = [c.id, "C-0917"];
  const ring: Ring | null =
    snap?.ringFrom != null
      ? {
          members: resolved ? [c.id, "C-0917", "C-0988", "C-1011"] : exact,
          links: [
            { from: c.id, to: "C-0917", via: "415-555-0142", kind: "phone", resolved: false, resolvedVia: null },
            { from: c.id, to: "C-0917", via: "Apex Auto Body", kind: "shop", resolved: false, resolvedVia: null },
            ...(resolved
              ? [
                  { from: c.id, to: "C-0988", via: "DE89 3704 0044 0532 0130 00", kind: "bank", resolved: true, resolvedVia: "DE89370400440532013000" },
                  { from: c.id, to: "C-1011", via: "415-555-0142", kind: "phone", resolved: true, resolvedVia: "(415) 555-0142" },
                  { from: c.id, to: "C-1011", via: "Apex Auto Body", kind: "shop", resolved: true, resolvedVia: "APEX AUTOBODY" },
                ]
              : []),
          ],
          score: resolved ? 0.93 : 0.17,
          explanation: resolved
            ? "After identity resolution, 4 claims share a payee account, a phone and a repair shop under different spellings."
            : "Exact matching finds one other claim sharing a phone and a repair shop.",
          unresolvedScore: 0.17,
          unresolvedMembers: exact,
          variants: ["415-555-0142", "Apex Auto Body", ...(resolved ? ["DE89 3704 0044 0532 0130 00", "DE89370400440532013000", "(415) 555-0142", "APEX AUTOBODY"] : [])],
        }
      : null;
  return { graph: { nodes, edges }, ring };
}
