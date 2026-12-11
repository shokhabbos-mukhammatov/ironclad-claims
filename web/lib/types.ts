// Shapes from CONTRACT.md (graph service :7400, orchestrator :8002), after normalization (timestamps -> epoch ms).

export const STEPS = [
  "ingest_claim",
  "intake",
  "detect_ring",
  "investigate",
  "adjuster_gate",
  "settle",
  "notify",
] as const;
export type Step = (typeof STEPS)[number];
export type Mode = "durable" | "naive";

export type Run = { wf: string; claimId: string; mode: Mode; startedAt: number };

export type Attempt = {
  id: string;
  wf: string;
  step: string;
  attempt: number;
  pid: number | null;
  startedAt: number;
  endedAt: number | null;
  status: string; // backend free text: "running" | "ok" | "failed" | ...
  tokensIn: number;
  tokensOut: number;
  ledgerHit: boolean;
  note: string;
};

export type LedgerEntry = {
  key: string;
  status: string;
  resultJson: string | null;
  owner: string | null;
  createdAt: number | null;
  completedAt: number | null;
};

export type Decision = { id: string; outcome: string; rationale: string; createdAt: number | null };
export type Payout = {
  claimId: string;
  amount: number;
  approvedBy: string;
  createdAt: number | null;
  duplicateAttempts: number;
};
export type Evidence = { id: string; kind: string; text: string; step: string };

export type ChaosEvent = { kind: string; detail: string; at: number; pid: number | null };

export type WorkerState = {
  pid: number | null;
  alive: boolean;
  lastBeat: number | null;
  downSince: number | null; // first moment we saw it dead
};

export type DiagridState = {
  status: string; // RUNNING | COMPLETED | FAILED | ... (whatever the orchestrator relays)
  currentStep: string | null;
  reachable: boolean; // false while the orchestrator process is dead
  checkedAt: number;
};

export type ClaimSummary = {
  id: string;
  amount: number;
  type: string;
  status: string;
  narrative: string;
  flagged: boolean;
};

export type GraphNode = { id: string; label: string; caption: string; props: Record<string, unknown> };
export type GraphEdge = { id: string; from: string; to: string; type: string };
export type CaseGraph = { nodes: GraphNode[]; edges: GraphEdge[] };
export type Ring = {
  members: string[];
  links: { from: string; to: string; via: string; kind: string }[];
  score: number;
  explanation: string;
};

export type Baseline = { wf: string; attempts: Attempt[]; payout: Payout | null; startedAt: number; recorded: boolean };

export type Snapshot = {
  source: "live" | "mock";
  wf: string;
  run: Run | null;
  claim: ClaimSummary | null;
  attempts: Attempt[];
  ledger: LedgerEntry[];
  decisions: Decision[];
  payout: Payout | null;
  evidence: Evidence[];
  worker: WorkerState;
  diagrid: DiagridState | null;
  chaos: ChaosEvent[];
  graph: CaseGraph | null;
  ring: Ring | null;
  baseline: Baseline | null;
  graphServiceUp: boolean;
};
