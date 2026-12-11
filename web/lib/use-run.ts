"use client";
// One hook feeds the whole Recovery Theater. Live: SSE from the graph service (never killed) + polling as
// backup; orchestrator calls are expected to fail while it is dead. Mock: the simulator in lib/mock.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  GRAPH,
  ORCH,
  claimFromWf,
  fetchGraph,
  fetchRing,
  fetchTimeline,
  getJson,
  normAttempt,
  normChaos,
  normClaim,
  normRun,
  post,
  toMs,
} from "./api";
import { derive } from "./derive";
import { createSim, mockGraph, recordBaseline, type Sim } from "./mock";
import type { Baseline, Mode, Snapshot } from "./types";

const EMPTY = (wf: string, source: Snapshot["source"]): Snapshot => ({
  source,
  wf,
  run: null,
  claim: null,
  attempts: [],
  ledger: [],
  decisions: [],
  payout: null,
  evidence: [],
  worker: { pid: null, alive: false, lastBeat: null, downSince: null },
  diagrid: null,
  chaos: [],
  graph: null,
  ring: null,
  baseline: null,
  graphServiceUp: true,
});

export type Phase = "probing" | "live" | "mock";

export function useRun(wf: string, opts: { forceMock: boolean; mode: Mode | null; claimId: string | null }) {
  const [phase, setPhase] = useState<Phase>(opts.forceMock ? "mock" : "probing");
  const [fallback, setFallback] = useState(false);
  const [snap, setSnap] = useState<Snapshot>(() => EMPTY(wf, opts.forceMock ? "mock" : "live"));
  const [now, setNow] = useState(() => Date.now());
  const simRef = useRef<Sim | null>(null);
  const snapRef = useRef(snap);
  useEffect(() => {
    snapRef.current = snap;
  }, [snap]);
  const claimId = opts.claimId ?? claimFromWf(wf);

  // Probe the graph service once; unreachable -> scripted mock so the screen is never blank.
  useEffect(() => {
    if (opts.forceMock) return;
    getJson(`${GRAPH}/health`, { timeoutMs: 1500 })
      .then(() => setPhase("live"))
      .catch(() => {
        setFallback(true);
        setPhase("mock");
      });
  }, [opts.forceMock]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(id);
  }, []);

  // ---------- mock ----------
  useEffect(() => {
    if (phase !== "mock") return;
    const cid = claimId ?? "C-1042";
    const mode: Mode = opts.mode ?? (/naive/i.test(wf) ? "naive" : "durable");
    const sim = createSim({ wf, claimId: cid, mode, autoCrash: true, autoApproveMs: 20_000, start: Date.now() });
    simRef.current = sim;
    const rec = recordBaseline(cid, mode === "durable" ? "naive" : "durable");
    const baseline: Baseline = { ...rec, wf: `claim-${cid}-${mode === "durable" ? "naive" : "durable"}-recorded` };
    const id = setInterval(() => {
      const t = Date.now();
      sim.tick(t);
      const s = sim.snapshot(t);
      const { graph, ring } = mockGraph(cid, s);
      setSnap({ ...EMPTY(wf, "mock"), ...s, graph, ring, baseline });
    }, 100);
    return () => clearInterval(id);
  }, [phase, wf, claimId, opts.mode]);

  // ---------- live ----------
  useEffect(() => {
    if (phase !== "live") return;
    let stop = false;
    const applyWorker = (w: Record<string, unknown> | null) =>
      setSnap((s) => {
        const alive = w?.alive === true;
        const lastBeat = toMs(w?.lastBeat);
        return {
          ...s,
          worker: {
            pid: w?.pid == null ? s.worker.pid : Number(w.pid),
            alive,
            lastBeat,
            downSince: alive ? null : (s.worker.downSince ?? lastBeat ?? Date.now()),
          },
        };
      });
    const refreshTimeline = async () => {
      try {
        const t = await fetchTimeline(wf);
        // Chaos rows are persisted by the graph service; keep SSE-only ones until they show up there.
        const chaos = [...t.chaos, ...snapRef.current.chaos.filter((c) => !t.chaos.some((x) => Math.abs(x.at - c.at) < 3000))];
        if (!stop) setSnap((s) => ({ ...s, ...t, chaos, run: t.run ?? s.run, graphServiceUp: true }));
      } catch (e) {
        // 404 = run not registered yet (still starting); anything else = graph service unreachable.
        if (!stop) setSnap((s) => ({ ...s, graphServiceUp: /^404/.test((e as Error).message) }));
      }
    };
    const refreshWorker = async () => {
      try {
        const w = await getJson<Record<string, unknown>>(`${GRAPH}/worker/status`, { timeoutMs: 1500 });
        if (stop) return;
        applyWorker(w);
      } catch {
        /* graph service hiccup: keep last worker state */
      }
    };
    const refreshDiagrid = async () => {
      try {
        const d = await getJson<Record<string, unknown>>(`${ORCH}/runs/${encodeURIComponent(wf)}`, { timeoutMs: 1500 });
        if (stop) return;
        setSnap((s) => ({
          ...s,
          diagrid: {
            status: String(d?.status ?? d?.runtimeStatus ?? "UNKNOWN").replace(/^ORCHESTRATION_STATUS_/, ""),
            currentStep: (d?.currentStep as string) ?? null,
            reachable: true,
            checkedAt: Date.now(),
          },
        }));
      } catch {
        // Expected while the orchestrator is dead: keep the last known Diagrid status, mark it stale.
        if (!stop) setSnap((s) => ({ ...s, diagrid: s.diagrid ? { ...s.diagrid, reachable: false } : null }));
      }
    };
    const refreshGraph = async () => {
      const cid = claimId;
      if (!cid) return;
      try {
        const g = await fetchGraph(cid);
        if (!stop) setSnap((s) => ({ ...s, graph: g }));
      } catch {
        /* keep last graph */
      }
    };

    // Claim header (once).
    if (claimId)
      getJson<Record<string, unknown>>(`${GRAPH}/claims/${encodeURIComponent(claimId)}`)
        .then((c) => !stop && setSnap((s) => ({ ...s, claim: normClaim((c?.claim as Record<string, unknown>) ?? c) })))
        .catch(() => {});

    // Baseline: latest run of the other mode for this claim (naive vs durable comparison).
    const refreshBaseline = async () => {
      if (!claimId) return;
      try {
        const runs = (await getJson<Record<string, unknown>[]>(`${GRAPH}/runs?claimId=${encodeURIComponent(claimId)}`)) ?? [];
        const cur = snapRef.current;
        const myMode = cur.run?.mode ?? opts.mode ?? "durable";
        const other = (Array.isArray(runs) ? runs : [])
          .map((r) => normRun(r))
          .filter((r): r is NonNullable<typeof r> => !!r && r.wf !== wf && r.mode !== myMode)
          .sort((x, y) => y.startedAt - x.startedAt)[0];
        if (!other || other.wf === cur.baseline?.wf) return;
        const t = await fetchTimeline(other.wf);
        if (!stop)
          setSnap((x) => ({ ...x, baseline: { wf: other.wf, attempts: t.attempts, payout: t.payout, startedAt: other.startedAt, recorded: false } }));
      } catch {
        /* no baseline yet */
      }
    };

    refreshTimeline();
    refreshWorker();
    refreshDiagrid();
    refreshGraph();
    refreshBaseline();
    const timers = [
      setInterval(refreshTimeline, 2000),
      setInterval(refreshWorker, 1000),
      setInterval(refreshDiagrid, 2000),
      setInterval(refreshGraph, 3000),
      setInterval(refreshBaseline, 10_000),
    ];

    // SSE: chaos and heartbeats are applied directly; every other write just triggers a refetch.
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        refreshTimeline();
        refreshGraph();
      }, 200);
    };
    const es = new EventSource(`${GRAPH}/events`);
    // Every SSE message is an envelope {type, data, ts}.
    const parse = (e: Event) => {
      try {
        const env = JSON.parse((e as MessageEvent).data) as Record<string, unknown>;
        return { d: ((env.data ?? env) as Record<string, unknown>) ?? {}, ts: env.ts };
      } catch {
        return { d: {} as Record<string, unknown>, ts: undefined };
      }
    };
    es.addEventListener("chaos", (e) => {
      const { d, ts } = parse(e);
      if (d.wf && d.wf !== wf) return;
      const ev = normChaos(d, ts);
      setSnap((s) => (s.chaos.some((x) => Math.abs(x.at - ev.at) < 3000) ? s : { ...s, chaos: [...s.chaos, ev] }));
      kick();
    });
    es.addEventListener("worker", (e) => applyWorker(parse(e).d));
    for (const t of ["run", "attempt_start", "attempt_end", "ledger", "evidence", "decision", "payout"]) {
      es.addEventListener(t, (e) => {
        // Apply attempt starts optimistically for snappier bars; the refetch reconciles.
        if (t === "attempt_start") {
          const { d } = parse(e);
          if (d.wf === wf && d.step && (d.attemptId ?? d.id)) {
            const a = normAttempt({ ...d, id: d.attemptId ?? d.id });
            setSnap((s) => (s.attempts.some((x) => x.id === a.id) ? s : { ...s, attempts: [...s.attempts, a] }));
          }
        }
        kick();
      });
    }
    es.onerror = () => setSnap((s) => ({ ...s, graphServiceUp: es.readyState !== EventSource.CLOSED }));

    return () => {
      stop = true;
      timers.forEach(clearInterval);
      if (debounce) clearTimeout(debounce);
      es.close();
    };
  }, [phase, wf, claimId, opts.mode]);

  // Ring: ask once detect_ring has finished (it lights up as the investigation proceeds).
  const ringAsked = useRef(false);
  const ringReady = snap.attempts.some((a) => a.step === "detect_ring" && a.endedAt != null);
  useEffect(() => {
    if (phase !== "live" || !claimId || !ringReady || ringAsked.current) return;
    ringAsked.current = true;
    fetchRing(claimId)
      .then((ring) => setSnap((s) => ({ ...s, ring })))
      .catch(() => (ringAsked.current = false));
  }, [phase, claimId, ringReady]);

  const derived = useMemo(
    () =>
      derive({
        attempts: snap.attempts,
        chaos: snap.chaos,
        worker: snap.worker,
        diagrid: snap.diagrid,
        ledger: snap.ledger,
        wf,
        runStartedAt: snap.run?.startedAt ?? null,
        now,
      }),
    [snap, now, wf],
  );

  const baselineDerived = useMemo(
    () =>
      snap.baseline
        ? derive({
            attempts: snap.baseline.attempts,
            chaos: [],
            worker: null,
            diagrid: { status: "COMPLETED", currentStep: null, reachable: true, checkedAt: 0 },
            ledger: [],
            wf: snap.baseline.wf,
            runStartedAt: snap.baseline.startedAt,
            now: snap.baseline.startedAt,
          })
        : null,
    [snap.baseline],
  );

  // Remember how big the case graph was when the worker died: all of it must still be there.
  const [graphAtCrash, setGraphAtCrash] = useState<{ nodes: number; edges: number } | null>(null);
  const crashCount = derived.crashes.length;
  const lastCrashAt = derived.crashes[crashCount - 1]?.at ?? null;
  useEffect(() => {
    if (lastCrashAt == null || !snap.graph) return;
    setGraphAtCrash((g) => g ?? { nodes: snap.graph!.nodes.length, edges: snap.graph!.edges.length });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastCrashAt]);

  const live = phase === "live";
  const sent = (what: string) => `${what} sent`;
  const actions = {
    kill: async () => {
      if (!live) {
        simRef.current?.kill(Date.now());
        return "Worker killed (mock)";
      }
      try {
        await post(`${ORCH}/chaos/kill`, { wf }, 2500);
      } catch {
        /* the process dies while answering: a dropped connection is the expected outcome */
      }
      return sent("Kill");
    },
    killDuring: async (step: string) => {
      if (!live) {
        simRef.current?.killDuring(step);
        return `Armed: kill during ${step} (mock)`;
      }
      try {
        await post(`${ORCH}/chaos/kill`, { duringStep: step, wf });
        return `Armed: kill during ${step}`;
      } catch (e) {
        return `Orchestrator unreachable: ${(e as Error).message}`;
      }
    },
    rateLimit: async (count: number) => {
      if (!live) {
        simRef.current?.rateLimit(count);
        return `Next ${count} agent calls get a 429 (mock)`;
      }
      try {
        await post(`${ORCH}/chaos/rate-limit`, { count });
        return `Next ${count} agent calls get a 429`;
      } catch (e) {
        return `Orchestrator unreachable: ${(e as Error).message}`;
      }
    },
    decide: async (approved: boolean) => {
      const approver = "adjuster.on.stage";
      if (!live) {
        simRef.current?.decide(approved, approver);
        return approved ? "Approved (mock)" : "Denied (mock)";
      }
      try {
        await post(`${ORCH}/runs/${encodeURIComponent(wf)}/decision`, { approved, approver });
        return `${approved ? "Approval" : "Denial"} raised as workflow event adjuster_decision`;
      } catch (e) {
        return `Could not reach the orchestrator (${(e as Error).message}). The workflow keeps waiting; try again once the worker is back.`;
      }
    },
  };

  return { phase, fallback, snap, now, derived, baselineDerived, graphAtCrash, actions, claimId };
}
