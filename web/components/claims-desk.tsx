"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, ArrowUpRight, Car, FileText, House, Loader2, Network, PlayCircle, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GRAPH, ORCH, getJson, normClaim, normRun, post } from "@/lib/api";
import { fmtTok } from "@/lib/derive";
import { MOCK_CLAIMS } from "@/lib/mock";
import { loadProofs, type Proofs } from "@/lib/proof";
import type { ClaimSummary, Mode, Run } from "@/lib/types";
import { cn } from "@/lib/utils";
import { SearchPill } from "@/components/rail";
import { BorderBeam } from "@/components/ui/border-beam";
import { Brand, Dot, Led, MockBanner, Panel, Pill, money } from "@/components/ui-bits";

const REPO = "https://github.com/shokhabbos-mukhammatov/ironclad-claims/blob/main";
type State = "checking" | "ok" | "warn" | "down";
type Check = { label: string; state: State; detail: string };
type Sweep = { wf: string; claimId: string; startedAt: number };
const FILTERS: { key: string; label: string; test: (c: ClaimSummary) => boolean }[] = [
  { key: "all", label: "All", test: () => true },
  { key: "ring", label: "Ring", test: (c) => c.flagged },
  { key: "open", label: "Open", test: (c) => c.status === "open" },
  { key: "big", label: "≥ $10k", test: (c) => c.amount >= 10_000 },
];
const TONE: Record<State, "ok" | "run" | "crash" | "muted"> = { ok: "ok", warn: "run", down: "crash", checking: "muted" };

// Preflight: everything the live demo depends on, checked from this browser every 5 s.
function usePreflight(enabled: boolean) {
  const [checks, setChecks] = useState<Record<"graph" | "orch" | "nasiko" | "agents", Check>>({
    graph: { label: "Graph service · Relate", state: "checking", detail: ":7400" },
    orch: { label: "Orchestrator · Diagrid worker", state: "checking", detail: ":8002" },
    nasiko: { label: "Nasiko", state: "checking", detail: "via the graph service" },
    agents: { label: "Agents in Nasiko", state: "checking", detail: "intake · investigator · communicator" },
  });
  useEffect(() => {
    if (!enabled) return;
    const set = (k: keyof typeof checks, state: State, detail: string) => setChecks((c) => ({ ...c, [k]: { ...c[k], state, detail } }));
    const run = () => {
      getJson<{ nodeCount?: number }>(`${GRAPH}/health`, { timeoutMs: 4000 })
        .then((h) => set("graph", "ok", `${(h?.nodeCount ?? 0).toLocaleString()} nodes in the store`))
        .catch(() => set("graph", "down", "unreachable on :7400"));
      getJson<{ pid?: number; agents?: string }>(`${ORCH}/health`, { timeoutMs: 2500 })
        .then((h) =>
          h?.agents === "nasiko" ? set("orch", "ok", `pid ${h.pid} · agents via Nasiko`) : set("orch", "warn", `pid ${h?.pid} · agents=${h?.agents ?? "?"}, not Nasiko`),
        )
        .catch(() => set("orch", "down", "down on :8002 (expected only mid-crash)"));
      getJson<{ available?: boolean; error?: string; agents?: { role: string; status: string }[] }>(`${GRAPH}/health/nasiko`, { timeoutMs: 8000 })
        .then((n) => {
          const agents = Array.isArray(n?.agents) ? n.agents : [];
          const up = agents.filter((a) => /running|ready|up/i.test(a.status));
          if (n?.available) set("nasiko", "ok", "router + session records reachable");
          else set("nasiko", "down", (n?.error ?? "unavailable").slice(0, 60));
          set("agents", !n?.available ? "down" : up.length === 3 ? "ok" : "warn", agents.length ? `${up.length}/${agents.length} running · ${agents.map((a) => a.role).join(", ")}` : "none deployed");
        })
        .catch((e) => {
          set("nasiko", "down", /^404/.test((e as Error).message) ? "no /health/nasiko on this graph service" : "no answer");
          set("agents", "checking", "unknown");
        });
    };
    run();
    const id = setInterval(run, 5000);
    return () => clearInterval(id);
  }, [enabled]);
  return Object.values(checks);
}

function ProofCard({
  live,
  value,
  label,
  sub,
  links,
  tone,
}: {
  live: boolean | null;
  value: string;
  label: string;
  sub: React.ReactNode;
  links: { href: string; text: string; external?: boolean }[];
  tone: string;
}) {
  return (
    <div className="relative flex flex-col overflow-hidden rounded-2xl bg-panel px-5 py-4 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.07)]">
      {live && <BorderBeam size={90} duration={8} colorFrom="#e78728" colorTo="#34d399" borderWidth={1.5} />}
      <div className="flex items-center gap-2 text-[0.72rem] font-semibold uppercase tracking-[0.12em]">
        {live === null ? (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="size-3 animate-spin" aria-hidden /> measuring
          </span>
        ) : live ? (
          <span className="flex items-center gap-1.5 text-ok">
            <Dot tone="ok" /> measured live, this store
          </span>
        ) : (
          <span className="text-muted-foreground">recorded Dec 11 · not in this store yet</span>
        )}
      </div>
      <div className={cn("num mt-1 text-[3rem] leading-none font-bold tracking-tight", tone)}>{value}</div>
      <div className="mt-1.5 text-[1.05rem] leading-snug font-semibold">{label}</div>
      <div className="mt-1 flex-1 text-[0.88rem] leading-snug text-neutral-300">{sub}</div>
      <div className="mt-3 flex flex-wrap gap-2">
        {links.map((l) =>
          l.external ? (
            <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2.5 py-1 text-[0.85rem] font-semibold ring-1 ring-white/10 outline-none hover:bg-white/[0.1] focus-visible:ring-2 focus-visible:ring-ring">
              {l.text} <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          ) : (
            <Link key={l.href} href={l.href} className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2.5 py-1 text-[0.85rem] font-semibold ring-1 ring-white/10 outline-none hover:bg-white/[0.1] focus-visible:ring-2 focus-visible:ring-ring">
              {l.text} <ArrowRight className="size-3.5" aria-hidden />
            </Link>
          ),
        )}
      </div>
    </div>
  );
}

const runHref = (wf: string, claimId: string, mode?: Mode) => `/runs/${encodeURIComponent(wf)}?claim=${encodeURIComponent(claimId)}${mode ? `&mode=${mode}` : ""}`;
const README_RESULT = { href: `${REPO}/README.md#the-result-measured-on-december-11-2026`, text: "README results", external: true };

function Headline({ p }: { p: Proofs | null | undefined }) {
  const turns = p?.durable && p.naive ? p : null;
  return (
    <div className="mt-7 grid grid-cols-1 gap-4 lg:grid-cols-3">
      <ProofCard
        live={p === undefined ? null : !!turns}
        value={turns ? `${turns.durable!.turns} vs ${turns.naive!.turns}` : "1 vs 2"}
        label="investigator turns for the same crash"
        tone="text-ok"
        sub={
          turns ? (
            <>
              Worker killed mid-investigation. With the Relate ledger the agent&apos;s finished turn is reused ({fmtTok(turns.durable!.tokens)} tok); without it the
              step is paid again ({fmtTok(turns.naive!.tokens)} tok). Counted by Nasiko, not by us.
            </>
          ) : (
            "Worker killed mid-investigation: 1 investigator turn with the Relate ledger, 2 without it. Counted by Nasiko."
          )
        }
        links={
          turns
            ? [
                { href: runHref(turns.durable!.wf, turns.durable!.claimId, "durable"), text: "durable run" },
                { href: runHref(turns.naive!.wf, turns.naive!.claimId, "naive"), text: "no-ledger run" },
              ]
            : [README_RESULT]
        }
      />
      <ProofCard
        live={p === undefined ? null : !!p?.ring}
        value={`${p?.ring?.members ?? 5} claims`}
        label="fraud ring found only after identity resolution"
        tone="text-fraud"
        sub={
          p?.ring ? (
            <>
              {p.ring.exactMembers != null && p.ring.exactScore != null
                ? `Exact matching sees ${p.ring.exactMembers} claims (score ${p.ring.exactScore.toFixed(2)}). `
                : "Exact matching alone sees only part of it (before/after on the case graph). "}
              Resolving near-duplicate phones, IBANs, shops and people (SAME_AS in Relate) reveals {p.ring.members} (score {p.ring.score.toFixed(2)}).
            </>
          ) : (
            "Exact matching sees 2 claims; resolving near-duplicate phones, IBANs, shops and people (SAME_AS in Relate) reveals 5."
          )
        }
        links={p?.ring ? [{ href: runHref(p.ring.wf, p.ring.claimId), text: "see the case graph" }] : [README_RESULT]}
      />
      <ProofCard
        live={p === undefined ? null : !!p?.payout}
        value="1 payout"
        label={p?.payout?.crashed === false ? "exactly once" : "exactly once, through a worker crash"}
        tone="text-foreground"
        sub={
          p?.payout ? (
            <>
              {money(p.payout.amount)} on {p.payout.claimId}, approved by the adjuster. Payouts are a MERGE on claimId:{" "}
              {p.payout.duplicateAttempts} duplicate attempt{p.payout.duplicateAttempts === 1 ? "" : "s"} absorbed.
            </>
          ) : (
            "$35,200 on CLM-1011: killed, resumed, approved, exactly one payout record."
          )
        }
        links={p?.payout ? [{ href: runHref(p.payout.wf, p.payout.claimId), text: "the run" }] : [README_RESULT]}
      />
    </div>
  );
}

export function ClaimsDesk({ forceMock, focus = null }: { forceMock: boolean; focus?: string | null }) {
  const router = useRouter();
  const [graphUp, setGraphUp] = useState<boolean | null>(forceMock ? false : null);
  const [everUp, setEverUp] = useState(false);
  const [claims, setClaims] = useState<ClaimSummary[] | null>(forceMock ? MOCK_CLAIMS : null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [sweeps, setSweeps] = useState<Sweep[]>([]);
  const [proofs, setProofs] = useState<Proofs | null | undefined>(forceMock ? null : undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState("all");
  const [error, setError] = useState<string | null>(null);
  const checks = usePreflight(!forceMock);
  // Mock only when asked (?mock=1) or when the graph service never answered since this page opened. Once it has
  // answered, an outage shows up red in the preflight instead of silently swapping in simulated runs.
  const mock = forceMock || (!everUp && graphUp === false);
  const shown = (claims ?? []).filter(FILTERS.find((f) => f.key === filter)!.test);
  const latest = new Map<string, Run>();
  for (const r of runs) if (!latest.has(r.claimId)) latest.set(r.claimId, r); // runs are newest first

  useEffect(() => {
    if (forceMock) return;
    const load = async () => {
      try {
        const cs = await getJson<Record<string, unknown>[]>(`${GRAPH}/claims`);
        setClaims((Array.isArray(cs) ? cs : []).map(normClaim));
        setGraphUp(true);
        setEverUp(true);
        const rs = await getJson<Record<string, unknown>[]>(`${GRAPH}/runs`).catch(() => []);
        const list = Array.isArray(rs) ? rs : [];
        setRuns(
          list
            .filter((r) => !r.kind && !r.sweep) // sweep parents and children are listed as sweeps
            .map((r) => normRun(r))
            .filter((r): r is Run => !!r)
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, 10),
        );
        const ss = await getJson<Record<string, unknown>[]>(`${GRAPH}/sweeps`).catch(() => []);
        setSweeps((Array.isArray(ss) ? ss : []).slice(0, 4).map((s) => ({ wf: String(s.wf), claimId: String(s.claimId ?? ""), startedAt: Number(s.startedAt) || 0 })));
      } catch {
        setGraphUp(false);
        setClaims((c) => c ?? MOCK_CLAIMS);
      }
    };
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [forceMock]);

  // ?focus=<claim> (from Ctrl+K): bring that row into view once the queue has loaded.
  const loaded = !!claims;
  useEffect(() => {
    if (focus && loaded) document.getElementById(`claim-${focus}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focus, loaded]);

  // Headline numbers: measured once on load, then every 30 s (they only change when a run finishes).
  useEffect(() => {
    if (forceMock) return;
    const measure = () => loadProofs().then(setProofs, () => setProofs((p) => p ?? null));
    measure();
    const id = setInterval(measure, 30_000);
    return () => clearInterval(id);
  }, [forceMock]);

  const investigate = async (c: ClaimSummary, mode: Mode) => {
    setError(null);
    if (mock) {
      // eslint-disable-next-line react-hooks/purity -- runs in a click handler, not during render
      router.push(`/runs/claim-${c.id}-${mode === "naive" ? "naive" : "demo"}${Date.now().toString(36).slice(-4)}?mock=1&mode=${mode}&claim=${c.id}`);
      return;
    }
    setBusy(`${c.id}:${mode}`);
    try {
      const r = await post<{ wf?: string }>(`${ORCH}/claims/${encodeURIComponent(c.id)}/investigate`, { mode }, 8000);
      if (!r?.wf) throw new Error("orchestrator returned no wf");
      router.push(`/runs/${encodeURIComponent(r.wf)}?mode=${mode}&claim=${encodeURIComponent(c.id)}`);
    } catch (e) {
      setError(`Could not start the investigation: ${(e as Error).message}. Is the orchestrator running on :8002?`);
      setBusy(null);
    }
  };

  const sweep = async (c: ClaimSummary) => {
    setError(null);
    if (mock) return router.push(`/sweeps/sweep-${c.id}-mock?mock=1&claim=${encodeURIComponent(c.id)}`);
    setBusy(`${c.id}:sweep`);
    try {
      const r = await post<{ wf?: string }>(`${ORCH}/claims/${encodeURIComponent(c.id)}/sweep`, {}, 8000);
      if (!r?.wf) throw new Error("orchestrator returned no wf");
      router.push(`/sweeps/${encodeURIComponent(r.wf)}?claim=${encodeURIComponent(c.id)}`);
    } catch (e) {
      setError(`Could not start the ring sweep: ${(e as Error).message}. Is the orchestrator running on :8002?`);
      setBusy(null);
    }
  };

  return (
    <main className="min-h-screen pb-16">
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-canvas/85 backdrop-blur-md">
        {mock && (
          <MockBanner
            reason={forceMock ? "?mock=1 in the address bar." : "The graph service on :7400 has not answered since this page opened: sample claims shown, re-checking every 5 s."}
            liveHref={forceMock ? "/" : undefined}
          />
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-6 py-2.5">
          <Brand />
          <span className="text-[0.85rem] text-muted-foreground">Claims desk</span>
          <SearchPill />
          {!forceMock && (
            <ul className="ml-auto flex flex-wrap items-center gap-2" aria-label="Preflight checks">
              <li className="text-[0.72rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">Preflight</li>
              {checks.map((c) => (
                <li key={c.label}>
                  <Pill tone={c.state === "checking" ? "muted" : TONE[c.state] === "run" ? "run" : TONE[c.state]} title={c.detail} className="py-1">
                    <Dot tone={TONE[c.state]} pulse={c.state === "down"} />
                    <span className="font-semibold">{c.label}</span>
                    <span className="hidden font-normal opacity-80 2xl:inline">· {c.detail}</span>
                    <span className="sr-only">
                      {c.state}: {c.detail}
                    </span>
                  </Pill>
                </li>
              ))}
            </ul>
          )}
        </div>
      </header>

      <section className="hero-ember px-6 pt-9 pb-8">
        <p className="text-[0.8rem] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Diagrid · CrewAI · Relate by Neo4j · Nasiko</p>
        <motion.h1 initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="mt-2 max-w-[60rem] text-[2.4rem] leading-[1.1] font-semibold tracking-tight">
          AI agents investigate insurance fraud, get killed mid-investigation, and still finish <span className="text-ok">every claim exactly once</span>.
        </motion.h1>
        <p className="mt-3 text-[1.05rem] text-neutral-300">No claim lost · no LLM work paid twice · no payout made twice — on at-least-once infrastructure.</p>
        <Headline p={proofs} />
      </section>

      {error && (
        <div className="mx-6 mb-4 rounded-lg border border-crash/40 bg-crash/10 px-4 py-3 text-[0.9rem] text-red-200" role="alert">
          {error}
        </div>
      )}

      <div className="grid grid-cols-12 gap-5 px-6">
        <Panel
          title="Claim queue"
          className="col-span-12 xl:col-span-8"
          meta={
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter claims">
              {FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  aria-pressed={filter === f.key}
                  onClick={() => setFilter(f.key)}
                  className={cn(
                    "h-8 rounded-full px-3.5 text-[0.8rem] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ember active:scale-[0.97]",
                    filter === f.key ? "bg-[#fafafa] text-[#0a0a0a]" : "bg-raised text-[#a1a1a1] hover:text-foreground",
                  )}
                >
                  {f.label}
                  <span className="num ml-1.5 opacity-60">{(claims ?? []).filter(f.test).length}</span>
                </button>
              ))}
            </div>
          }
          bodyClassName="p-0"
        >
          {!claims && (
            <div className="flex flex-col gap-px p-px" aria-label="Loading claims">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="skeleton h-16" />
              ))}
            </div>
          )}
          <ul>
            {shown.map((c, i) => {
              const tier = c.flagged ? "ring" : c.amount >= 25_000 ? "high" : c.amount >= 10_000 ? "med" : "low";
              const pips = c.amount >= 25_000 ? 3 : c.amount >= 10_000 ? 2 : 1;
              const Icon = /auto|car|vehicle/i.test(c.type) ? Car : /property|home|house|fire|water/i.test(c.type) ? House : FileText;
              const last = latest.get(c.id);
              return (
                <motion.li
                  key={c.id}
                  id={`claim-${c.id}`}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: Math.min(i, 12) * 0.025 }}
                  className={cn(
                    "group relative grid scroll-mt-24 grid-cols-[2.5rem_6.5rem_7rem_minmax(0,1fr)_auto] items-center gap-x-4 border-b border-white/[0.05] px-4 py-3 last:border-0 hover:bg-white/[0.025]",
                    "before:absolute before:inset-y-2 before:left-0 before:w-[2px] before:rounded-full before:bg-ember before:opacity-0 before:transition-opacity hover:before:opacity-100",
                    focus === c.id && "bg-ember/[0.06] shadow-[inset_0_0_0_1px_rgb(231_135_40/0.35)]",
                  )}
                >
                  <span className={cn("tier-thumb grid size-8 place-items-center", `tier-${tier}`)} title={tier === "ring" ? "suspected fraud ring" : `${tier} value`}>
                    <Icon className="size-4 text-white/80" aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <div className={cn("font-mono text-[0.95rem] font-semibold", c.flagged && "text-fraud")}>{c.id}</div>
                    <div className="truncate text-[0.75rem] text-[#8a8a8a] capitalize">{c.status.replaceAll("-", " ")}</div>
                  </div>
                  <div>
                    <div className="num text-[1.05rem] font-semibold">{money(c.amount)}</div>
                    <div className="mt-1 flex items-center gap-1" aria-label={`value tier ${pips} of 3`}>
                      {[1, 2, 3].map((k) => (
                        <span key={k} className={cn("size-1.5 rounded-full", k <= pips ? "bg-white/80" : "bg-white/15")} />
                      ))}
                      <span className="ml-1.5 text-[0.72rem] text-[#8a8a8a] capitalize">{c.type}</span>
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="mb-1 flex flex-wrap gap-1.5">
                      {c.flagged && (
                        <span className="inline-flex h-6 items-center gap-1 rounded-full bg-black/30 px-2.5 text-[0.72rem] font-medium text-fraud shadow-[inset_0_0_0_1px_rgb(232_121_249/0.4)]">
                          <ShieldAlert className="size-3.5" aria-hidden /> ring suspected
                        </span>
                      )}
                      {last && (
                        <Link
                          href={runHref(last.wf, last.claimId, last.mode)}
                          className="inline-flex h-6 items-center gap-1 rounded-full bg-black/30 px-2.5 text-[0.72rem] font-medium text-[#a1a1a1] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08)] outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ember"
                        >
                          last run · {last.mode} <ArrowRight className="size-3" aria-hidden />
                        </Link>
                      )}
                    </div>
                    <p className="line-clamp-2 text-[0.88rem] leading-snug text-[#a1a1a1]">{c.narrative}</p>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button
                      size="lg"
                      className="h-9 rounded-full px-4 text-[0.88rem] font-semibold hover:bg-ember-hover active:scale-[0.97]"
                      disabled={!!busy}
                      onClick={() => investigate(c, "durable")}
                      aria-label={`Investigate claim ${c.id} with the durable workflow`}
                    >
                      {busy === `${c.id}:durable` ? <Loader2 className="size-4 animate-spin" /> : <PlayCircle className="size-4" />}
                      Investigate <span className="hidden font-normal opacity-70 2xl:inline">durable</span>
                    </Button>
                    <Button
                      size="lg"
                      variant="secondary"
                      className="h-9 rounded-full bg-raised px-3.5 text-[0.88rem] text-[#a1a1a1] hover:text-foreground active:scale-[0.97]"
                      disabled={!!busy}
                      onClick={() => investigate(c, "naive")}
                      aria-label={`Investigate claim ${c.id} in naive mode, without the idempotency ledger`}
                    >
                      {busy === `${c.id}:naive` && <Loader2 className="size-4 animate-spin" />}
                      naive <span className="hidden font-normal opacity-70 2xl:inline">no ledger</span>
                    </Button>
                    {c.flagged && (
                      <Button
                        size="lg"
                        variant="ghost"
                        className="h-9 rounded-full px-3.5 text-[0.88rem] text-fuchsia-100 ring-1 ring-fraud/50 hover:bg-fraud/15 active:scale-[0.97]"
                        disabled={!!busy}
                        onClick={() => sweep(c)}
                        aria-label={`Sweep the ring of claim ${c.id}: investigate every ring claim in parallel`}
                      >
                        {busy === `${c.id}:sweep` ? <Loader2 className="size-4 animate-spin" /> : <Network className="size-4" />}
                        Sweep ring
                      </Button>
                    )}
                  </div>
                </motion.li>
              );
            })}
            {claims && shown.length === 0 && (
              <li className="flex flex-col items-center gap-3 py-10 text-[0.9rem] text-[#8a8a8a]">
                <Led big className="led-still text-[#5c5c5c]" />
                No claims match this filter.
              </li>
            )}
          </ul>
        </Panel>

        <div className="col-span-12 flex flex-col gap-5 xl:col-span-4">
          <Panel title="Recent runs" meta={<Network className="size-4 text-muted-foreground" aria-hidden />} bodyClassName="p-0">
            {runs.length === 0 && sweeps.length === 0 && (
              <div className="px-4 py-5 text-[0.9rem] text-muted-foreground">
                {mock ? (
                  <div className="flex flex-col gap-3">
                    <span>Simulated runs (in the browser, not real):</span>
                    <Link
                      href="/runs/claim-C-1042-demo?mock=1&mode=durable&claim=C-1042"
                      className="flex items-center justify-between rounded-lg border border-amber-300/40 px-3 py-2.5 text-foreground outline-none hover:bg-white/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Simulated · durable, crash in investigate <ArrowRight className="size-4" />
                    </Link>
                    <Link
                      href="/runs/claim-C-1042-naive?mock=1&mode=naive&claim=C-1042"
                      className="flex items-center justify-between rounded-lg border border-amber-300/40 px-3 py-2.5 text-foreground outline-none hover:bg-white/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Simulated · no ledger (at-least-once) <ArrowRight className="size-4" />
                    </Link>
                    <Link
                      href="/sweeps/sweep-CLM-1017-mock?mock=1&claim=CLM-1017"
                      className="flex items-center justify-between rounded-lg border border-amber-300/40 px-3 py-2.5 text-foreground outline-none hover:bg-white/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Simulated · ring sweep, 5 claims in parallel <ArrowRight className="size-4" />
                    </Link>
                  </div>
                ) : (
                  "No runs yet. Start one from the queue."
                )}
              </div>
            )}
            <ul>
              {sweeps.map((s) => (
                <li key={s.wf} className="border-b border-white/[0.05] last:border-0">
                  <Link
                    href={`/sweeps/${encodeURIComponent(s.wf)}?claim=${encodeURIComponent(s.claimId)}`}
                    className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-white/[0.03] focus-visible:bg-white/[0.05]"
                  >
                    <Pill tone="ring" className="uppercase">
                      sweep
                    </Pill>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-[0.85rem]">{s.wf}</div>
                      <div className="text-[0.75rem] text-muted-foreground">
                        ring of {s.claimId} · {s.startedAt ? new Date(s.startedAt).toLocaleTimeString() : ""}
                      </div>
                    </div>
                    <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
                  </Link>
                </li>
              ))}
              {runs.map((r) => (
                <li key={r.wf} className="border-b border-white/[0.05] last:border-0">
                  <Link href={runHref(r.wf, r.claimId, r.mode)} className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-white/[0.03] focus-visible:bg-white/[0.05]">
                    <Pill tone={r.mode === "durable" ? "ok" : "dup"} className="uppercase">
                      {r.mode}
                    </Pill>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-[0.85rem]">{r.wf}</div>
                      <div className="text-[0.75rem] text-muted-foreground">
                        {r.claimId} · {new Date(r.startedAt).toLocaleTimeString()}
                      </div>
                    </div>
                    <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title="How to read the theater">
            <ul className="space-y-2.5 text-[0.9rem] leading-snug text-neutral-300">
              <li>
                <span className="mr-2 inline-block h-2.5 w-5 rounded-[3px] bg-ok align-middle" />
                a step that ran and finished
              </li>
              <li>
                <span className="ghost-bar mr-2 inline-block h-2.5 w-5 rounded-[3px] align-middle" />
                replayed from Diagrid history after a crash — 0 tokens
              </li>
              <li>
                <span className="mr-2 inline-block h-2.5 w-5 rounded-[3px] bg-ledger align-middle" />
                interrupted step answered by the Relate ledger — 0 tokens
              </li>
              <li>
                <span className="mr-2 inline-block h-2.5 w-5 rounded-[3px] bg-dup align-middle" />
                naive (no ledger): the interrupted agent turn is paid for twice
              </li>
              <li>
                <span className="mr-2 inline-block h-3 w-[3px] bg-crash align-middle shadow-[0_0_8px_2px_rgb(239_68_68/0.6)]" />
                <span className="ml-3">the moment the worker process was killed</span>
              </li>
            </ul>
          </Panel>
        </div>
      </div>
    </main>
  );
}
