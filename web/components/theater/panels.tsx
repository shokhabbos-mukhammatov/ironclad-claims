"use client";
import { useState } from "react";
import { motion } from "motion/react";
import { ArrowUpRight, Check, Gavel, Hourglass, ShieldCheck, Skull, Timer, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fmtDur, fmtTok, type Derived } from "@/lib/derive";
import type { Decision, DiagridState, Mode, NasikoRun, Payout } from "@/lib/types";
import { Panel, Pill, money } from "@/components/ui-bits";
// The beam means "verified: work done once"; it only goes on surfaces that earned it.
import { BorderBeam } from "@/components/ui/border-beam";

export const usd = (n: number | null | undefined) => (n == null ? "—" : `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`);

function LinkOut({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {children}
      <ArrowUpRight className="size-3.5" aria-hidden />
    </a>
  );
}

// ---------- Three-witness receipt ----------
// Relate (our StepAttempts) and Nasiko (its own per-turn record) side by side, per step. Diagrid's per-step
// history is not exposed by the orchestrator, so its witness is the run status plus its own console.
export function Receipts({
  d,
  diagrid,
  diagridHref,
  nasiko,
}: {
  d: Derived;
  diagrid: DiagridState | null;
  diagridHref: string;
  nasiko: NasikoRun | null;
}) {
  const bad = d.witnesses.filter((w) => w.mismatch).length;
  const proofs = d.witnesses.filter((w) => w.proof).length;
  const nasikoOk = !!nasiko?.available;
  return (
    <Panel
      title="Three-witness receipt"
      className="relative overflow-hidden"
      meta={
        bad ? (
          <Pill tone="crash">agent work paid twice on {bad} step{bad > 1 ? "s" : ""}</Pill>
        ) : proofs ? (
          <Pill tone="ok">re-executed, paid once</Pill>
        ) : (
          <Pill tone="muted">no duplicate agent work</Pill>
        )
      }
      bodyClassName="p-0"
    >
      <div className="grid grid-cols-1 gap-px border-b border-white/[0.06] bg-white/[0.04] sm:grid-cols-2">
        <div className="bg-panel px-4 py-2.5">
          <div className="text-[0.72rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">Diagrid · run status</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2">
            <span className={cn("font-mono text-[1rem] font-semibold", /complet/i.test(diagrid?.status ?? "") ? "text-ok" : "text-foreground")}>
              {diagrid?.status ?? "orchestrator unreachable"}
            </span>
            {diagrid && !diagrid.reachable && <span className="text-[0.78rem] text-red-300">last known · worker down</span>}
            <LinkOut href={diagridHref} className="ml-auto bg-brand/10 text-brand-soft ring-1 ring-brand/30">
              step history in Diagrid console
            </LinkOut>
          </div>
        </div>
        <div className="bg-panel px-4 py-2.5">
          <div className="text-[0.72rem] font-semibold uppercase tracking-[0.1em] text-muted-foreground">Nasiko · its own turn record</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2">
            <span className="num font-mono text-[1rem] font-semibold">
              {nasikoOk ? `${nasiko!.totals.turns} turns · ${fmtTok(nasiko!.totals.tokens)} tok · ${usd(nasiko!.totals.costUsd)}` : "unavailable"}
            </span>
            {nasiko?.sessionUrl && (
              <LinkOut href={nasiko.sessionUrl} className="ml-auto bg-violet-400/10 text-violet-200 ring-1 ring-violet-300/30">
                session
              </LinkOut>
            )}
          </div>
        </div>
      </div>
      <table className="w-full text-[0.86rem] leading-snug">
        <thead>
          <tr className="border-b border-white/[0.06] text-left text-[0.72rem] uppercase tracking-[0.1em] text-muted-foreground">
            <th className="px-4 py-2 font-medium">Step</th>
            <th className="px-3 py-2 font-medium">Relate · attempts</th>
            <th className="px-3 py-2 font-medium">Nasiko · agent turns</th>
            <th className="px-4 py-2 text-right font-medium">Verdict</th>
          </tr>
        </thead>
        <tbody>
          {d.witnesses.map((w) => {
            const lane = d.lanes.find((l) => l.step === w.step)!;
            const killed = lane.segments.filter((s) => s.kind === "interrupted").length;
            const replayed = lane.segments.some((s) => s.kind === "replayed");
            return (
              <tr
                key={w.step}
                className={cn(
                  "border-b border-white/[0.04] last:border-0",
                  w.mismatch && "bg-crash/12",
                  w.proof && "bg-ok/10 shadow-[inset_3px_0_0_0_var(--color-ok)]",
                )}
              >
                <td className="px-4 py-2 align-top font-mono text-[0.86rem] whitespace-nowrap">{w.step}</td>
                <td className="num px-3 py-2 align-top">
                  {w.relateAttempts ? (
                    <span className={cn(w.proof && "font-semibold")}>
                      {w.relateAttempts} attempt{w.relateAttempts > 1 && "s"}
                      {killed > 0 && <span className="text-red-300"> · {killed} killed</span>}
                      {w.ledgerHit && <span className="text-ledger"> · ledger hit</span>}
                      {replayed && <span className="text-neutral-400"> · replayed</span>}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                <td className="num px-3 py-2 align-top">
                  {w.nasikoTurns ? (
                    <span className={cn(w.nasikoTurns > 1 && "font-semibold text-red-300", w.proof && "font-semibold text-ok")}>
                      {w.nasikoTurns} turn{w.nasikoTurns > 1 && "s"} · {fmtTok(w.nasikoTokens)} tok
                      {w.nasikoUsd != null && <span className="text-muted-foreground"> · {usd(w.nasikoUsd)}</span>}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">{w.relateAttempts ? "no LLM" : "—"}</span>
                  )}
                </td>
                <td className="px-4 py-2 text-right align-top whitespace-nowrap">
                  {w.mismatch ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-red-300" title="Nasiko recorded more than one agent turn for this step">
                      <X className="size-4" aria-hidden /> {w.mismatch}
                    </span>
                  ) : w.proof ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-ok" title="Two attempts in Relate, one turn in Nasiko: the ledger reused the finished work">
                      <ShieldCheck className="size-4" aria-hidden /> work done once
                    </span>
                  ) : w.relateOk ? (
                    <Check className="ml-auto size-4 text-ok" aria-label="ok" />
                  ) : (
                    <span className="text-muted-foreground">·</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {proofs > 0 && !bad && <BorderBeam size={90} duration={7} colorFrom="#22d3ee" colorTo="#34d399" borderWidth={1.5} />}
    </Panel>
  );
}

// ---------- Headline: tokens saved (durable) / wasted (naive) ----------
export function SavingsHero({ d, base, baseRecorded, mode, payout }: { d: Derived; base: Derived | null; baseRecorded: boolean; mode: Mode; payout: Payout | null }) {
  const t = d.totals;
  const durable = mode === "durable";
  const tokens = durable ? t.savedTokens : t.wastedTokens;
  const dollars = durable ? t.savedUsd : t.wastedUsd;
  const otherLabel = durable ? "without ledger" : "durable";
  return (
    <section
      className={cn(
        "relative overflow-hidden rounded-xl border p-4",
        durable ? "border-ok/35 bg-gradient-to-br from-ok/[0.14] to-ok/[0.02]" : "border-dup/40 bg-gradient-to-br from-dup/[0.14] to-dup/[0.02]",
      )}
      aria-label={durable ? "Tokens saved by durable resume" : "Tokens wasted without the ledger"}
    >
      <div className="text-[0.75rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
        {durable ? "Tokens saved by durable resume" : "Tokens wasted · no ledger (plain at-least-once)"}
      </div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-4">
        <motion.span
          key={tokens}
          initial={{ opacity: 0.4, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          className={cn("num text-[3.6rem] leading-none font-bold tracking-tight", durable ? "text-ok" : "text-dup")}
        >
          {tokens.toLocaleString("en-US")}
        </motion.span>
        {dollars != null && <span className={cn("num text-[1.8rem] font-semibold", durable ? "text-emerald-200" : "text-indigo-200")}>{usd(dollars)}</span>}
      </div>
      <p className="mt-2 text-[0.9rem] leading-snug text-neutral-300">
        {durable
          ? t.savedSteps.length
            ? `The ${t.savedSteps.join(", ")} turn finished while the worker was dead, so the restarted step reused it from the ledger.`
            : "Nothing reused yet."
          : t.wastedTokens
            ? "Without the ledger, the interrupted agent turn was paid for twice."
            : "No agent turn has run twice yet."}
      </p>
      {base && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <Compare label="investigation turns" mine={t.investigateTurns} other={base.totals.investigateTurns} otherLabel={otherLabel} durable={durable} />
          {/* Not a cross-run cost: two LLM runs differ in tokens, so only same-run facts sit beside the turn count. */}
          <div className="rounded-lg bg-black/25 px-3 py-2">
            <div className="text-[0.72rem] uppercase tracking-[0.1em] text-muted-foreground">steps replayed</div>
            <div className="num mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[1.35rem] leading-tight font-bold">
              <span className={durable ? "text-ok" : "text-dup"}>{t.replayedSteps}</span>
              <span className="text-[0.95rem] font-medium text-muted-foreground">· 0 tokens</span>
            </div>
            <div className="text-[0.72rem] text-muted-foreground">finished before the crash, not run again</div>
          </div>
        </div>
      )}
      <PayoutLine payout={payout} durable={durable} />
      <div className="mt-2 text-[0.75rem] text-muted-foreground">
        {t.source === "nasiko" ? "Measured by Nasiko" : "From Relate attempts (Nasiko unavailable)"}
        {base && ` · compared with ${baseRecorded ? "a recorded" : "the real"} ${otherLabel} run`}
      </div>
      {durable && tokens > 0 && <BorderBeam size={90} duration={7} colorFrom="#22d3ee" colorTo="#34d399" borderWidth={1.5} />}
    </section>
  );
}

function Compare({
  label,
  mine,
  other,
  otherLabel,
  durable,
  fmt = (n: number) => String(n),
}: {
  label: string;
  mine: number;
  other: number;
  otherLabel: string;
  durable: boolean;
  fmt?: (n: number) => string;
}) {
  return (
    <div className="rounded-lg bg-black/25 px-3 py-2">
      <div className="text-[0.72rem] uppercase tracking-[0.1em] text-muted-foreground">{label}</div>
      <div className="num mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[1.35rem] leading-tight font-bold">
        <span className={durable ? "text-ok" : "text-dup"}>{fmt(mine)}</span>
        <span className="text-[0.95rem] font-medium text-muted-foreground">vs</span>
        <span className="text-neutral-300">{fmt(other)}</span>
      </div>
      <div className="text-[0.72rem] text-muted-foreground">this run vs {otherLabel}</div>
    </div>
  );
}

function PayoutLine({ payout, durable }: { payout: Payout | null; durable: boolean }) {
  return (
    <div
      className={cn(
        "mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[0.85rem]",
        !payout ? "border-white/10 text-muted-foreground" : payout.duplicateAttempts && !durable ? "border-crash/40 bg-crash/10" : "border-ok/30 bg-ok/[0.07]",
      )}
    >
      {payout ? (
        <>
          <span>
            <span className="font-semibold">{money(payout.amount)}</span> paid <span className="font-semibold">once</span>
            {payout.approvedBy && <span className="text-muted-foreground"> · {payout.approvedBy}</span>}
          </span>
          <span className={cn(payout.duplicateAttempts ? (durable ? "text-ok" : "text-red-300") : "text-muted-foreground")}>
            {payout.duplicateAttempts
              ? `${payout.duplicateAttempts} duplicate payout attempt${payout.duplicateAttempts > 1 ? "s" : ""} blocked by MERGE`
              : "0 duplicate attempts"}
          </span>
        </>
      ) : (
        <span>No payout · a Payout is a MERGE, so it can only ever happen once</span>
      )}
    </div>
  );
}

// ---------- Cost ledger ----------
export function CostLedger({
  d,
  base,
  baseRecorded,
  mode,
}: {
  d: Derived;
  base: Derived | null;
  baseRecorded: boolean;
  mode: Mode;
}) {
  const t = d.totals;
  const crashed = d.crashes.length > 0;
  const durable = mode === "durable";
  const max = Math.max(t.tokens, base?.totals.tokens ?? 0, 1);
  const otherName = `${durable ? "No-ledger" : "Durable"} run`;
  const cols: { name: string; tokens: number; usd: number | null; calls: number; wall: number; tone?: string }[] = [
    { name: crashed ? "Before crash" : "So far", tokens: t.before.tokens, usd: null, calls: t.before.calls, wall: t.before.wallMs },
    ...(crashed ? [{ name: "After restart", tokens: t.after.tokens, usd: null, calls: t.after.calls, wall: t.after.wallMs }] : []),
    { name: "This run", tokens: t.tokens, usd: t.usd, calls: t.calls, wall: t.wallMs },
    ...(base ? [{ name: otherName, tokens: base.totals.tokens, usd: base.totals.usd, calls: base.totals.calls, wall: base.totals.wallMs, tone: "text-muted-foreground" }] : []),
  ];
  return (
    <Panel title="Cost ledger" meta={<span className="text-[0.75rem] text-muted-foreground">{t.source === "nasiko" ? "Nasiko turns" : "Relate attempts"}</span>}>
      <div className="space-y-2">
        <Bar label="This run" value={t.tokens} max={max} cls={durable ? "bg-ok" : "bg-dup"} extra={t.usd} />
        {base && <Bar label={`${otherName}${baseRecorded ? " (rec.)" : ""}`} value={base.totals.tokens} max={max} cls="bg-neutral-500" extra={base.totals.usd} />}
      </div>
      <table className="num mt-3 w-full text-[0.85rem]">
        <thead>
          <tr className="text-left text-[0.7rem] uppercase tracking-[0.08em] text-muted-foreground">
            <th className="py-1 font-medium" />
            {cols.map((c) => (
              <th key={c.name} className="py-1 pl-2 text-right font-medium">
                {c.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <Row label="Tokens" cols={cols} get={(c) => c.tokens.toLocaleString("en-US")} />
          {t.usd != null && <Row label="Cost" cols={cols} get={(c) => (c.usd == null ? "" : usd(c.usd))} />}
          <Row label="LLM turns" cols={cols} get={(c) => String(c.calls)} />
          <Row label="Wall time" cols={cols} get={(c) => fmtDur(c.wall)} />
        </tbody>
      </table>
      <div className="mt-1.5 text-[0.78rem] leading-snug text-muted-foreground">
        {crashed && <>Worker down {fmtDur(t.downMs)}. </>}
        {t.replayedSteps > 0 && (
          <>
            Diagrid replayed {t.replayedSteps} finished step{t.replayedSteps > 1 ? "s" : ""} from history · 0 tokens spent
            {t.replayTokens > 0 && ` (their ${fmtTok(t.replayTokens)} tokens were paid once, before the crash)`}.
          </>
        )}
      </div>

    </Panel>
  );
}

function Row<C extends { name: string; tone?: string }>({ label, cols, get }: { label: string; cols: C[]; get: (c: C) => string }) {
  return (
    <tr className="border-t border-white/[0.06]">
      <td className="py-1.5 text-muted-foreground">{label}</td>
      {cols.map((c) => (
        <td key={c.name} className={cn("py-1.5 pl-2 text-right", c.tone, c.name === "This run" && "font-semibold")}>
          {get(c)}
        </td>
      ))}
    </tr>
  );
}

function Bar({ label, value, max, cls, extra }: { label: string; value: number; max: number; cls: string; extra: number | null }) {
  return (
    <div className="flex items-center gap-3 text-[0.82rem]">
      <span className="w-32 shrink-0 truncate text-muted-foreground">{label}</span>
      <div className="h-3 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
        <motion.div className={cn("h-full rounded-full", cls)} animate={{ width: `${(value / max) * 100}%` }} transition={{ duration: 0.4 }} />
      </div>
      <span className="num w-28 shrink-0 text-right font-medium">
        {fmtTok(value)}
        {extra != null && <span className="text-muted-foreground"> · {usd(extra)}</span>}
      </span>
    </div>
  );
}

// ---------- Approval card ----------
// Orchestrator default (IRONCLAD_APPROVAL_TIMEOUT_S=600); the theater passes the live value when /health reports it.
const GATE_TIMEOUT = 10 * 60 * 1000;

export function ApprovalCard({
  d,
  now,
  workerAlive,
  decision,
  recommendation,
  amount,
  onDecide,
  timeoutMs = GATE_TIMEOUT,
}: {
  d: Derived;
  now: number;
  workerAlive: boolean;
  decision: Decision | null;
  recommendation: { recommendation?: string; rationale?: string; confidence?: number } | null;
  amount: number | null;
  onDecide: (approved: boolean) => Promise<void>;
  timeoutMs?: number;
}) {
  const [busy, setBusy] = useState(false);
  // The wait segment is Diagrid's wait_for_external_event after the instant adjuster_gate activity.
  const wait = [...d.lanes.find((l) => l.step === "adjuster_gate")!.segments].reverse().find((s) => s.kind === "waiting");
  if (!wait) return null;
  const left = timeoutMs - (now - wait.start);

  if (!wait.live) {
    return (
      <div className="flex items-start gap-3 rounded-xl border border-ok/30 bg-ok/[0.07] px-4 py-3 text-[0.9rem]">
        <Gavel className="mt-0.5 size-5 shrink-0 text-ok" aria-hidden />
        <span>
          <span className="font-semibold">{decision ? decision.outcome.replaceAll("_", " ") : "Decision received"}</span>
          {decision?.rationale && <span className="text-neutral-300"> · {decision.rationale.split(":")[0]}</span>}
          <span className="text-muted-foreground">
            {" "}
            — delivered as workflow event <span className="font-mono">adjuster_decision</span> after waiting {fmtDur(wait.end - wait.start)}
          </span>
        </span>
      </div>
    );
  }
  const click = async (ok: boolean) => {
    setBusy(true);
    try {
      await onDecide(ok);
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
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-[0.75rem] font-semibold uppercase tracking-[0.12em] text-run">
            <Hourglass className="size-4" aria-hidden /> Adjuster approval required
          </div>
          <div className="mt-1 text-[1.05rem] font-semibold">
            Pay {amount != null ? money(amount) : "this claim"}?
          </div>
          <div className="mt-0.5 text-[0.82rem] text-muted-foreground">
            waiting on event <span className="font-mono text-neutral-300">adjuster_decision</span> · escalates to a senior adjuster on timeout
          </div>
        </div>
        <div className="text-right">
          <div className="flex items-center justify-end gap-1 text-[0.72rem] uppercase tracking-wider text-muted-foreground">
            <Timer className="size-3.5" aria-hidden /> timeout
          </div>
          <div className={cn("num font-mono text-2xl font-semibold", left < 60_000 ? "text-red-300" : "text-foreground")}>{fmtDur(left)}</div>
        </div>
      </div>
      {recommendation?.recommendation && (
        <p className="mt-3 rounded-lg bg-black/25 px-3 py-2 text-[0.84rem] leading-snug text-neutral-200">
          <span className="font-semibold text-foreground">Fraud Investigator recommends {/^deny/i.test(recommendation.recommendation) ? "deny and refer to SIU" : recommendation.recommendation}</span>
          {recommendation.confidence != null && <span className="text-muted-foreground"> ({Math.round(recommendation.confidence * 100)}%)</span>}
          {recommendation.rationale && <> — {recommendation.rationale}</>}
        </p>
      )}
      {!workerAlive && (
        <p className="mt-3 text-[0.84rem] text-red-200">
          Worker is down. The workflow is parked in Diagrid and the request is still pending; decide once the worker is back.
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <Button
          size="lg"
          className="h-11 flex-1 bg-ok text-[0.95rem] font-semibold text-emerald-950 hover:bg-ok/85"
          disabled={busy || !workerAlive}
          onClick={() => click(true)}
          aria-label="Approve payout"
        >
          <Check className="size-4" /> Approve
        </Button>
        <Button size="lg" variant="outline" className="h-11 flex-1 text-[0.95rem]" disabled={busy || !workerAlive} onClick={() => click(false)} aria-label="Deny payout">
          <X className="size-4" /> Deny
        </Button>
      </div>
    </motion.section>
  );
}

// ---------- Chaos bar: one compact row of real failure injections ----------
export function ChaosBar({
  d,
  workerAlive,
  onKill,
  onKillDuring,
  onRateLimit,
  onKillAfterPayout,
}: {
  d: Derived;
  workerAlive: boolean;
  onKill: () => Promise<void>;
  onKillDuring: (step: string) => Promise<void>;
  onRateLimit: () => Promise<void>;
  onKillAfterPayout?: () => Promise<void>;
}) {
  const off = !workerAlive || d.finished;
  const quiet = "h-8 gap-1.5 border-white/10 bg-transparent px-3 text-[0.84rem] text-neutral-300 hover:bg-white/5 hover:text-foreground";
  return (
    <div role="toolbar" aria-label="Interrupt the run" className="flex flex-wrap items-center gap-2">
      <span className="mr-1 text-[0.75rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">Interrupt it</span>
      <Button
        size="sm"
        disabled={off}
        onClick={onKill}
        className="h-8 gap-1.5 bg-crash px-3 text-[0.84rem] font-semibold text-white hover:bg-crash/85"
        aria-label="Kill the orchestrator worker now"
      >
        <Skull className="size-4" /> Kill worker
      </Button>
      <Button variant="outline" size="sm" disabled={off} onClick={() => onKillDuring("investigate")} className={quiet} aria-label="Kill the worker during the investigation step">
        <Skull className="size-3.5 text-red-300" /> during investigation
      </Button>
      {onKillAfterPayout && (
        <Button
          variant="outline"
          size="sm"
          disabled={off}
          onClick={onKillAfterPayout}
          className={quiet}
          aria-label="Kill the worker right after the payout is written"
          title="Dies after the payout is written but before Diagrid records settle as done: Diagrid re-runs settle and the payout MERGE absorbs the repeat"
        >
          <Skull className="size-3.5 text-red-300" /> right after payout
        </Button>
      )}
      <Button variant="outline" size="sm" disabled={off} onClick={onRateLimit} className={quiet} aria-label="Inject two 429 rate limit errors">
        <Zap className="size-3.5 text-run" /> 429 ×2
      </Button>
      {off && <span className="text-[0.78rem] text-muted-foreground">{d.finished ? "run finished" : "worker is down"}</span>}
    </div>
  );
}
