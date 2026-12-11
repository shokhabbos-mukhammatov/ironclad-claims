// Pure derivation: raw StepAttempts + chaos/kill events -> what the Recovery Theater draws.
// Diagrid history does not record retries (verified), so "replayed vs re-executed" comes from
// StepAttempt rows in Relate: a replayed step never runs, so it writes no new attempt after a crash.
import { STEPS } from "./types.ts";
import type { Attempt, ChaosEvent, DiagridState, LedgerEntry, WorkerState } from "./types.ts";

export type SegKind =
  | "done" // completed normally
  | "running" // in flight now
  | "waiting" // adjuster_gate parked on wait_for_external_event
  | "failed" // ended with an error (e.g. injected 429)
  | "interrupted" // started, never ended: its process was killed
  | "retry" // attempt N after a failed attempt (Diagrid retry policy)
  | "reexec" // re-executed after a crash (the step was in flight when it died)
  | "duplicate" // ran again although it had already completed (naive restart)
  | "ledger" // re-attempt answered by the Relate ledger, no LLM work
  | "replayed"; // completed before the crash; Diagrid replayed it from history, nothing ran

export type Segment = {
  key: string;
  step: string;
  kind: SegKind;
  start: number;
  end: number;
  attempt: number;
  tokens: number;
  pid: number | null;
  note: string;
  live: boolean; // still in flight: animate it
};

export type Crash = {
  at: number;
  pid: number | null;
  detail: string;
  inferred: boolean;
  restartAt: number | null;
  newPid: number | null;
};

export type WorkerSeg = { start: number; end: number; alive: boolean; pid: number | null };

export type Lane = {
  step: string;
  segments: Segment[];
  attempts: number;
  tokens: number;
  state: SegKind | "pending";
};

export type Totals = {
  tokens: number;
  calls: number;
  before: { tokens: number; calls: number; wallMs: number };
  after: { tokens: number; calls: number; wallMs: number };
  savedTokens: number; // tokens a restart-from-scratch would have spent again
  savedCalls: number;
  wastedTokens: number; // tokens spent on work that was already done
  replayedSteps: number;
  ledgerHits: number;
  wallMs: number;
  downMs: number;
};

export type Witness = {
  step: string;
  diagrid: "completed" | "in-flight" | "pending" | "unknown";
  nasikoTurns: number;
  nasikoTokens: number;
  relateAttempts: number;
  relateOk: boolean;
  ledgerHit: boolean;
  ledgerStatus: string | null;
  mismatch: string | null;
};

export type Derived = {
  t0: number;
  t1: number;
  tEnd: number;
  finished: boolean;
  lanes: Lane[];
  crashes: Crash[];
  worker: WorkerSeg[];
  totals: Totals;
  witnesses: Witness[];
  currentStep: string | null;
};

const FAIL_RE = /fail|error|429|rate|timeout|cancel/i;
export const tok = (a: Pick<Attempt, "tokensIn" | "tokensOut">) => (a.tokensIn || 0) + (a.tokensOut || 0);
const isFail = (a: Attempt) => a.endedAt != null && FAIL_RE.test(a.status);
const isOk = (a: Attempt) => a.endedAt != null && !FAIL_RE.test(a.status);

export function deriveCrashes(
  attempts: Attempt[],
  chaos: ChaosEvent[],
  worker: WorkerState | null,
  t0: number,
  finished: boolean,
): Crash[] {
  const sorted = [...attempts].sort((a, b) => a.startedAt - b.startedAt);
  const crashes: Crash[] = [];
  for (const c of [...chaos].sort((a, b) => a.at - b.at)) {
    if (!/kill|crash/i.test(c.kind) || c.at < t0 - 2000) continue;
    if (crashes.some((x) => Math.abs(x.at - c.at) < 2000)) continue; // same kill reported twice
    crashes.push({ at: c.at, pid: c.pid, detail: c.detail, inferred: false, restartAt: null, newPid: null });
  }
  // A pid change between consecutive attempts means the worker died even if we missed the chaos event.
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev.pid == null || cur.pid == null || prev.pid === cur.pid) continue;
    const lastSign = Math.max(
      ...sorted.filter((a) => a.pid === prev.pid && a.startedAt <= cur.startedAt).map((a) => a.endedAt ?? a.startedAt),
    );
    if (crashes.some((c) => c.at >= lastSign - 3000 && c.at <= cur.startedAt)) continue;
    crashes.push({ at: lastSign, pid: prev.pid, detail: `pid ${prev.pid} lost`, inferred: true, restartAt: null, newPid: null });
  }
  // Worker is dead right now but nobody announced it (e.g. killed from a terminal).
  if (worker && !worker.alive && worker.downSince && !finished && sorted.some((a) => a.startedAt < worker.downSince!)) {
    if (!crashes.some((c) => Math.abs(c.at - worker.downSince!) < 6000 || c.at > worker.downSince!)) {
      crashes.push({
        at: worker.downSince,
        pid: worker.pid,
        detail: `pid ${worker.pid ?? "?"} stopped beating`,
        inferred: true,
        restartAt: null,
        newPid: null,
      });
    }
  }
  crashes.sort((a, b) => a.at - b.at);
  for (const c of crashes) {
    if (c.pid == null) c.pid = [...sorted].reverse().find((a) => a.startedAt <= c.at)?.pid ?? null;
    const next = sorted.find((a) => a.startedAt > c.at && (c.pid == null || a.pid !== c.pid));
    c.restartAt = next?.startedAt ?? null;
    c.newPid = next?.pid ?? null;
  }
  return crashes;
}

export function derive(input: {
  attempts: Attempt[];
  chaos: ChaosEvent[];
  worker: WorkerState | null;
  diagrid: DiagridState | null;
  ledger: LedgerEntry[];
  wf: string;
  runStartedAt: number | null;
  now: number;
}): Derived {
  const { attempts, chaos, worker, diagrid, ledger, wf, now } = input;
  const sorted = [...attempts].sort((a, b) => a.startedAt - b.startedAt);
  const t0 = input.runStartedAt ?? sorted[0]?.startedAt ?? now;

  const lastStep = STEPS[STEPS.length - 1];
  const finished =
    /complet|fail|terminat/i.test(diagrid?.status ?? "") ||
    sorted.some((a) => a.step === lastStep && isOk(a));

  const crashes = deriveCrashes(sorted, chaos, worker, t0, finished);
  const crashAfter = (t: number) => crashes.find((c) => c.at >= t);
  const crashBefore = (t: number) => [...crashes].reverse().find((c) => c.at < t);

  const segments: Segment[] = [];
  for (const a of sorted) {
    const sameStep = sorted.filter((b) => b.step === a.step);
    const prior = sameStep.filter((b) => b.startedAt < a.startedAt);
    const next = sameStep.find((b) => b.startedAt > a.startedAt);
    const lastCrash = crashBefore(a.startedAt);
    const crashedBetween = prior.length > 0 && !!lastCrash && lastCrash.at >= prior[prior.length - 1].startedAt;
    const afterCrashKind: SegKind = prior.some(isOk) ? "duplicate" : "reexec";
    let end: number;
    let kind: SegKind;
    let live = false;
    if (a.endedAt != null) {
      end = a.endedAt;
      if (isFail(a)) kind = "failed";
      else if (a.ledgerHit) kind = "ledger";
      else if (crashedBetween) kind = afterCrashKind;
      else if (prior.length > 0) kind = "retry";
      else kind = "done";
    } else {
      const c = crashAfter(a.startedAt);
      if (c && (c.pid == null || a.pid == null || c.pid === a.pid)) {
        end = c.at;
        kind = "interrupted";
      } else if (next) {
        end = next.startedAt;
        kind = "interrupted";
      } else {
        end = Math.max(now, a.startedAt);
        live = true;
        kind = a.step === "adjuster_gate" ? "waiting" : crashedBetween ? afterCrashKind : "running";
      }
    }
    segments.push({
      key: a.id,
      step: a.step,
      kind,
      start: a.startedAt,
      end,
      attempt: a.attempt,
      tokens: tok(a),
      pid: a.pid,
      note: a.note,
      live,
    });
  }

  // adjuster_gate is an instant activity; the real wait is Diagrid's wait_for_external_event right after it,
  // which lives in Diagrid (not the worker), so it runs straight through a crash.
  const gate = [...sorted].reverse().find((a) => a.step === "adjuster_gate" && isOk(a));
  if (gate) {
    const settle = sorted.find((a) => a.step === "settle" && a.startedAt >= gate.endedAt!);
    if (settle || !finished)
      segments.push({
        key: `wait-${gate.id}`,
        step: "adjuster_gate",
        kind: "waiting",
        start: gate.endedAt!,
        end: settle?.startedAt ?? Math.max(now, gate.endedAt!),
        attempt: 1,
        tokens: 0,
        pid: null,
        note: settle ? "adjuster decision received" : "waiting for the adjuster_decision event",
        live: !settle,
      });
  }

  // Ghost bars: completed before a crash, no new attempt after it, and the workflow resumed.
  const savedByStep = new Map<string, number>();
  for (let ci = 0; ci < crashes.length; ci++) {
    const c = crashes[ci];
    if (c.restartAt == null) continue;
    const until = crashes[ci + 1]?.at ?? Infinity;
    const replayed = STEPS.filter((s) => {
      const atts = sorted.filter((a) => a.step === s);
      const okBefore = atts.some((a) => isOk(a) && a.endedAt! <= c.at);
      const rerun = atts.some((a) => a.startedAt > c.at && a.startedAt < until);
      return okBefore && !rerun;
    });
    const w = 350;
    replayed.forEach((s, i) => {
      const start = Math.max(c.at + 50, c.restartAt! - (replayed.length - i) * w);
      const original = [...sorted].reverse().find((a) => a.step === s && isOk(a) && a.endedAt! <= c.at)!;
      segments.push({
        key: `ghost-${ci}-${s}`,
        step: s,
        kind: "replayed",
        start,
        end: start + w * 0.9,
        attempt: original.attempt,
        tokens: 0,
        pid: c.newPid,
        note: `replayed from Diagrid history (originally ${tok(original).toLocaleString()} tokens)`,
        live: false,
      });
      savedByStep.set(`${ci}:${s}`, tok(original));
    });
  }

  const lanes: Lane[] = STEPS.map((step) => {
    const segs = segments.filter((s) => s.step === step).sort((a, b) => a.start - b.start);
    const real = sorted.filter((a) => a.step === step);
    return {
      step,
      segments: segs,
      attempts: real.length,
      tokens: real.reduce((n, a) => n + tok(a), 0),
      state: segs.length ? segs[segs.length - 1].kind : "pending",
    };
  });

  const tEnd = finished
    ? Math.max(...segments.map((s) => s.end), t0)
    : Math.max(now, ...segments.map((s) => s.end), t0);
  const span = Math.max(tEnd - t0, 10_000);
  const t1 = t0 + span * 1.06;

  // Worker row: alive per pid, red gaps while down.
  const worker_: WorkerSeg[] = [];
  let cursor = t0;
  let pid = sorted[0]?.pid ?? worker?.pid ?? null;
  for (const c of crashes) {
    worker_.push({ start: cursor, end: c.at, alive: true, pid: c.pid ?? pid });
    const back = c.restartAt ?? (worker?.alive && worker.pid !== c.pid ? now : null);
    worker_.push({ start: c.at, end: back ?? tEnd, alive: false, pid: c.pid });
    cursor = back ?? tEnd;
    pid = c.newPid ?? worker?.pid ?? null;
  }
  if (cursor < tEnd) worker_.push({ start: cursor, end: tEnd, alive: true, pid });

  // Totals.
  const firstCrash = crashes[0]?.at ?? Infinity;
  const calls = (xs: Attempt[]) => xs.filter((a) => tok(a) > 0).length;
  const sum = (xs: Attempt[]) => xs.reduce((n, a) => n + tok(a), 0);
  const before = sorted.filter((a) => a.startedAt < firstCrash);
  const after = sorted.filter((a) => a.startedAt >= firstCrash);
  let savedLedger = 0;
  let ledgerCalls = 0;
  for (const a of sorted.filter((x) => x.ledgerHit)) {
    const entry = ledger.find((l) => l.key === `${wf}:${a.step}`);
    let t = 0;
    try {
      const r = entry?.resultJson ? JSON.parse(entry.resultJson) : null;
      t = Number(r?.tokens ?? (r?.tokensIn ?? 0) + (r?.tokensOut ?? 0)) || 0;
    } catch {
      /* resultJson is free-form; no token info */
    }
    if (!t) t = sorted.filter((b) => b.step === a.step && b.startedAt < a.startedAt).reduce((n, b) => n + tok(b), 0);
    savedLedger += t;
    if (t > 0) ledgerCalls++;
  }
  const savedReplay = [...savedByStep.values()].reduce((n, t) => n + t, 0);
  const downMs = crashes.reduce((n, c) => n + ((c.restartAt ?? (finished ? c.at : now)) - c.at), 0);
  const totals: Totals = {
    tokens: sum(sorted),
    calls: calls(sorted),
    before: { tokens: sum(before), calls: calls(before), wallMs: Math.max(0, Math.min(firstCrash, tEnd) - t0) },
    after: {
      tokens: sum(after),
      calls: calls(after),
      wallMs: crashes.length ? Math.max(0, tEnd - (crashes[crashes.length - 1].restartAt ?? tEnd)) : 0,
    },
    savedTokens: savedReplay + savedLedger,
    savedCalls: [...savedByStep.values()].filter((t) => t > 0).length + ledgerCalls,
    wastedTokens: segments.filter((s) => s.kind === "duplicate").reduce((n, s) => n + s.tokens, 0),
    replayedSteps: savedByStep.size,
    ledgerHits: sorted.filter((a) => a.ledgerHit).length,
    wallMs: tEnd - t0,
    downMs,
  };

  // Three witnesses per step. The orchestrator does not expose Diagrid's current step yet, so fall back to the
  // step after the last one Relate saw finish (shortcut: ask the orchestrator for custom status when it has it).
  const lastOkIdx = Math.max(-1, ...sorted.filter(isOk).map((a) => STEPS.indexOf(a.step as (typeof STEPS)[number])));
  const curIdx = diagrid?.currentStep
    ? STEPS.indexOf(diagrid.currentStep as (typeof STEPS)[number])
    : segments.some((s) => s.kind === "waiting" && s.live)
      ? STEPS.indexOf("adjuster_gate")
      : Math.min(lastOkIdx + 1, STEPS.length - 1);
  const witnesses: Witness[] = STEPS.map((step, i) => {
    const atts = sorted.filter((a) => a.step === step);
    const turns = atts.filter((a) => tok(a) > 0);
    const entry = ledger.find((l) => l.key === `${wf}:${step}`) ?? null;
    let dg: Witness["diagrid"] = "unknown";
    if (diagrid) {
      if (/complet/i.test(diagrid.status) || (curIdx >= 0 && i < curIdx)) dg = "completed";
      else if (i === curIdx) dg = "in-flight";
      else dg = "pending";
    }
    const relateOk = atts.some(isOk);
    let mismatch: string | null = null;
    if (turns.length > 1) mismatch = `paid ${turns.length}× for 1 step`;
    else if (dg === "completed" && !relateOk && atts.length > 0) mismatch = "no finished attempt";
    return {
      step,
      diagrid: dg,
      nasikoTurns: turns.length,
      nasikoTokens: turns.reduce((n, a) => n + tok(a), 0),
      relateAttempts: atts.length,
      relateOk,
      ledgerHit: atts.some((a) => a.ledgerHit),
      ledgerStatus: entry?.status ?? null,
      mismatch,
    };
  });

  const running = [...sorted].reverse().find((a) => a.endedAt == null);
  return {
    t0,
    t1,
    tEnd,
    finished,
    lanes,
    crashes,
    worker: worker_,
    totals,
    witnesses,
    currentStep: diagrid?.currentStep ?? running?.step ?? (finished ? null : STEPS[curIdx]),
  };
}

export function fmtDur(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export function fmtTok(n: number) {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString("en-US");
}
