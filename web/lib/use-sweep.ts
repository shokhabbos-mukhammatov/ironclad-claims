"use client";
// Feeds the ring sweep view. Live: polls the graph service (never killed) for the sweep and every child's timeline,
// and the orchestrator for the parent's Diagrid status (expected to fail while the worker is dead). Mock only with
// ?mock=1: never as a silent fallback.
import { useEffect, useMemo, useState } from "react";
import { GRAPH, ORCH, fetchNasiko, fetchTimeline, getJson, toMs } from "./api";
import { MOCK_RING, createSweepSim, deriveSweep, fetchSweep, type Sweep, type SweepChild, type SweepKid } from "./sweep";
import type { WorkerState } from "./types";

export type SweepError = { kind: "not_found" | "unreachable"; message: string };
export type ParentStatus = { status: string; reachable: boolean };

const blank = (c: SweepChild): SweepKid => ({ ...c, run: null, attempts: [], ledger: [], chaos: [], nasiko: null });

export function useSweep(wf: string, opts: { forceMock: boolean; claimId: string | null }) {
  const { forceMock, claimId } = opts;
  const [sweep, setSweep] = useState<Sweep | null>(null);
  const [kids, setKids] = useState<Record<string, SweepKid>>({});
  const [worker, setWorker] = useState<WorkerState>({ pid: null, alive: false, lastBeat: null, downSince: null });
  const [parent, setParent] = useState<ParentStatus | null>(null);
  const [error, setError] = useState<SweepError | null>(null);
  const [amounts, setAmounts] = useState<Record<string, number>>({});
  const [now, setNow] = useState(() => Date.now());

  // ---------- mock ----------
  useEffect(() => {
    if (!forceMock) return;
    const sim = createSweepSim({ wf, claimId, start: Date.now() });
    const id = setInterval(() => {
      const t = Date.now();
      sim.tick(t);
      const s = sim.snapshot(t);
      setSweep(s.sweep);
      setKids(Object.fromEntries(s.kids.map((k) => [k.wf, k])));
      setWorker(s.worker);
      setParent({ status: s.status, reachable: s.worker.alive });
      setAmounts(MOCK_RING);
      setNow(t);
    }, 150);
    return () => clearInterval(id);
  }, [forceMock, wf, claimId]);

  // ---------- live ----------
  useEffect(() => {
    if (forceMock) return;
    let stop = false;
    let children: SweepChild[] = [];
    const patch = (c: SweepChild, p: Partial<SweepKid>) => setKids((ks) => ({ ...ks, [c.wf]: { ...(ks[c.wf] ?? blank(c)), ...p } }));

    const refreshSweep = async () => {
      try {
        const s = await fetchSweep(wf);
        if (stop) return;
        children = s.children;
        setSweep(s);
        setError(null);
      } catch (e) {
        // 404 = the sweep API is not live yet (or no such sweep); keep polling so the page lights up when it lands.
        const message = (e as Error).message;
        if (!stop) setError({ kind: /^404/.test(message) ? "not_found" : "unreachable", message });
      }
    };
    const refreshTimelines = () =>
      Promise.all(
        children.map(async (c) => {
          try {
            const t = await fetchTimeline(c.wf);
            if (!stop) patch(c, { run: t.run, attempts: t.attempts, ledger: t.ledger, chaos: t.chaos });
          } catch {
            /* 404 until the child registers its Run; otherwise keep what we have */
          }
        }),
      );
    const refreshNasiko = () =>
      Promise.all(
        children.map(async (c) => {
          try {
            const n = await fetchNasiko(c.wf);
            if (!stop) patch(c, { nasiko: n });
          } catch {
            /* derive() falls back to Relate attempts */
          }
        }),
      );
    const refreshWorker = async () => {
      try {
        const w = await getJson<Record<string, unknown>>(`${GRAPH}/worker/status`, { timeoutMs: 4000 });
        if (stop) return;
        const alive = w?.alive === true;
        const lastBeat = toMs(w?.lastBeat);
        setWorker((s) => ({
          pid: w?.pid == null ? s.pid : Number(w.pid),
          alive,
          lastBeat,
          downSince: alive ? null : (s.downSince ?? lastBeat ?? Date.now()),
        }));
      } catch {
        /* graph service hiccup: keep the last worker state */
      }
    };
    const refreshParent = async () => {
      try {
        const d = await getJson<Record<string, unknown>>(`${ORCH}/runs/${encodeURIComponent(wf)}`, { timeoutMs: 1500 });
        const status = String(d?.status ?? d?.runtimeStatus ?? "UNKNOWN").replace(/^ORCHESTRATION_STATUS_/, "");
        if (!stop) setParent({ status, reachable: true });
      } catch (e) {
        // Expected while the orchestrator is dead: keep the last known status, marked stale.
        if (stop) return;
        if (/^404/.test((e as Error).message)) setParent({ status: "NOT FOUND", reachable: true });
        else setParent((p) => (p ? { ...p, reachable: false } : null));
      }
    };
    getJson<Record<string, unknown>[]>(`${GRAPH}/claims`)
      .then((cs) => !stop && setAmounts(Object.fromEntries((Array.isArray(cs) ? cs : []).map((c) => [String(c.id), Number(c.amount) || 0]))))
      .catch(() => {});

    // At most one request in flight per poller, so a slow service is not buried under overlapping polls.
    const single = (f: () => Promise<unknown>) => {
      let busy = false;
      return () => {
        if (busy) return;
        busy = true;
        f().finally(() => (busy = false));
      };
    };
    const pollSweep = single(() => refreshSweep().then(refreshTimelines));
    pollSweep();
    refreshWorker();
    refreshParent();
    const timers = [
      setInterval(pollSweep, 2000),
      setInterval(single(refreshNasiko), 4000),
      setInterval(single(refreshWorker), 1000),
      setInterval(single(refreshParent), 2000),
      setInterval(() => setNow(Date.now()), 250),
    ];
    return () => {
      stop = true;
      timers.forEach(clearInterval);
    };
  }, [forceMock, wf]);

  const view = useMemo(
    () => (sweep ? deriveSweep({ sweep, kids: Object.values(kids), worker, now, amounts }) : null),
    [sweep, kids, worker, now, amounts],
  );
  return { sweep, view, worker, parent, error, now };
}
