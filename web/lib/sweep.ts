// Ring sweep: a parent Diagrid workflow fans out one child claim workflow per ring member, survives a worker crash
// mid-fan-out and files ONE SIU referral. Pure on purpose (no React, no path aliases) so scripts/selfcheck.mts can
// import it: the sweep API normalizer, the mock simulator and the derivation. The React hook is lib/use-sweep.ts.
import { GRAPH, claimFromWf, getJson, normChaos, toMs } from "./api.ts";
import { derive, deriveCrashes } from "./derive.ts";
import type { Crash, Derived, Segment, SegKind, WorkerSeg } from "./derive.ts";
import { createSim } from "./mock.ts";
import type { Attempt, ChaosEvent, LedgerEntry, NasikoRun, Run, WorkerState } from "./types.ts";

/** status/recommendation: the graph service's own per-child summary, when it sends one. */
export type SweepChild = { wf: string; claimId: string; status?: string | null; recommendation?: string | null };
// status: open | confirmed | dismissed | escalated (the ring adjuster decision), when the graph service sends it.
export type Referral = { id: string; wf: string; claims: string[]; createdAt: number | null; duplicateAttempts: number; status?: string | null };
export type Sweep = {
  wf: string;
  claimId: string;
  startedAt: number | null;
  currentStep: string | null; // parent step from Relate; "adjuster_gate" = waiting for the ring decision
  members: string[];
  children: SweepChild[];
  referral: Referral | null;
  chaos: ChaosEvent[];
};
/** One child workflow as the graph service records it: a normal Run (GET /runs/{childWf}/timeline + /nasiko). */
export type SweepKid = {
  wf: string;
  claimId: string;
  run: Run | null;
  attempts: Attempt[];
  ledger: LedgerEntry[];
  chaos: ChaosEvent[];
  nasiko: NasikoRun | null;
};

/** wf = sweep-<claimId>-<runId>; claim ids may contain dashes. */
export const sweepClaim = (wf: string) => wf.match(/^sweep-(.+)-[^-]+$/)?.[1] ?? null;

type Raw = Record<string, unknown>;
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
const obj = (v: unknown): Raw => (v && typeof v === "object" ? (v as Raw) : {});
const idOf = (v: unknown) => String(typeof v === "object" && v ? ((v as Raw).claimId ?? (v as Raw).id ?? "") : (v ?? ""));

/**
 * The ONLY parser of GET :7400/sweeps/{wf}. Built against the graph service's sweep response:
 *   {sweep: {wf, claimId, startedAt}, members: [claimId], children: [{wf, claimId}],
 *    referral: {id, wf, claims: [claimId], createdAt, duplicateAttempts} | null, chaos: [{kind, detail, wf, ts}]}
 * Also reads the graph service's in-progress variant: {parent: {wf, claimId, startedAt, members, ringKey},
 * children: [{wf: "<sweepWf>:<claimId>", claimId, status, recommendation}], referral: {ringKey, members, ...}}.
 * Tolerates a flat object, children as bare wf strings, members/claims as claim objects, any timestamp format and
 * missing fields. If the real API changes again, adapt this one function.
 */
export function normSweep(raw: unknown, wf: string): Sweep {
  const r = obj(raw);
  const s = obj(r.sweep ?? r.parent);
  const children = list(r.children ?? s.children)
    .map((c) => {
      const o = obj(c);
      const cwf = String(typeof c === "string" ? c : (o.wf ?? o.instanceId ?? o.id ?? ""));
      const claimId = String(o.claimId ?? claimFromWf(cwf) ?? cwf.split(":").pop());
      return { wf: cwf, claimId, status: o.status == null ? null : String(o.status), recommendation: o.recommendation == null ? null : String(o.recommendation) };
    })
    .filter((c) => c.wf);
  const members = list(r.members ?? s.members).map(idOf).filter(Boolean);
  const ref = obj(r.referral ?? s.referral);
  return {
    wf: String(s.wf ?? r.wf ?? wf),
    claimId: String(s.claimId ?? r.claimId ?? sweepClaim(wf) ?? ""),
    startedAt: toMs(s.startedAt ?? r.startedAt),
    currentStep: s.currentStep == null ? null : String(s.currentStep),
    members: members.length ? members : children.map((c) => c.claimId),
    children,
    referral: Object.keys(ref).length
      ? {
          id: String(ref.id ?? ref.referralId ?? ref.ringKey ?? "SIU referral"),
          wf: String(ref.wf ?? wf),
          claims: list(ref.claims ?? ref.claimIds ?? ref.members).map(idOf).filter(Boolean),
          createdAt: toMs(ref.createdAt),
          duplicateAttempts: Number(ref.duplicateAttempts) || 0,
          status: ref.status == null ? null : String(ref.status),
        }
      : null,
    chaos: list(r.chaos ?? s.chaos).map((c) => normChaos(obj(c))),
  };
}

/** Throws `404 Not Found` while the sweep API (or this sweep) does not exist; anything else = unreachable. */
export const fetchSweep = async (wf: string) => normSweep(await getJson(`${GRAPH}/sweeps/${encodeURIComponent(wf)}`), wf);

// ---------------------------------------------------------------- mock (?mock=1 only)

// The CLM-1017 ring in the seeded graph, amounts as GET :7400/claims returns them.
export const MOCK_RING: Record<string, number> = {
  "CLM-1017": 48_500,
  "CLM-1013": 14_200,
  "CLM-1004": 12_800,
  "CLM-1009": 9_650,
  "CLM-1022": 11_900,
};
const STAGGER = 2600; // the fan-out schedules child workflows one after another
const KILL_AT = 24_000; // ~55% in: four children mid-investigate, the first one already settling

/** Five child claim sims (lib/mock.ts) on one shared worker: one kill hits them all at the same instant. */
export function createSweepSim(o: { wf: string; claimId?: string | null; start: number }) {
  const lead = o.claimId || sweepClaim(o.wf) || "CLM-1017";
  const runId = o.wf.split("-").pop() || "mock";
  const members = [lead, ...Object.keys(MOCK_RING).filter((c) => c !== lead)].slice(0, 5);
  const kids = members.map((claimId, i) => {
    const wf = `claim-${claimId}-${runId}`;
    // Sweep children get a quick auto decision (deny, as the investigator recommends) so the fan-out can finish.
    const sim = createSim({ wf, claimId, mode: "durable", autoCrash: false, autoApproveMs: 1500, start: o.start + 1000 + i * STAGGER });
    return { wf, claimId, sim };
  });
  const chaos: ChaosEvent[] = [];
  let crashed = false;
  let allDoneAt: number | null = null;
  let referral: Referral | null = null;
  let writes = 0;
  let completedAt: number | null = null;

  // Every child sim models the same worker process: dead if any of them sees it dead, else the newest pid.
  const workerOf = (now: number): WorkerState => {
    const ws = kids.map((k) => k.sim.snapshot(now).worker);
    return ws.find((w) => !w.alive) ?? ws.reduce((a, b) => ((b.pid ?? 0) > (a.pid ?? 0) ? b : a));
  };
  const kill = (now: number) => {
    const w = workerOf(now);
    if (!w.alive || allDoneAt != null) return; // shortcut: the mock only models kills while children are in flight
    chaos.push({ kind: "kill", detail: `pid ${w.pid} killed mid-fan-out`, at: now, pid: w.pid });
    for (const k of kids) k.sim.kill(now);
  };
  // file_referral MERGEs on the referral key: the first write creates the node, a re-run only counts a duplicate.
  const merge = (now: number) => {
    if (referral) referral.duplicateAttempts++;
    else referral = { id: `SIU-${lead}-${runId}`, wf: o.wf, claims: [...members], createdAt: now, duplicateAttempts: 0 };
    writes++;
  };

  function tick(now: number) {
    if (!crashed && now >= o.start + KILL_AT) {
      crashed = true;
      kill(now);
    }
    for (const k of kids) k.sim.tick(now);
    if (completedAt != null) return;
    if (allDoneAt == null && kids.every((k) => k.sim.finished)) allDoneAt = now;
    if (allDoneAt == null) return;
    // Attempt 1 writes the referral, then its ack is lost (504); Diagrid's retry policy runs file_referral again.
    if (writes === 0 && now >= allDoneAt + 900) merge(now);
    if (writes === 1 && now >= allDoneAt + 2200) merge(now);
    if (writes === 2 && now >= allDoneAt + 2600) completedAt = now;
  }

  return {
    tick,
    kill,
    snapshot(now: number) {
      const worker = workerOf(now);
      const sweep: Sweep = {
        wf: o.wf,
        claimId: lead,
        startedAt: o.start,
        currentStep: null, // the mock has no ring adjuster gate
        members: [...members],
        children: kids.map(({ wf, claimId }) => ({ wf, claimId })),
        referral: referral ? { ...referral, claims: [...referral.claims] } : null,
        chaos: [...chaos],
      };
      const snaps: SweepKid[] = kids.map(({ wf, claimId, sim }) => {
        const s = sim.snapshot(now);
        return { wf, claimId, run: { ...s.run, claimId }, attempts: s.attempts, ledger: s.ledger, chaos: s.chaos, nasiko: s.nasiko };
      });
      return { sweep, kids: snaps, worker, status: completedAt != null ? "COMPLETED" : "RUNNING" };
    },
    get finished() {
      return completedAt != null;
    },
  };
}

// ---------------------------------------------------------------- derivation

export type ChildStatus = "queued" | "running" | "waiting" | "interrupted" | "failed" | "done";
export type SweepChildView = {
  wf: string;
  claimId: string;
  amount: number | null;
  d: Derived; // derive() on this child alone: replayed / interrupted / ledger kinds come from there
  segments: Segment[]; // every step on one compact row; consecutive replayed ghosts merged into one
  status: ChildStatus;
  doneAt: number | null; // last successful attempt of a finished child (live sweep children end on record_recommendation)
  recommendation: string | null; // the investigator's, from the ledger entry <childWf>:investigate
  ledgerHits: number;
  tokens: number;
};
export type SweepCrash = Crash & { inFlight: string[]; resumed: string[] };
export type SweepView = {
  t0: number;
  t1: number;
  tEnd: number;
  finished: boolean;
  children: SweepChildView[];
  parent: Segment[]; // fan-out -> children running -> SIU referral, derived from the sweep + children
  crashes: SweepCrash[];
  worker: WorkerSeg[];
  summary: { done: number; total: number; ledgerHits: number; crashesSurvived: number; tokens: number; tokenSource: string };
};

const FAIL_RE = /fail|error|429|rate|timeout|cancel/i; // same test as derive.ts

/** One worker serves every child: a kill reported by the sweep and by several children is one event (3 s window). */
export function mergeChaos(...lists: ChaosEvent[][]) {
  const out: ChaosEvent[] = [];
  for (const c of lists.flat().sort((a, b) => a.at - b.at)) if (!out.some((x) => Math.abs(x.at - c.at) < 3000)) out.push(c);
  return out;
}

export function recommendationOf(ledger: LedgerEntry[], wf: string): string | null {
  try {
    const raw = ledger.find((l) => l.key === `${wf}:investigate`)?.resultJson;
    const rec = raw ? JSON.parse(raw)?.recommendation : null;
    return rec ? String(rec) : null;
  } catch {
    return null; // resultJson is free-form
  }
}

export function deriveSweep(input: {
  sweep: Sweep;
  kids: SweepKid[];
  worker: WorkerState | null;
  now: number;
  amounts?: Record<string, number>;
}): SweepView {
  const { sweep, kids, worker, now } = input;
  const chaos = mergeChaos(sweep.chaos, ...kids.map((k) => k.chaos));
  const ids = [...new Set([...sweep.members, ...sweep.children.map((c) => c.claimId), ...kids.map((k) => k.claimId)])];

  const children: SweepChildView[] = ids.map((claimId) => {
    const k: SweepKid = kids.find((x) => x.claimId === claimId) ?? {
      wf: sweep.children.find((c) => c.claimId === claimId)?.wf ?? "",
      claimId,
      run: null,
      attempts: [],
      ledger: [],
      chaos: [],
      nasiko: null,
    };
    // The graph service's own child status counts too: live sweep children stop after investigate (no notify).
    const api = sweep.children.find((c) => c.claimId === claimId);
    const apiDone = /^(done|completed?)$/i.test(api?.status ?? "");
    const okEnds = k.attempts.filter((a) => a.endedAt != null && !FAIL_RE.test(a.status)).map((a) => a.endedAt!);
    const doneAt =
      k.attempts.find((a) => a.step === "notify" && a.endedAt != null && !FAIL_RE.test(a.status))?.endedAt ??
      (apiDone && okEnds.length ? Math.max(...okEnds) : null);
    const d = derive({
      attempts: k.attempts,
      chaos: chaos.filter((c) => doneAt == null || c.at <= doneAt), // a kill after this child finished is not its crash
      worker,
      diagrid: null,
      ledger: k.ledger,
      nasiko: k.nasiko,
      wf: k.wf,
      runStartedAt: k.run?.startedAt ?? null,
      now,
    });
    const segments: Segment[] = [];
    for (const s of d.lanes.flatMap((l) => l.segments).sort((a, b) => a.start - b.start)) {
      const prev = segments[segments.length - 1];
      if (s.kind === "replayed" && prev?.kind === "replayed") segments[segments.length - 1] = { ...prev, step: `${prev.step},${s.step}`, end: s.end };
      else segments.push(s);
    }
    const last = segments[segments.length - 1];
    const status: ChildStatus = d.finished || apiDone
      ? "done"
      : !k.attempts.length
        ? "queued"
        : worker && !worker.alive
          ? "interrupted"
          : segments.some((s) => s.live && s.kind === "waiting")
            ? "waiting"
            : last?.kind === "failed"
              ? "failed"
              : "running";
    return {
      wf: k.wf,
      claimId,
      amount: input.amounts?.[claimId] ?? null,
      d,
      segments,
      status,
      doneAt,
      recommendation: recommendationOf(k.ledger, k.wf) ?? api?.recommendation ?? null,
      ledgerHits: d.totals.ledgerHits,
      tokens: d.totals.tokens,
    };
  });

  const started = children.filter((c) => c.segments.length > 0);
  const firstStart = started.length ? Math.min(...started.map((c) => c.d.t0)) : null;
  const t0 = sweep.startedAt ?? firstStart ?? now;
  const allDone = children.length > 0 && children.every((c) => c.status === "done");
  const endOf = (c: SweepChildView) => Math.max(c.d.t0, c.doneAt ?? 0, ...c.segments.map((s) => s.end));
  const lastEnd = allDone && started.length ? Math.max(...started.map(endOf)) : null;
  const finished = allDone && sweep.referral != null;
  const tEnd = finished
    ? Math.max(lastEnd ?? t0, sweep.referral!.createdAt ?? 0)
    : Math.max(now, t0, ...started.map((c) => c.d.tEnd));
  const t1 = t0 + Math.max(tEnd - t0, 10_000) * 1.04;

  const all = kids.flatMap((k) => k.attempts).sort((a, b) => a.startedAt - b.startedAt);
  const crashes: SweepCrash[] = deriveCrashes(all, chaos, worker, t0, finished).map((c) => {
    const hit = started.filter((x) => x.d.crashes.some((cc) => Math.abs(cc.at - c.at) < 3000));
    return {
      ...c,
      inFlight: hit.map((x) => x.claimId),
      resumed: hit.filter((x) => x.status === "done" || x.d.crashes.some((cc) => Math.abs(cc.at - c.at) < 3000 && cc.restartAt != null)).map((x) => x.claimId),
    };
  });

  // Worker row, as in derive(): alive per pid, red gaps while down.
  const workerSegs: WorkerSeg[] = [];
  let cursor = t0;
  let pid = all[0]?.pid ?? worker?.pid ?? null;
  for (const c of crashes) {
    workerSegs.push({ start: cursor, end: c.at, alive: true, pid: c.pid ?? pid });
    const back = c.restartAt ?? (worker?.alive && worker.pid !== c.pid ? now : null);
    workerSegs.push({ start: c.at, end: back ?? tEnd, alive: false, pid: c.pid });
    cursor = back ?? tEnd;
    pid = c.newPid ?? worker?.pid ?? null;
  }
  if (cursor < tEnd) workerSegs.push({ start: cursor, end: tEnd, alive: true, pid });

  // Parent lane. Its labels travel in `note`. The children wait is Diagrid's when_all: it lives in Diagrid, not in
  // the worker, so it runs straight through the crash (like the adjuster wait).
  const done = children.filter((c) => c.status === "done").length;
  const seg = (step: string, kind: SegKind, start: number, end: number, note: string): Segment => ({
    key: `parent-${step}`,
    step,
    kind,
    start,
    end: Math.max(end, start),
    attempt: 1,
    tokens: 0,
    pid: null,
    note,
    live: kind === "running" || kind === "waiting",
  });
  const parent: Segment[] = [
    seg("fan_out", firstStart == null ? "running" : "done", t0, firstStart ?? (finished ? tEnd : now), firstStart == null ? "fanning out…" : `fan-out · ${ids.length} children`),
  ];
  if (firstStart != null)
    parent.push(
      seg("await_children", allDone ? "done" : "waiting", firstStart, lastEnd ?? now, allDone ? `all ${ids.length} children done` : `children running · ${done}/${ids.length} done`),
    );
  if (lastEnd != null) {
    const r = sweep.referral;
    parent.push(
      seg(
        "file_referral",
        r ? "done" : "running",
        lastEnd,
        r ? Math.max(r.createdAt ?? lastEnd, lastEnd + 400) : now,
        r ? `SIU referral${r.duplicateAttempts ? ` · ${r.duplicateAttempts} dup blocked` : ""}` : "filing SIU referral…",
      ),
    );
  }

  const sources = [...new Set(started.map((c) => c.d.totals.source))];
  return {
    t0,
    t1,
    tEnd,
    finished,
    children,
    parent,
    crashes,
    worker: workerSegs,
    summary: {
      done,
      total: children.length,
      ledgerHits: children.reduce((n, c) => n + c.ledgerHits, 0),
      crashesSurvived: crashes.filter((c) => c.restartAt != null).length,
      tokens: children.reduce((n, c) => n + c.tokens, 0),
      tokenSource: sources.length ? sources.join(" + ") : "relate",
    },
  };
}
