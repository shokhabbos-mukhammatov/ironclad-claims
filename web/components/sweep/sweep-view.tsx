"use client";
// Ring sweep: one parent Diagrid workflow investigates every claim of a fraud ring in parallel, survives a worker
// crash mid-fan-out, and files ONE SIU referral. Mock only with ?mock=1; live never falls back to mock.
import Link from "next/link";
import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, Check, ChevronLeft, FileCheck2, Gavel, Hourglass, RotateCcw, SearchX, ServerCrash, WifiOff, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ORCH, diagridUrl, post } from "@/lib/api";
import { fmtDur, fmtTok } from "@/lib/derive";
import { sweepClaim, type Referral, type Sweep, type SweepView as View } from "@/lib/sweep";
import { useSweep } from "@/lib/use-sweep";
import { Brand, Ekg, MockBanner, Panel, Pill, money } from "@/components/ui-bits";
import { BorderBeam } from "@/components/ui/border-beam";
import { SweepTimeline } from "./sweep-timeline";

function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub: string; tone?: string }) {
  return (
    <div className="rounded-xl border border-white/[0.08] bg-panel/90 px-4 py-3">
      <div className="text-[0.75rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</div>
      <div className={cn("num mt-0.5 text-[2rem] leading-tight font-bold tracking-tight", tone)}>{value}</div>
      <div className="text-[0.8rem] text-neutral-400">{sub}</div>
    </div>
  );
}

function ReferralCard({ r, v, wf, amounts }: { r: Referral | null; v: View; wf: string; amounts: Record<string, number | null> }) {
  const claims = r?.claims.length ? r.claims : v.children.map((c) => c.claimId);
  const exposure = claims.reduce((n, id) => n + (amounts[id] ?? 0), 0);
  return (
    <Panel title="SIU referral" className={cn("relative overflow-hidden", r && "border-fraud/40")} bodyClassName="flex flex-col gap-3">
      <div role="status" className="flex items-start gap-3">
        {r ? <FileCheck2 className="mt-0.5 size-9 shrink-0 text-fraud" aria-hidden /> : <Hourglass className="mt-0.5 size-9 shrink-0 text-run" aria-hidden />}
        <div>
          <h3 className="text-[1.35rem] leading-tight font-bold tracking-tight">{r ? "Filed exactly once" : "Pending"}</h3>
          <p className="text-[0.9rem] text-neutral-300">
            {r ? (
              <>
                one referral for the whole ring · <span className="font-mono break-all text-foreground">{r.id}</span>
              </>
            ) : (
              `filed once every child has finished · ${v.summary.done}/${v.summary.total} done`
            )}
          </p>
        </div>
      </div>
      <ul className="flex flex-wrap gap-1.5" aria-label={r ? "Claims in the referral" : "Ring members"}>
        {claims.map((id) => (
          <li key={id}>
            <Pill tone={r ? "ring" : "muted"} className="font-mono text-[0.82rem]">
              {id}
              {amounts[id] != null && <span className="num font-sans opacity-75">{money(amounts[id]!)}</span>}
            </Pill>
          </li>
        ))}
      </ul>
      {exposure > 0 && (
        <div className="text-[0.9rem] text-neutral-300">
          Ring exposure <span className="num font-semibold text-foreground">{money(exposure)}</span> across {claims.length} claims
        </div>
      )}
      {r && (
        <div className="rounded-lg border border-ledger/30 bg-ledger/10 px-3 py-2 text-[0.95rem] text-cyan-100">
          <span className="num text-[1.3rem] font-bold text-ledger">{r.duplicateAttempts}</span> duplicate referral attempt
          {r.duplicateAttempts === 1 ? "" : "s"} blocked by MERGE
          <div className="text-[0.8rem] text-cyan-100/70">
            {r.wf !== wf && <>First filed by {r.wf}. </>}A repeated file_referral matched the existing referral instead of filing a second one.
          </div>
        </div>
      )}
      {r && <BorderBeam size={90} duration={7} colorFrom="#e879f9" colorTo="#e78728" borderWidth={1.5} />}
    </Panel>
  );
}

// ONE adjuster decision for the whole ring: the parent waits on wait_for_external_event after filing the referral.
function RingDecision({ wf, sweep, workerAlive, total }: { wf: string; sweep: Sweep; workerAlive: boolean; total: number }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const r = sweep.referral;
  const decided = r?.status && r.status !== "open" ? r.status : null;
  if (decided)
    return (
      <div role="status" className="flex items-start gap-3 rounded-xl border border-ok/30 bg-ok/[0.07] px-4 py-3 text-[0.95rem]">
        <Gavel className="mt-0.5 size-5 shrink-0 text-ok" aria-hidden />
        <span>
          <span className="font-semibold">Referral {decided}</span>
          <span className="text-neutral-300">
            {decided === "confirmed" ? ` · all ${total} ring claims denied, no payout` : decided === "dismissed" ? ` · ${total} claims approved, one payout each` : " · nobody answered in time, escalated, no payout"}
          </span>
          <span className="text-muted-foreground"> — one adjuster_decision event for the whole ring</span>
        </span>
      </div>
    );
  if (sweep.currentStep !== "adjuster_gate" || !r) return null;
  const decide = async (approved: boolean) => {
    setBusy(true);
    try {
      await post(`${ORCH}/runs/${encodeURIComponent(wf)}/decision`, { approved, approver: "adjuster.on.stage" });
      setMsg(`${approved ? "Dismissal" : "Confirmation"} raised as workflow event adjuster_decision`);
    } catch (e) {
      setMsg(`Could not reach the orchestrator (${(e as Error).message}); the sweep keeps waiting.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <motion.section
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className="rounded-xl border border-run/50 bg-gradient-to-b from-run/[0.12] to-run/[0.03] p-4 shadow-[0_0_40px_-12px_rgb(251_191_36/0.45)]"
      aria-live="polite"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <div>
      <div className="flex items-center gap-2 text-[0.75rem] font-semibold uppercase tracking-[0.12em] text-run">
        <Hourglass className="size-4" aria-hidden /> Ring decision required
      </div>
      <div className="mt-1 text-[1.15rem] font-semibold">Confirm the SIU referral for all {total} claims?</div>
      <div className="mt-0.5 text-[0.82rem] text-muted-foreground">
        one event <span className="font-mono text-neutral-300">adjuster_decision</span> for the parent workflow · escalates on timeout
      </div>
      {!workerAlive && <p className="mt-2 text-[0.84rem] text-red-200">Worker is down; the sweep is parked in Diagrid. Decide once it is back.</p>}
      </div>
      <div className="flex w-full gap-2 sm:w-[30rem]">
        <Button
          size="lg"
          className="h-11 flex-1 bg-fraud text-[0.95rem] font-semibold text-fuchsia-950 hover:bg-fraud/85"
          disabled={busy || !workerAlive}
          onClick={() => decide(false)}
          aria-label="Confirm the SIU referral and deny every ring claim"
        >
          <Check className="size-4" /> Confirm referral
        </Button>
        <Button
          size="lg"
          variant="outline"
          className="h-11 flex-1 text-[0.95rem]"
          disabled={busy || !workerAlive}
          onClick={() => decide(true)}
          aria-label="Dismiss the referral and approve every ring claim"
        >
          <X className="size-4" /> Dismiss
        </Button>
      </div>
      </div>
      {msg && <p role="status" className="mt-2 text-[0.84rem] text-neutral-300">{msg}</p>}
    </motion.section>
  );
}

export function SweepView({ wf, forceMock, claimId: claimParam }: { wf: string; forceMock: boolean; claimId: string | null }) {
  const { sweep, view: v, worker: w, parent, error, now } = useSweep(wf, { forceMock, claimId: claimParam });
  const claimId = sweep?.claimId || claimParam || sweepClaim(wf) || "claim";
  const total = v?.summary.total ?? 0;
  const lastCrash = v?.crashes[v.crashes.length - 1];
  const started = !!v?.children.some((c) => c.status !== "queued");
  const down = !w.alive && started && !v?.finished;
  const downFor = now - (w.downSince ?? lastCrash?.at ?? now);
  const justBack = !down && lastCrash?.restartAt != null && now - lastCrash.restartAt < 9000;
  const status = parent?.status ?? (forceMock ? "…" : "unreachable");
  const q = (s: string) => encodeURIComponent(s);
  const liveHref = `/sweeps/${q(wf)}${claimParam ? `?claim=${q(claimParam)}` : ""}`;
  const mockHref = `/sweeps/${q(wf)}?mock=1&claim=${q(claimId)}`;
  const amounts = Object.fromEntries((v?.children ?? []).map((c) => [c.claimId, c.amount]));

  return (
    <main className="min-h-screen pb-10">
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-canvas/85 backdrop-blur-md">
        {forceMock && <MockBanner reason="?mock=1 in the address bar." liveHref={liveHref} />}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3">
          <Brand />
          <Link
            href={forceMock ? "/?mock=1" : "/"}
            className="flex items-center gap-1 rounded text-[0.85rem] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft className="size-4" aria-hidden /> Claims desk
          </Link>
          <div className="h-6 w-px bg-white/10" />
          <div className="min-w-0">
            <h1 className="flex items-baseline gap-2.5 text-[1.25rem] font-semibold tracking-tight">
              Ring sweep <span className="text-muted-foreground">·</span> <span className="font-mono">{claimId}</span>
              {total > 0 && (
                <>
                  <span className="text-muted-foreground">·</span> {total} claims
                </>
              )}
            </h1>
            <div className="truncate font-mono text-[0.78rem] text-muted-foreground">{wf}</div>
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            <Pill
              tone={/complet/i.test(status) ? "ok" : /fail|terminat|not found|unreachable/i.test(status) ? "crash" : "bright"}
              title="Parent workflow status from Diagrid Catalyst (via the orchestrator)"
            >
              Diagrid · {status}
              {parent && !parent.reachable && <span className="text-muted-foreground">(last known)</span>}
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
                  WORKER {down || (!w.alive && w.pid) ? "DOWN" : w.alive ? "ALIVE" : "…"}
                </div>
                <div className="num font-mono text-[0.75rem] text-neutral-300">
                  {down ? `pid ${w.pid ?? "?"} · down ${fmtDur(downFor)}` : w.pid ? `pid ${w.pid}` : "no heartbeat"}
                </div>
              </div>
            </div>
            <a
              href={diagridUrl(wf)}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 rounded-md border border-brand/40 bg-brand/15 px-3 py-1.5 text-[0.85rem] font-semibold text-brand-soft outline-none hover:bg-brand/25 focus-visible:ring-2 focus-visible:ring-ring"
            >
              Open sweep in Diagrid console <ArrowUpRight className="size-4" aria-hidden />
            </a>
          </div>
        </div>
      </header>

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
              <div className="flex items-center gap-4 text-[2rem] leading-none font-extrabold tracking-tight text-white">
                <ServerCrash className="size-9 text-red-300" aria-hidden />
                <span className="glitch-once inline-block">
                  Worker <span className="text-red-300">DOWN</span>
                </span>
                <span className="num rounded-lg bg-black/30 px-3 py-1 font-mono text-red-100">{fmtDur(downFor)}</span>
                <span className="text-red-300/80">·</span>
                <span className="text-[1.5rem] font-bold">
                  {lastCrash?.inFlight.length ?? 0} of {total} children in flight
                </span>
              </div>
              <div className="max-w-[44rem] text-[1rem] leading-snug text-red-50/90">
                One worker process serves the whole sweep. Diagrid holds the parent and every child workflow; this screen is fed by the graph
                service, which never died.
              </div>
            </div>
          </motion.div>
        )}
        {justBack && lastCrash && (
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
              <div className="text-[0.95rem] text-emerald-100/85">
                Diagrid replayed finished steps and resumed every in-flight child; agent turns that finished during the outage came back from the
                ledger.
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {!forceMock && error && (
        <div
          role="status"
          className={cn(
            "mx-5 mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border px-5 py-4",
            error.kind === "unreachable" ? "border-crash/50 bg-crash/10 text-red-100" : "border-white/10 bg-panel/90",
          )}
        >
          {error.kind === "unreachable" ? <WifiOff className="size-7 text-red-300" aria-hidden /> : <SearchX className="size-7 text-muted-foreground" aria-hidden />}
          <div className="min-w-0 flex-1">
            <h2 className="text-[1.15rem] font-semibold">
              {error.kind === "unreachable" ? (
                "Graph service unreachable on :7400"
              ) : (
                <>
                  Sweep <span className="font-mono">{wf}</span> not found on the graph service — the sweep API may not be live yet
                </>
              )}
            </h2>
            <p className="text-[0.9rem] text-neutral-300">
              {error.kind === "unreachable"
                ? `${error.message}. ${sweep ? "Showing the last data received; " : ""}no mock data is shown. Still retrying every 2 s.`
                : "Still polling every 2 s: this page lights up as soon as GET /sweeps/{wf} answers."}
            </p>
          </div>
          {error.kind === "not_found" && (
            <Link
              href={mockHref}
              className="rounded-md border border-amber-300/50 bg-amber-400/15 px-3 py-1.5 text-[0.9rem] font-semibold text-amber-100 outline-none hover:bg-amber-400/25 focus-visible:ring-2 focus-visible:ring-ring"
            >
              Open the simulated sweep
            </Link>
          )}
        </div>
      )}

      {!v && !error && (
        <p role="status" className="px-5 pt-6 text-[1rem] text-muted-foreground">
          Loading sweep {wf}…
        </p>
      )}

      {v && (
        <>
          {sweep && !forceMock && (
            <div className="px-5 pt-4 empty:hidden">
              <RingDecision wf={wf} sweep={sweep} workerAlive={w.alive} total={total} />
            </div>
          )}
          <section aria-label="Sweep summary" className="grid grid-cols-2 gap-4 px-5 pt-4 lg:grid-cols-4">
            <Stat label="Children done" value={`${v.summary.done}/${v.summary.total}`} sub="claim workflows finished" tone={v.summary.done === v.summary.total ? "text-ok" : undefined} />
            <Stat label="Ledger hits" value={v.summary.ledgerHits} sub="finished agent turns reused · 0 tokens" tone="text-ledger" />
            <Stat
              label="Crashes survived"
              value={v.summary.crashesSurvived}
              sub={v.crashes.length > v.summary.crashesSurvived ? "worker down — resuming" : "one worker, every child resumed"}
              tone={v.crashes.length ? "text-red-300" : undefined}
            />
            <Stat label="Tokens" value={fmtTok(v.summary.tokens)} sub={`all children · via ${v.summary.tokenSource === "nasiko" ? "Nasiko" : v.summary.tokenSource === "relate" ? "Relate attempts" : "Nasiko + Relate"}`} />
          </section>
          <div className="grid grid-cols-12 gap-4 px-5 pt-4">
            <div className="col-span-12 2xl:col-span-9">
              <SweepTimeline v={v} now={now} mock={forceMock} />
            </div>
            <aside className="col-span-12 flex flex-col gap-4 2xl:col-span-3">
              <ReferralCard r={sweep?.referral ?? null} v={v} wf={wf} amounts={amounts} />
            </aside>
          </div>
        </>
      )}
    </main>
  );
}
