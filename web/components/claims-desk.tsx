"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, ArrowUpRight, Car, FileText, History, House, Loader2, MoreHorizontal, Network, PlayCircle, ShieldAlert, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { GRAPH, ORCH, getJson, normClaim, normRun, post } from "@/lib/api";
import { MOCK_CLAIMS } from "@/lib/mock";
import { loadProofs, type Proofs } from "@/lib/proof";
import type { ClaimSummary, Mode, Run } from "@/lib/types";
import { cn } from "@/lib/utils";
import { SearchPill } from "@/components/rail";
import { Brand, Dot, Led, MockBanner, Panel, Pill, money } from "@/components/ui-bits";

const REPO = "https://github.com/shokhabbos-mukhammatov/ironclad-claims/blob/main";
const DEMO_CLAIM = "CLM-1017"; // the seeded fraud-ring claim the live demo is rehearsed on
const RECENT = 5;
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

// One status pill for the four preflight checks; the per-service detail is in the tooltip (hover or keyboard focus).
function SystemStatus({ checks }: { checks: Check[] }) {
  const down = checks.filter((c) => c.state === "down");
  const warn = checks.filter((c) => c.state === "warn");
  const ok = checks.filter((c) => c.state === "ok").length;
  const state: State = down.length ? "down" : warn.length ? "warn" : ok === checks.length ? "ok" : "checking";
  const name = (c: Check) => c.label.split(" · ")[0];
  const text =
    state === "down" ? `${down.map(name).join(", ")} down` : state === "warn" ? `${warn.map(name).join(", ")} degraded` : state === "ok" ? "All systems up" : "Checking systems";
  return (
    <Tooltip>
      <TooltipTrigger
        className="ml-auto rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ember"
        aria-label={`System status: ${text}, ${ok} of ${checks.length} up. ${checks.map((c) => `${c.label}: ${c.state}, ${c.detail}`).join(". ")}`}
      >
        <Pill tone={TONE[state]} className="h-9 px-3.5 text-[0.85rem]">
          <Dot tone={TONE[state]} pulse={state === "down"} />
          <span className="font-semibold">{text}</span>
          <span className="num opacity-70">
            {ok}/{checks.length}
          </span>
        </Pill>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end" className="max-w-sm flex-col items-stretch bg-raised p-3 text-foreground ring-1 ring-white/10 [&>:last-child]:hidden">
        <ul className="space-y-2">
          {checks.map((c) => (
            <li key={c.label} className="flex items-start gap-2.5">
              <span className="mt-1">
                <Dot tone={TONE[c.state]} />
              </span>
              <span>
                <span className="block text-[0.82rem] font-semibold">{c.label}</span>
                <span className="block text-[0.78rem] text-muted-foreground">{c.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

type ProofLink = { href: string; text: string; external?: boolean };
function Proof({ live, value, label, sub, links, tone }: { live: boolean | null; value: string; label: string; sub: string; links: ProofLink[]; tone: string }) {
  return (
    <div className="flex flex-col px-5 py-4">
      <div className="flex items-center gap-1.5 text-[0.75rem] text-muted-foreground">
        {live === null ? (
          <>
            <Loader2 className="size-3 animate-spin" aria-hidden /> measuring
          </>
        ) : live ? (
          <>
            <Dot tone="ok" /> measured live in this store
          </>
        ) : (
          "recorded Dec 11 · not in this store yet"
        )}
      </div>
      <div className={cn("num mt-2 text-[2.6rem] leading-none font-bold tracking-tight", tone)}>{value}</div>
      <div className="mt-2 text-[1rem] font-semibold">{label}</div>
      <div className="mt-0.5 flex-1 text-[0.88rem] text-neutral-400">{sub}</div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
        {links.map((l) => {
          const cls = "inline-flex items-center gap-1 rounded text-[0.85rem] font-medium text-neutral-300 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
          return l.external ? (
            <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className={cls}>
              {l.text} <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          ) : (
            <Link key={l.href} href={l.href} className={cls}>
              {l.text} <ArrowRight className="size-3.5" aria-hidden />
            </Link>
          );
        })}
      </div>
    </div>
  );
}

const runHref = (wf: string, claimId: string, mode?: Mode) => `/runs/${encodeURIComponent(wf)}?claim=${encodeURIComponent(claimId)}${mode ? `&mode=${mode}` : ""}`;
const README_RESULT = { href: `${REPO}/README.md#benchmark-baseline-vs-ours`, text: "README results", external: true };

// The three numbers of the pitch, one short line each. Turns, not tokens: token counts vary per run.
function Headline({ p }: { p: Proofs | null | undefined }) {
  const turns = p?.durable && p.naive ? p : null;
  const ring = p?.ring;
  return (
    <div className="mt-8 grid grid-cols-1 divide-y divide-white/[0.07] rounded-xl border border-white/[0.08] bg-panel/70 lg:grid-cols-3 lg:divide-x lg:divide-y-0">
      <Proof
        live={p === undefined ? null : !!turns}
        value={turns ? `${turns.durable!.turns} vs ${turns.naive!.turns}` : "1 vs 2"}
        label="investigator turns for the same crash"
        tone="text-ok"
        sub="With the Relate ledger vs without it. Counted by Nasiko."
        links={
          turns
            ? [
                { href: runHref(turns.durable!.wf, turns.durable!.claimId, "durable"), text: "durable run" },
                { href: runHref(turns.naive!.wf, turns.naive!.claimId, "naive"), text: "no-ledger run" },
              ]
            : [README_RESULT]
        }
      />
      <Proof
        live={p === undefined ? null : !!ring}
        value={`${ring?.members ?? 5} claims`}
        label="in the fraud ring, after identity resolution"
        tone="text-fraud"
        sub={`Exact matching alone sees ${ring?.exactMembers ?? 2}.`}
        links={ring ? [ring.sweep ? { href: `/sweeps/${encodeURIComponent(ring.wf)}?claim=${encodeURIComponent(ring.claimId)}`, text: "see the ring sweep" } : { href: runHref(ring.wf, ring.claimId), text: "see the case graph" }] : [README_RESULT]}
      />
      <Proof
        live={p === undefined ? null : !!p?.payout}
        value="1 payout"
        label={p?.payout?.crashed === false ? "exactly once" : "exactly once, through a worker crash"}
        tone="text-foreground"
        sub={p?.payout ? `${money(p.payout.amount)} on ${p.payout.claimId}, approved by the adjuster.` : "$35,200 on CLM-1011, approved by the adjuster."}
        links={p?.payout ? [{ href: runHref(p.payout.wf, p.payout.claimId), text: "the run" }] : [README_RESULT]}
      />
    </div>
  );
}

function RunRow({ href, pill, title, sub }: { href: string; pill: React.ReactNode; title: string; sub: string }) {
  return (
    <li className="border-b border-white/[0.05] last:border-0">
      <Link href={href} className="flex items-center gap-3 px-4 py-2.5 outline-none hover:bg-white/[0.03] focus-visible:bg-white/[0.05]">
        {pill}
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[0.85rem]">{title}</div>
          <div className="text-[0.75rem] text-muted-foreground">{sub}</div>
        </div>
        <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
      </Link>
    </li>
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
  const [allRuns, setAllRuns] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checks = usePreflight(!forceMock);
  // Mock only when asked (?mock=1) or when the graph service never answered since this page opened. Once it has
  // answered, an outage shows up red in the preflight instead of silently swapping in simulated runs.
  const mock = forceMock || (!everUp && graphUp === false);
  const shown = (claims ?? []).filter(FILTERS.find((f) => f.key === filter)!.test);
  const latest = new Map<string, Run>();
  for (const r of runs) if (!latest.has(r.claimId)) latest.set(r.claimId, r); // runs are newest first
  // The demo claim; the sample (mock) queue has no CLM-1017, so it falls back to the first ring claim there.
  const demo = claims?.find((c) => c.id === DEMO_CLAIM) ?? claims?.find((c) => c.flagged) ?? claims?.[0];
  const totalRuns = sweeps.length + runs.length;
  const shownSweeps = allRuns ? sweeps : sweeps.slice(0, RECENT);
  const shownRuns = allRuns ? runs : runs.slice(0, Math.max(0, RECENT - shownSweeps.length));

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
        <div className="flex items-center gap-4 px-6 py-2.5">
          <Brand />
          <span className="text-[0.85rem] text-muted-foreground">Claims desk</span>
          <SearchPill />
          {!forceMock && <SystemStatus checks={checks} />}
        </div>
      </header>

      <section className="hero-ember px-6 pt-10 pb-9">
        <motion.h1 initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="max-w-[60rem] text-[2.4rem] leading-[1.1] font-semibold tracking-tight text-balance">
          AI agents investigate insurance fraud, get killed mid-investigation, and still finish <span className="text-ok">every claim exactly once</span>.
        </motion.h1>
        <p className="mt-3 text-[1.05rem] text-neutral-300">No claim lost · no LLM work paid twice · no payout made twice — on at-least-once infrastructure.</p>
        <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3">
          <Button
            className="h-11 gap-2 rounded-full px-5 text-[0.95rem] font-semibold hover:bg-ember-hover active:scale-[0.97]"
            disabled={!demo || !!busy}
            onClick={() => demo && investigate(demo, "durable")}
          >
            {demo && busy === `${demo.id}:durable` ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <PlayCircle className="size-4" aria-hidden />}
            Run the demo <span className="font-mono font-medium opacity-75">· {demo?.id ?? DEMO_CLAIM}</span>
          </Button>
          <span className="text-[0.88rem] text-muted-foreground">Starts a live investigation. You kill the worker on the next screen.</span>
          <span className="ml-auto text-[0.8rem] text-muted-foreground">Diagrid · CrewAI · Relate by Neo4j · Nasiko</span>
        </div>
        <Headline p={proofs} />
      </section>

      {error && (
        <div className="mx-6 mb-4 rounded-lg border border-crash/40 bg-crash/10 px-4 py-3 text-[0.9rem] text-red-200" role="alert">
          {error}
        </div>
      )}

      <div className="grid grid-cols-12 items-start gap-5 px-6">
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
                <div key={i} className="skeleton h-14" />
              ))}
            </div>
          )}
          <ul>
            {shown.map((c, i) => {
              const tier = c.flagged ? "ring" : c.amount >= 25_000 ? "high" : c.amount >= 10_000 ? "med" : "low";
              const Icon = /auto|car|vehicle/i.test(c.type) ? Car : /property|home|house|fire|water/i.test(c.type) ? House : FileText;
              const last = latest.get(c.id);
              const rowBusy = !!busy && busy.startsWith(`${c.id}:`);
              return (
                <motion.li
                  key={c.id}
                  id={`claim-${c.id}`}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: Math.min(i, 12) * 0.025 }}
                  className={cn(
                    "group grid scroll-mt-24 grid-cols-[2rem_6.5rem_6.5rem_minmax(0,1fr)_auto] items-center gap-x-4 border-b border-white/[0.05] px-4 py-2.5 last:border-0 hover:bg-white/[0.025]",
                    focus === c.id && "bg-ember/[0.06] shadow-[inset_0_0_0_1px_rgb(231_135_40/0.35)]",
                  )}
                >
                  <span className={cn("tier-thumb grid size-8 place-items-center", `tier-${tier}`)} title={tier === "ring" ? "suspected fraud ring" : `${tier} value`}>
                    <Icon className="size-4 text-white/80" aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <div className={cn("font-mono text-[0.92rem] font-semibold", c.flagged && "text-fraud")}>{c.id}</div>
                    <div className="truncate text-[0.75rem] text-[#8a8a8a] capitalize">{c.status.replaceAll("-", " ")}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="num text-[0.98rem] font-semibold">{money(c.amount)}</div>
                    <div className="truncate text-[0.75rem] text-[#8a8a8a] capitalize">{c.type}</div>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    {c.flagged && (
                      <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[0.72rem] font-medium text-fraud shadow-[inset_0_0_0_1px_rgb(232_121_249/0.4)]">
                        <ShieldAlert className="size-3.5" aria-hidden /> ring
                      </span>
                    )}
                    <p className="truncate text-[0.88rem] text-[#a1a1a1]" title={c.narrative}>
                      {c.narrative}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      className="h-8 gap-1.5 rounded-full px-3.5 text-[0.85rem] text-neutral-300 ring-1 ring-white/10 group-hover:text-foreground group-hover:ring-white/20 hover:bg-white/[0.06] active:scale-[0.97]"
                      disabled={!!busy}
                      onClick={() => investigate(c, "durable")}
                      aria-label={`Investigate claim ${c.id} with the durable workflow`}
                    >
                      {rowBusy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <PlayCircle className="size-3.5" aria-hidden />}
                      Investigate
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        className="grid size-8 place-items-center rounded-full text-muted-foreground outline-none hover:bg-white/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ember data-popup-open:bg-white/[0.08] data-popup-open:text-foreground"
                        aria-label={`More actions for claim ${c.id}`}
                      >
                        <MoreHorizontal className="size-4" aria-hidden />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-auto min-w-64 bg-raised p-1 ring-white/10">
                        <DropdownMenuItem
                          className="gap-2 px-2.5 py-2 text-[0.85rem]"
                          disabled={!!busy}
                          onClick={() => investigate(c, "naive")}
                          aria-label={`Investigate claim ${c.id} in naive mode, without the idempotency ledger`}
                        >
                          <Unlink aria-hidden /> Investigate without the ledger (naive)
                        </DropdownMenuItem>
                        {c.flagged && (
                          <DropdownMenuItem
                            className="gap-2 px-2.5 py-2 text-[0.85rem] text-fraud"
                            disabled={!!busy}
                            onClick={() => sweep(c)}
                            aria-label={`Sweep the ring of claim ${c.id}: investigate every ring claim in parallel`}
                          >
                            <Network aria-hidden /> Sweep the whole ring
                          </DropdownMenuItem>
                        )}
                        {last && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem className="gap-2 px-2.5 py-2 text-[0.85rem]" onClick={() => router.push(runHref(last.wf, last.claimId, last.mode))}>
                              <History aria-hidden /> Open the last run · {last.mode}
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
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

        <Panel title="Recent runs" className="col-span-12 xl:col-span-4" bodyClassName="p-0">
          {totalRuns === 0 && (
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
            {shownSweeps.map((s) => (
              <RunRow
                key={s.wf}
                href={`/sweeps/${encodeURIComponent(s.wf)}?claim=${encodeURIComponent(s.claimId)}`}
                pill={
                  <Pill tone="ring" className="uppercase">
                    sweep
                  </Pill>
                }
                title={s.wf}
                sub={`ring of ${s.claimId} · ${s.startedAt ? new Date(s.startedAt).toLocaleTimeString() : ""}`}
              />
            ))}
            {shownRuns.map((r) => (
              <RunRow
                key={r.wf}
                href={runHref(r.wf, r.claimId, r.mode)}
                pill={
                  <Pill tone={r.mode === "durable" ? "ok" : "dup"} className="uppercase">
                    {r.mode}
                  </Pill>
                }
                title={r.wf}
                sub={`${r.claimId} · ${new Date(r.startedAt).toLocaleTimeString()}`}
              />
            ))}
          </ul>
          {totalRuns > RECENT && (
            <button
              type="button"
              aria-expanded={allRuns}
              onClick={() => setAllRuns((v) => !v)}
              className="w-full border-t border-white/[0.06] px-4 py-2.5 text-left text-[0.85rem] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:bg-white/[0.05]"
            >
              {allRuns ? "Show fewer" : `Show all (${totalRuns})`}
            </button>
          )}
        </Panel>
      </div>
    </main>
  );
}
