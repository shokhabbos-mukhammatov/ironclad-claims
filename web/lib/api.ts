// Thin clients for the graph service (:7400, never killed) and the orchestrator (:8002, killed on purpose).
// Everything coming back is normalized here, so the UI never trusts field names/types blindly.
import type {
  Attempt,
  CaseGraph,
  ChaosEvent,
  ClaimSummary,
  Decision,
  Evidence,
  LedgerEntry,
  Mode,
  NasikoRun,
  Payout,
  Ring,
  Run,
} from "./types";

export const GRAPH = process.env.NEXT_PUBLIC_GRAPH_URL ?? "http://localhost:7400";
export const ORCH = process.env.NEXT_PUBLIC_ORCH_URL ?? "http://localhost:8002";
export const NASIKO = process.env.NEXT_PUBLIC_NASIKO_URL ?? "http://localhost:8080";
export const diagridUrl = (wf: string) =>
  `https://catalyst.diagrid.io/workflows/ironclad-orchestrator/${encodeURIComponent(wf)}?project=default`;

export async function getJson<T = unknown>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...init?.headers } : init?.headers,
    // Generous: the graph service can be slow under load, and a timeout reads as "unreachable" on stage.
    signal: AbortSignal.timeout(init?.timeoutMs ?? 6000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

export const post = <T = unknown>(url: string, body: unknown, timeoutMs = 4000) =>
  getJson<T>(url, { method: "POST", body: JSON.stringify(body ?? {}), timeoutMs });

/** epoch seconds, epoch ms, or ISO string -> epoch ms. ISO without an offset is taken as UTC (Python utcnow()). */
export function toMs(v: unknown): number | null {
  if (v == null || v === "") return null;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const s = String(v);
  if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
  const iso = /T\d\d:\d\d/.test(s) && !/(Z|[+-]\d\d:?\d\d)$/.test(s) ? `${s}Z` : s;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

type Raw = Record<string, unknown>;
const str = (v: unknown, d = "") => (v == null ? d : String(v));
const num = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const numOrNull = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export function normAttempt(r: Raw): Attempt {
  return {
    id: str(r.id ?? r.attemptId ?? `${r.wf}:${r.step}:${r.attempt}`),
    wf: str(r.wf),
    step: str(r.step),
    attempt: num(r.attempt, 1),
    pid: numOrNull(r.pid),
    startedAt: toMs(r.startedAt) ?? Date.now(),
    endedAt: toMs(r.endedAt),
    status: str(r.status, r.endedAt ? "ok" : "running"),
    tokensIn: num(r.tokensIn),
    tokensOut: num(r.tokensOut),
    ledgerHit: r.ledgerHit === true || r.ledgerHit === "true",
    note: str(r.note),
  };
}

const normLedger = (r: Raw): LedgerEntry => ({
  key: str(r.key),
  status: str(r.status),
  resultJson: r.resultJson == null ? null : typeof r.resultJson === "string" ? r.resultJson : JSON.stringify(r.resultJson),
  owner: r.owner == null ? null : str(r.owner),
  createdAt: toMs(r.createdAt),
  completedAt: toMs(r.completedAt),
});

const normPayout = (r: Raw | null | undefined): Payout | null =>
  r && Object.keys(r).length
    ? {
        claimId: str(r.claimId),
        amount: num(r.amount),
        approvedBy: str(r.approvedBy),
        createdAt: toMs(r.createdAt),
        duplicateAttempts: num(r.duplicateAttempts),
      }
    : null;

export const normRun = (r: Raw | null | undefined): Run | null =>
  r && r.wf
    ? { wf: str(r.wf), claimId: str(r.claimId), mode: (r.mode === "naive" ? "naive" : "durable") as Mode, startedAt: toMs(r.startedAt) ?? Date.now() }
    : null;

export const normClaim = (r: Raw): ClaimSummary => ({
  id: str(r.id),
  amount: num(r.amount),
  type: str(r.type, "claim"),
  status: str(r.status, "open"),
  narrative: str(r.narrative),
  flagged: r.flagged === true,
});

/** Chaos rows/events: {kind, wf, detail: {pid, duringStep} | JSON text, ts}. The orchestrator posts "kill" right before dying. */
export function normChaos(r: Raw, fallbackTs?: unknown): ChaosEvent {
  let det: unknown = r.detail;
  if (typeof det === "string") {
    try {
      det = JSON.parse(det);
    } catch {
      /* plain text detail */
    }
  }
  const o = det && typeof det === "object" ? (det as Raw) : {};
  const pid = numOrNull(o.pid ?? r.pid);
  const during = o.duringStep ? ` during ${o.duringStep}` : "";
  return {
    kind: str(r.kind, "kill"),
    detail: typeof det === "string" && det ? det : `pid ${pid ?? "?"} killed${during}`,
    at: toMs(r.ts ?? r.at ?? fallbackTs) ?? Date.now(),
    pid,
  };
}

export type TimelineData = {
  run: Run | null;
  attempts: Attempt[];
  ledger: LedgerEntry[];
  decisions: Decision[];
  payout: Payout | null;
  evidence: Evidence[];
  chaos: ChaosEvent[];
};

export async function fetchTimeline(wf: string): Promise<TimelineData> {
  const t = await getJson<Raw>(`${GRAPH}/runs/${encodeURIComponent(wf)}/timeline`);
  const arr = (v: unknown) => (Array.isArray(v) ? (v as Raw[]) : []);
  return {
    run: normRun(t?.run as Raw),
    attempts: arr(t?.attempts).map(normAttempt),
    ledger: arr(t?.ledger).map(normLedger),
    decisions: arr(t?.decisions).map((d) => ({
      id: str(d.id),
      outcome: str(d.outcome),
      rationale: str(d.rationale),
      createdAt: toMs(d.createdAt),
    })),
    payout: normPayout(t?.payout as Raw),
    evidence: arr(t?.evidence).map((e) => ({ id: str(e.id), kind: str(e.kind), text: str(e.text), step: str(e.step) })),
    chaos: arr(t?.chaos).map((c) => normChaos(c)),
  };
}

/** Evidence/Decision nodes from other runs of the same claim are dropped: the panel shows this run's case file. */
export async function fetchGraph(claimId: string, wf?: string): Promise<CaseGraph> {
  // hops=4 reaches resolved phone/address variants: claim -> person/phone -> SAME_AS -> variant -> other claim.
  const g = await getJson<Raw>(`${GRAPH}/claims/${encodeURIComponent(claimId)}/graph?hops=4`);
  const nodes = (Array.isArray(g?.nodes) ? (g.nodes as Raw[]) : []).map((n) => ({
    id: str(n.id),
    label: str(n.label ?? (Array.isArray(n.labels) ? n.labels[0] : ""), "Node"),
    caption: str(n.caption ?? n.id),
    props: (n.props as Record<string, unknown>) ?? {},
  }));
  const mine = (n: (typeof nodes)[number]) => !wf || !["Evidence", "Decision"].includes(n.label) || n.props.wf == null || n.props.wf === wf;
  const kept = nodes.filter(mine);
  const ids = new Set(kept.map((n) => n.id));
  const edges = (Array.isArray(g?.edges) ? (g.edges as Raw[]) : [])
    .map((e) => ({
      id: str(e.id ?? `${e.from}-${e.type}-${e.to}`),
      from: str(e.from),
      to: str(e.to),
      type: str(e.type),
      props: (e.props as Record<string, unknown>) ?? {},
    }))
    .filter((e) => ids.has(e.from) && ids.has(e.to));
  return { nodes: kept, edges };
}

export async function fetchRing(claimId: string): Promise<Ring> {
  // Read-only GET: same answer as POST, but polling must not rewrite ring flags or broadcast a ring event.
  const r = await getJson<Raw>(`${GRAPH}/claims/${encodeURIComponent(claimId)}/ring`);
  const links = Array.isArray(r?.links)
    ? (r.links as Raw[]).map((l) => ({
        from: str(l.from),
        to: str(l.to),
        via: str(l.via),
        kind: str(l.kind),
        resolved: l.resolved === true,
        resolvedVia: l.resolvedVia == null ? null : str(l.resolvedVia),
      }))
    : [];
  const variants = new Set<string>();
  for (const l of links) [l.via, l.resolvedVia].forEach((v) => v && variants.add(v));
  for (const sh of Array.isArray(r?.shared) ? (r.shared as Raw[]) : []) {
    if (sh.via) variants.add(str(sh.via));
    if (Array.isArray(sh.variants)) (sh.variants as unknown[]).forEach((v) => variants.add(str(v)));
  }
  return {
    members: Array.isArray(r?.members) ? (r.members as unknown[]).map((m) => str(m)) : [],
    links,
    score: num(r?.score),
    explanation: str(r?.explanation),
    unresolvedScore: numOrNull(r?.unresolvedScore),
    unresolvedMembers: Array.isArray(r?.unresolvedMembers) ? (r.unresolvedMembers as unknown[]).map((m) => str(m)) : null,
    variants: [...variants],
  };
}

export async function fetchNasiko(wf: string): Promise<NasikoRun> {
  const n = await getJson<Raw>(`${GRAPH}/runs/${encodeURIComponent(wf)}/nasiko`, { timeoutMs: 6000 });
  const step = (v: unknown) => {
    const o = (v ?? {}) as Raw;
    return { turns: num(o.turns), tokens: num(o.tokens), costUsd: num(o.costUsd) };
  };
  const byStep: NasikoRun["byStep"] = {};
  for (const [k, v] of Object.entries((n?.byStep as Raw) ?? {})) byStep[k] = step(v);
  return {
    available: n?.available === true,
    sessionUrl: n?.sessionUrl ? str(n.sessionUrl) : null,
    turns: (Array.isArray(n?.turns) ? (n.turns as Raw[]) : []).map((t) => ({
      step: str(t.step),
      role: str(t.role),
      tokens: num(t.tokens),
      costUsd: num(t.costUsd),
      calls: num(t.calls, 1),
      turnStart: toMs(t.turnStart) ?? 0,
    })),
    byStep,
    totals: step(n?.totals),
  };
}

/** wf = claim-<claimId>-<runId>; claim ids may contain dashes. */
export const claimFromWf = (wf: string) => wf.match(/^claim-(.+)-[^-]+$/)?.[1] ?? null;
