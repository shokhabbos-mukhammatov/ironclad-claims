"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, ChevronDown, ChevronLeft, Network, RotateCcw, ServerCrash } from "lucide-react";
import { cn } from "@/lib/utils";
import { NASIKO, ORCH, diagridUrl, getJson, post } from "@/lib/api";
import { fmtDur } from "@/lib/derive";
import { useRun } from "@/lib/use-run";
import type { LedgerEntry, Mode } from "@/lib/types";
import { Brand, Ekg, MockBanner, Pill, Tabs, money } from "@/components/ui-bits";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Timeline } from "./timeline";
import { CaseGraph } from "./case-graph";
import { ApprovalCard, ChaosBar, CostLedger, Receipts, SavingsHero } from "./panels";
import { VerifyPanel } from "./verify";

function investigatorResult(ledger: LedgerEntry[], wf: string) {
  try {
    const raw = ledger.find((l) => l.key === `${wf}:investigate`)?.resultJson;
    return raw ? (JSON.parse(raw) as { recommendation?: string; rationale?: string; confidence?: number }) : null;
  } catch {
    return null; // resultJson is free-form
  }
}

export function Theater({ wf, forceMock, mode: modeParam, claimId: claimParam }: { wf: string; forceMock: boolean; mode: Mode | null; claimId: string | null }) {
  const { phase, fallback, snap, now, derived: d, baselineDerived, graphAtCrash, actions, claimId } = useRun(wf, {
    forceMock,
    mode: modeParam,
    claimId: claimParam,
  });
  const router = useRouter();
  const [toast, setToast] = useState<string | null>(null);
  // Approval timeout as the running orchestrator is configured (scenarios shorten it), when /health reports it.
  const [gateMs, setGateMs] = useState<number | undefined>(undefined);
  useEffect(() => {
    getJson<{ approvalTimeoutS?: number }>(`${ORCH}/health`, { timeoutMs: 2000 })
      .then((h) => h?.approvalTimeoutS && setGateMs(h.approvalTimeoutS * 1000))
      .catch(() => {});
  }, []);
  type TabKey = "receipt" | "graph" | "cost" | "verify";
  const [tab, setTab] = useState<TabKey>("receipt");
  useEffect(() => {
    const fromHash = () => window.location.hash === "#verify" && setTab("verify");
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);
  const say = async (p: Promise<string>) => {
    const msg = await p;
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), 5000);
  };

  const mode: Mode = snap.run?.mode ?? modeParam ?? "durable";
  const w = snap.worker;
  const lastCrash = d.crashes[d.crashes.length - 1];
  const down = !w.alive && !d.finished && phase !== "probing" && d.lanes.some((l) => l.attempts > 0);
  const downFor = now - (w.downSince ?? lastCrash?.at ?? now);
  const justBack = !down && lastCrash?.restartAt != null && now - lastCrash.restartAt < 9000;
  const dg = snap.diagrid;
  const dgStatus = dg?.status ?? (phase === "probing" ? "…" : "unreachable");
  const claim = snap.claim;
  const ringClaim = !!claim?.flagged || (snap.ring?.members.length ?? 0) > 1;
  // Starts a real parent workflow (one child per ring member) on the orchestrator; mock pages open the simulated sweep.
  const sweep = async () => {
    const id = claim?.id ?? claimId;
    if (!id) return;
    if (phase === "mock") return router.push(`/sweeps/sweep-${id}-mock?mock=1&claim=${encodeURIComponent(id)}`);
    try {
      const r = await post<{ wf?: string }>(`${ORCH}/claims/${encodeURIComponent(id)}/sweep`, {}, 8000);
      if (!r?.wf) throw new Error("orchestrator returned no wf");
      router.push(`/sweeps/${encodeURIComponent(r.wf)}?claim=${encodeURIComponent(id)}`);
    } catch (e) {
      say(Promise.resolve(`Could not start the ring sweep: ${(e as Error).message}`));
    }
  };
  const resumedAt = lastCrash?.restartAt != null ? d.lanes.find((l) => l.segments.some((s) => s.start >= lastCrash.restartAt! && s.kind !== "replayed"))?.step : null;

  return (
    <main className="min-h-screen pb-10">
      {/* top bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-canvas/85 backdrop-blur-md">
        {phase === "mock" && (
          <MockBanner
            reason={fallback ? "Graph service :7400 unreachable — re-checking every 5 s, switches to live by itself." : "?mock=1 in the address bar."}
            liveHref={fallback ? undefined : `/runs/${encodeURIComponent(wf)}${claimId ? `?claim=${encodeURIComponent(claimId)}` : ""}`}
          />
        )}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3">
          <Brand />
          <Link href={phase === "mock" ? "/?mock=1" : "/"} className="flex items-center gap-1 rounded text-[0.85rem] text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring outline-none">
            <ChevronLeft className="size-4" aria-hidden /> Claims desk
          </Link>
          <div className="h-6 w-px bg-white/10" />
          <div className="min-w-0">
            <div className="flex items-baseline gap-2.5">
              <span className="text-[1.25rem] font-semibold tracking-tight">{claim?.id ?? claimId ?? "Claim"}</span>
              {claim && (
                <span className="text-[0.95rem] text-neutral-300">
                  {claim.type} · <span className="num font-medium text-foreground">{money(claim.amount)}</span>
                </span>
              )}
              {claim?.flagged && <Pill tone="ring">ring suspected</Pill>}
            </div>
            <div className="truncate font-mono text-[0.78rem] text-muted-foreground">{wf}</div>
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            {phase === "mock" && (
              <Pill tone="bright" title={fallback ? "Backends unreachable: scripted demo stream" : "?mock=1"}>
                MOCK{fallback ? " · backend offline" : ""}
              </Pill>
            )}
            <Pill
              tone={/fail|terminat/i.test(dgStatus) ? "crash" : mode === "durable" ? "ok" : "dup"}
              title={`${mode === "naive" ? "Diagrid replay without the Relate ledger (plain at-least-once)" : "Diagrid replay + Relate idempotency ledger"} · workflow status from Diagrid Catalyst`}
            >
              <span className="uppercase">{mode}</span>
              <span className="font-normal opacity-80">· Diagrid {dgStatus.toLowerCase()}</span>
              {dg && !dg.reachable && <span className="text-muted-foreground">(last known)</span>}
            </Pill>
            <div
              className="capsule py-1.5 pr-4"
              style={{ height: "auto" }}
              data-tone={down ? "crash" : w.alive ? "ok" : undefined}
              role="status"
              aria-label={down ? `Worker down for ${fmtDur(downFor)}` : w.alive ? `Worker alive, pid ${w.pid}` : "Worker status unknown"}
            >
              <Ekg down={!w.alive} className={down ? "text-crash" : w.alive ? "text-ok" : "text-neutral-500"} />
              <div className="leading-tight">
                <div className={cn("text-[0.95rem] font-bold tracking-wide", down ? "text-red-300" : w.alive ? "text-ok" : "text-muted-foreground")}>
                  WORKER {down ? "DOWN" : w.alive ? "ALIVE" : d.finished ? "IDLE" : "…"}
                </div>
                <div className="num font-mono text-[0.75rem] text-neutral-300">
                  {down ? `pid ${w.pid ?? "?"} · down ${fmtDur(downFor)}` : w.pid ? `pid ${w.pid}` : "no heartbeat"}
                </div>
              </div>
            </div>
            {ringClaim && (
              <button
                type="button"
                onClick={sweep}
                className="flex items-center gap-1.5 rounded-md border border-fraud/40 px-3 py-1.5 text-[0.85rem] font-medium text-fuchsia-100 outline-none hover:bg-fraud/15 focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Sweep the ring: investigate every claim in ${claim?.id ?? claimId}'s ring in parallel`}
              >
                <Network className="size-4" aria-hidden /> Sweep the ring
              </button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger className="flex items-center gap-1 rounded-md border border-white/10 px-3 py-1.5 text-[0.85rem] text-neutral-300 outline-none hover:bg-white/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                Check it elsewhere <ChevronDown className="size-3.5" aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem render={<a href={diagridUrl(wf)} target="_blank" rel="noreferrer" />}>
                  Diagrid console: this run <ArrowUpRight className="ml-auto size-3.5" aria-hidden />
                </DropdownMenuItem>
                <DropdownMenuItem render={<a href={snap.nasiko?.sessionUrl ?? NASIKO} target="_blank" rel="noreferrer" />}>
                  Nasiko: this run&apos;s agent turns <ArrowUpRight className="ml-auto size-3.5" aria-hidden />
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setTab("verify");
                    document.getElementById("details")?.scrollIntoView({ behavior: "smooth" });
                  }}
                >
                  How to verify each number
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.05] px-5 py-2">
        <ChaosBar
          d={d}
          workerAlive={w.alive}
          onKill={() => say(actions.kill())}
          onKillDuring={(s) => say(actions.killDuring(s))}
          onRateLimit={() => say(actions.rateLimit(2))}
          onKillAfterPayout={() => say(actions.killAfterPayout())}
        />
        {!snap.graphServiceUp && phase === "live" && (
          <span className="rounded-md border border-crash/40 bg-crash/10 px-3 py-1.5 text-[0.82rem] text-red-200">Graph service unreachable on :7400, showing the last data received</span>
        )}
      </div>
      </header>

      {/* crash / recovery banner */}
      <AnimatePresence>
        {down && (
          <motion.div
            key="down"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="crash-static overflow-hidden border-b border-crash/50 bg-gradient-to-r from-crash/30 via-crash/15 to-crash/5"
            role="alert"
          >
            <div className="flex flex-wrap items-center gap-x-8 gap-y-2 px-5 py-4">
              <div className="flex items-center gap-4 text-[2.3rem] leading-none font-extrabold tracking-tight text-white">
                <ServerCrash className="size-10 text-red-300" aria-hidden />
                <span className="glitch-once inline-block">
                  Worker <span className="text-red-300">DOWN</span>
                </span>
                <span className="num rounded-lg bg-black/30 px-3 py-1 font-mono text-red-100">{fmtDur(downFor)}</span>
                <span className="text-red-300/80">·</span>
                <span className="text-[1.7rem] font-bold">
                  workflow <span className="rounded-md bg-white/15 px-2.5 py-0.5">{/complet/i.test(dgStatus) ? dgStatus : "RUNNING"}</span>
                </span>
              </div>
              <div className="max-w-[44rem] text-[1rem] leading-snug text-red-50/90">
                {lastCrash ? `${lastCrash.detail}. ` : ""}Diagrid holds the workflow state; this screen is fed by the graph service, which never died.
              </div>
            </div>
          </motion.div>
        )}
        {justBack && (
          <motion.div
            key="back"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden border-b border-ok/40 bg-gradient-to-r from-ok/20 via-ok/10 to-transparent"
            role="status"
          >
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3">
              <div className="flex items-center gap-3 text-[1.2rem] font-bold tracking-tight text-emerald-100">
                <RotateCcw className="size-5 text-ok" aria-hidden />
                Worker back · pid {lastCrash.newPid ?? "?"}
              </div>
              <div className="text-[0.92rem] text-emerald-100/85">
                {mode === "durable"
                  ? `Diagrid replayed ${d.totals.replayedSteps} completed step${d.totals.replayedSteps === 1 ? "" : "s"} from history (0 tokens) and resumed${resumedAt ? ` at ${resumedAt}` : ""}.`
                  : `Diagrid replayed ${d.totals.replayedSteps} completed step${d.totals.replayedSteps === 1 ? "" : "s"} too, but with no ledger the interrupted step runs its agent again (plain at-least-once).`}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="grid grid-cols-12 gap-4 px-5 pt-4">
        <div className="col-span-12 xl:col-span-8">
          <Timeline d={d} now={now} live={!d.finished} />
        </div>
        <aside className="col-span-12 flex flex-col gap-4 xl:col-span-4">
          <ApprovalCard
            d={d}
            now={now}
            workerAlive={w.alive}
            decision={snap.decisions[snap.decisions.length - 1] ?? null}
            recommendation={investigatorResult(snap.ledger, wf)}
            amount={claim?.amount ?? null}
            onDecide={(ok) => say(actions.decide(ok))}
            timeoutMs={gateMs}
          />
          <SavingsHero d={d} base={baselineDerived} baseRecorded={!!snap.baseline?.recorded} mode={mode} payout={snap.payout} />
        </aside>
      </div>

      <div id="details" className="scroll-mt-24 px-5 pt-8">
        <Tabs<TabKey>
          label="Run details"
          value={tab}
          onChange={setTab}
          tabs={[
            { key: "receipt", label: "Three-witness receipt", hint: "Diagrid · Nasiko · Relate" },
            { key: "graph", label: "Case graph", hint: snap.ring?.members.length ? `${snap.ring.members.length}-claim ring` : undefined },
            { key: "cost", label: "Cost breakdown" },
            { key: "verify", label: "Verify it yourself" },
          ]}
        >
          {tab === "receipt" && <Receipts d={d} diagrid={dg} diagridHref={diagridUrl(wf)} nasiko={snap.nasiko} />}
          {tab === "graph" && <CaseGraph graph={snap.graph} ring={snap.ring} claimId={claimId} survived={graphAtCrash} crashed={d.crashes.length > 0} />}
          {tab === "cost" && <CostLedger d={d} base={baselineDerived} baseRecorded={!!snap.baseline?.recorded} mode={mode} />}
          {tab === "verify" && <VerifyPanel wf={wf} mode={mode} claimId={claim?.id ?? claimId} d={d} diagrid={dg} nasiko={snap.nasiko} mock={phase === "mock"} />}
        </Tabs>
      </div>

      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-white/15 bg-popover px-4 py-2.5 text-[0.9rem] shadow-2xl"
            role="status"
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </main>
  );
}
