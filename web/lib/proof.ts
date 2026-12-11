// The claims desk's headline numbers, measured from real runs in the current graph store (never typed in):
// investigator turns durable vs no-ledger (Nasiko's own count), the ring before/after identity resolution (Relate),
// and payouts exactly once (Relate). Each comes with the run a judge can open to check it.
import { GRAPH, fetchNasiko, fetchTimeline, getJson, normRun, type TimelineData } from "./api";
import type { Run } from "./types";

export type TurnsProof = { wf: string; claimId: string; turns: number; tokens: number; usd: number };
export type Proofs = {
  durable: TurnsProof | null; // crashed in investigate, re-executed step answered by the ledger
  naive: TurnsProof | null; // same claim, no ledger
  ring: { wf: string; claimId: string; members: number; score: number; exactMembers: number | null; exactScore: number | null; sweep?: boolean } | null;
  payout: { wf: string; claimId: string; amount: number; duplicateAttempts: number; crashed: boolean } | null;
};

const crashed = (t: TimelineData) => t.chaos.some((c) => /kill|crash/i.test(c.kind)) || new Set(t.attempts.map((a) => a.pid)).size > 1;

async function turnsOf(r: Run): Promise<TurnsProof | null> {
  const n = await fetchNasiko(r.wf).catch(() => null);
  const s = n?.available ? n.byStep.investigate : null;
  return s ? { wf: r.wf, claimId: r.claimId, turns: s.turns, tokens: s.tokens, usd: s.costUsd } : null;
}

export async function loadProofs(): Promise<Proofs> {
  const raw = await getJson<Record<string, unknown>[]>(`${GRAPH}/runs`);
  // Claim runs only (sweep parents/children have their own view), newest first, a handful at most.
  const runs = (Array.isArray(raw) ? raw : [])
    .filter((r) => !r.kind && !r.sweep)
    .map((r) => normRun(r))
    .filter((r): r is Run => !!r)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 10);
  const tl = new Map<string, TimelineData>();
  await Promise.all(runs.map((r) => fetchTimeline(r.wf).then((t) => tl.set(r.wf, t), () => {})));

  // Durable proof: crashed, and the re-executed investigate step was answered by the ledger.
  let durable: TurnsProof | null = null;
  for (const r of runs.filter((x) => x.mode === "durable")) {
    const t = tl.get(r.wf);
    if (!t || !crashed(t) || !t.attempts.some((a) => a.step === "investigate" && a.ledgerHit)) continue;
    if ((durable = await turnsOf(r))) break;
  }
  // No-ledger proof: same claim when possible, crashed, Nasiko counted its investigator turns.
  let naive: TurnsProof | null = null;
  const naiveRuns = runs.filter((x) => x.mode === "naive" && tl.get(x.wf) && crashed(tl.get(x.wf)!));
  for (const r of [...naiveRuns.filter((x) => x.claimId === durable?.claimId), ...naiveRuns.filter((x) => x.claimId !== durable?.claimId)]) {
    const p = await turnsOf(r);
    if (p && p.turns > 1) {
      naive = p;
      break;
    }
  }

  // Ring before/after identity resolution, for a claim whose run finished detect_ring. Read-only: the detector
  // (POST .../ring) also writes flags, so the desk uses GET .../ring when the graph service has it, else the flags
  // and ring score that run already wrote (then the exact-match figure is only on the case graph).
  let ring: Proofs["ring"] = null;
  const ringRun = runs.find((r) => r.wf === durable?.wf) ?? runs.find((r) => tl.get(r.wf)?.attempts.some((a) => a.step === "detect_ring" && a.endedAt));
  if (ringRun) {
    const g = await getJson<Record<string, unknown>>(`${GRAPH}/claims/${encodeURIComponent(ringRun.claimId)}/ring`).catch(() => null);
    if (g && Array.isArray(g.members) && g.members.length > 1)
      ring = {
        wf: ringRun.wf,
        claimId: ringRun.claimId,
        members: g.members.length,
        score: Number(g.score) || 0,
        exactMembers: Array.isArray(g.unresolvedMembers) ? g.unresolvedMembers.length : null,
        exactScore: g.unresolvedScore == null ? null : Number(g.unresolvedScore),
      };
    else {
      const cs = await getJson<{ id: string; flagged?: boolean; ringScore?: number | null }[]>(`${GRAPH}/claims`).catch(() => []);
      const me = cs.find((c) => c.id === ringRun.claimId);
      const members = me?.flagged && me.ringScore ? cs.filter((c) => c.flagged && c.ringScore === me.ringScore) : [];
      if (members.length > 1)
        ring = { wf: ringRun.wf, claimId: ringRun.claimId, members: members.length, score: me!.ringScore!, exactMembers: null, exactScore: null };
    }
  }

  // A soft demo reset removes the identity links, so until a run resolves them again the store shows only the
  // exact-match ring. Then use the ring a sweep run recorded on its Run node (members and score), and keep the
  // live exact-match count as the "before".
  if (!ring || (ring.exactMembers != null && ring.members <= ring.exactMembers)) {
    const sweep = (Array.isArray(raw) ? raw : [])
      .filter((r) => r.kind === "sweep" && Array.isArray(r.members) && (r.members as unknown[]).length > 1)
      .sort((a, b) => Number(b.startedAt) - Number(a.startedAt))[0];
    if (sweep)
      ring = {
        wf: String(sweep.wf),
        claimId: String(sweep.claimId),
        members: (sweep.members as unknown[]).length,
        score: Number(sweep.score) || 0,
        exactMembers: ring?.members ?? null,
        exactScore: ring?.score ?? null,
        sweep: true,
      };
  }

  // Payout: a run that settled its own claim.
  const settled = runs.filter((r) => {
    const t = tl.get(r.wf);
    return t?.payout && t.payout.claimId === r.claimId && t.attempts.some((a) => a.step === "settle" && a.endedAt);
  });
  // Strongest first: settle re-ran after a crash and the MERGE absorbed it, then any crash, then any payout.
  const pr = settled.find((r) => crashed(tl.get(r.wf)!) && tl.get(r.wf)!.payout!.duplicateAttempts > 0) ?? settled.find((r) => crashed(tl.get(r.wf)!)) ?? settled[0];
  const p = pr ? tl.get(pr.wf)!.payout! : null;
  const payout = pr && p ? { wf: pr.wf, claimId: pr.claimId, amount: p.amount, duplicateAttempts: p.duplicateAttempts, crashed: crashed(tl.get(pr.wf)!) } : null;

  return { durable, naive, ring, payout };
}
