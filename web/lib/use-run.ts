"use client";
// One hook feeds the whole Recovery Theater. Live: SSE from the graph service (never killed) + polling as
// backup; orchestrator calls are expected to fail while it is dead. Mock: the simulator in lib/mock.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  GRAPH,
  ORCH,
  claimFromWf,
  fetchGraph,
  fetchNasiko,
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
  nasiko: null,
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
  // One slow reply is not an outage: only two failed timeline fetches in a row mark the graph service unreachable.
  const timelineFailuresRef = useRef(0);
  useEffect(() => {
    snapRef.current = snap;
  }, [snap]);
  const claimId = opts.claimId ?? claimFromWf(wf);

  // Probe the graph service once; unreachable -> scripted mock so the screen is never blank.
  useEffect(() => {
    if (opts.forceMock) return;
    // Two tries with a generous timeout: a slow graph service must not silently flip the stage into mock mode.
    const probe = () => getJson(`${GRAPH}/health`, { timeoutMs: 5000 });
    probe()
      .catch(() => new Promise((r) => setTimeout(r, 1000)).then(probe))
      .then(() => setPhase("live"))
      .catch(() => {
        setFallback(true);
        setPhase("mock");
      });
  }, [opts.forceMock]);

  // A fallback simulation is a stop-gap, never the stage: keep probing and go live the moment :7400 answers.
  useEffect(() => {
    if (!fallback) return;
    const id = setInterval(
      () =>
        getJson(`${GRAPH}/health`, { timeoutMs: 3000 })
          .then(() => {
            setSnap(EMPTY(wf, "live"));
            setFallback(false);
            setPhase("live");
          })
          .catch(() => {}),
      5000,
    );
    return () => clearInterval(id);
  }, [fallback, wf]);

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
        timelineFailuresRef.current = 0;
        // Chaos rows are persisted by the graph service; keep SSE-only ones until they show up there.
        const chaos = [...t.chaos, ...snapRef.current.chaos.filter((c) => !t.chaos.some((x) => Math.abs(x.at - c.at) < 3000))];
        if (!stop) setSnap((s) => ({ ...s, ...t, chaos, run: t.run ?? s.run, graphServiceUp: true }));
      } catch (e) {
        // 404 = run not registered yet (still starting); anything else, twice in a row = graph service unreachable.
        const notYet = /^404/.test((e as Error).message);
        timelineFailuresRef.current = notYet ? 0 : timelineFailuresRef.current + 1;
        if (!stop && (notYet || timelineFailuresRef.current >= 2)) setSnap((s) => ({ ...s, graphServiceUp: notYet }));
      }
    };
    const refreshWorker = async () => {
      try {
        const w = await getJson<Record<string, unknown>>(`${GRAPH}/worker/status`, { timeoutMs: 4000 });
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
        const g = await fetchGraph(cid, wf);
        if (!stop) setSnap((s) => ({ ...s, graph: g }));
      } catch {
        /* keep last graph */
      }
    };

    // Nasiko's per-turn record: the independent token/$ witness (cached 2 s by the graph service).
    const refreshNasiko = async () => {
      try {
        const n = await fetchNasiko(wf);
        if (!stop) setSnap((s) => ({ ...s, nasiko: n }));
      } catch {
        /* keep the last record; derive() falls back to Relate attempts if there is none */
      }
    };

    // Ring: polled from detect_ring on (identity resolution lands mid-step), and on every "resolve" event.
    let ringFetched = false;
    const refreshRing = async (force = false) => {
      const s = snapRef.current;
      const started = s.attempts.some((a) => a.step === "detect_ring");
      const done = s.attempts.some((a) => a.step === "notify" && a.endedAt != null);
      if (!claimId || (!force && (!started || (done && ringFetched)))) return;
      try {
        const ring = await fetchRing(claimId);
        ringFetched = true;
        if (!stop) setSnap((x) => ({ ...x, ring }));
      } catch {
        /* keep the last ring */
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
        if (!other) return;
        // Refetched every time: the comparison run may still be in progress.
        const [t, n] = await Promise.all([fetchTimeline(other.wf), fetchNasiko(other.wf).catch(() => null)]);
        if (!stop)
          setSnap((x) => ({
            ...x,
            baseline: { wf: other.wf, attempts: t.attempts, payout: t.payout, startedAt: other.startedAt, recorded: false, nasiko: n },
          }));
      } catch {
        /* no baseline yet */
      }
    };

    refreshTimeline();
    refreshWorker();
    refreshDiagrid();
    refreshGraph();
    refreshBaseline();
    refreshNasiko();
    // At most one request in flight per poller, so a slow service is not buried under overlapping polls.
    const single = (f: () => Promise<unknown>) => {
      let busy = false;
      return () => {
        if (busy) return;
        busy = true;
        f().finally(() => (busy = false));
      };
    };
    const timers = [
      setInterval(single(refreshNasiko), 3000),
      setInterval(single(refreshRing), 5000),
      setInterval(single(refreshTimeline), 2000),
      setInterval(single(refreshWorker), 1000),
      setInterval(single(refreshDiagrid), 2000),
      setInterval(single(refreshGraph), 3000),
      setInterval(single(refreshBaseline), 10_000),
    ];

    // SSE: chaos and heartbeats are applied directly; every other write just triggers a refetch.
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        refreshTimeline();
        refreshGraph();
        refreshRing();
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
    es.addEventListener("resolve", () => {
      refreshRing(true);
      refreshGraph();
    });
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

  const derived = useMemo(
    () =>
      derive({
        attempts: snap.attempts,
        chaos: snap.chaos,
        worker: snap.worker,
        diagrid: snap.diagrid,
        ledger: snap.ledger,
        nasiko: snap.nasiko,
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
            nasiko: snap.baseline.nasiko,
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
    // Intentional: latch the graph's size once, at the moment a crash is first seen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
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
    killAfterPayout: async () => {
      if (!live) return "Kill after payout needs the live system (not simulated)";
      try {
        await post(`${ORCH}/chaos/kill`, { point: "settle:after-payout", wf });
        return "Armed: kill right after the payout is written";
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
