"use client";
import { useState } from "react";
import { motion } from "motion/react";
import { Check, Gavel, Hourglass, Skull, Timer, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fmtDur, fmtTok, type Derived, type Witness } from "@/lib/derive";
import type { Decision, DiagridState, Mode, Payout } from "@/lib/types";
import { Panel, Pill, money } from "@/components/ui-bits";

// ---------- Three-witness receipt ----------
const DG: Record<Witness["diagrid"], [string, string]> = {
  completed: ["completed", "text-ok"],
  "in-flight": ["in flight", "text-run"],
  pending: ["—", "text-muted-foreground"],
  unknown: ["unknown", "text-muted-foreground"],
};

export function Receipts({ d, diagrid }: { d: Derived; diagrid: DiagridState | null }) {
  const stale = diagrid && !diagrid.reachable;
  const bad = d.witnesses.filter((w) => w.mismatch).length;
  return (
    <Panel
      title="Three-witness receipt"
      meta={bad ? <Pill tone="crash">{bad} mismatch{bad > 1 ? "es" : ""}</Pill> : <Pill tone="ok">all witnesses agree</Pill>}
      bodyClassName="p-0"
    >
      <table className="w-full text-[0.86rem]">
        <thead>
          <tr className="border-b border-white/[0.06] text-left text-[0.72rem] uppercase tracking-[0.1em] text-muted-foreground">
            <th className="px-4 py-2 font-medium">Step</th>
            <th className="px-3 py-2 font-medium">
              Diagrid {stale && <span className="normal-case tracking-normal text-red-300">(last known)</span>}
            </th>
            <th className="px-3 py-2 font-medium">Nasiko</th>
            <th className="px-3 py-2 font-medium">Relate</th>
            <th className="px-3 py-2 text-right font-medium">Verdict</th>
          </tr>
        </thead>
        <tbody>
          {d.witnesses.map((w) => {
            const [dgText, dgCls] = DG[w.diagrid];
            return (
              <tr key={w.step} className={cn("border-b border-white/[0.04] whitespace-nowrap last:border-0", w.mismatch && "bg-crash/10")}>
                <td className="px-4 py-2 font-mono text-[0.85rem]">{w.step}</td>
                <td className={cn("px-3 py-2", dgCls, stale && "opacity-70")}>{dgText}</td>
                <td className="num px-3 py-2">
                  {w.nasikoTurns ? (
                    <span className={cn(w.nasikoTurns > 1 && "font-semibold text-red-300")}>
                      {w.nasikoTurns} turn{w.nasikoTurns > 1 && "s"} · {fmtTok(w.nasikoTokens)} tok
                    </span>
                  ) : (
                    <span className="text-muted-foreground">{w.relateAttempts ? "no LLM" : "—"}</span>
                  )}
                </td>
                <td className="num px-3 py-2">
                  {w.relateAttempts ? (
                    <span>
                      {w.relateAttempts} attempt{w.relateAttempts > 1 && "s"}
                      {w.ledgerHit && <span className="ml-1.5 text-ledger">· ledger hit</span>}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right">
                  {w.mismatch ? (
                    <span
                      className="inline-flex items-center gap-1 font-medium whitespace-nowrap text-red-300"
                      title={w.nasikoTurns > 1 ? `Nasiko saw ${w.nasikoTurns} LLM turns; Diagrid completed the step once` : "Diagrid completed it, Relate has no finished attempt"}
                    >
                      <X className="size-4" aria-hidden />
                      {w.mismatch}
                    </span>
                  ) : w.relateAttempts || w.diagrid === "completed" ? (
                    <Check className="ml-auto size-4 text-ok" aria-label="witnesses agree" />
                  ) : (
                    <span className="text-muted-foreground">·</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Panel>
  );
}

// ---------- Cost ledger ----------
export function CostLedger({
  d,
  base,
  baseRecorded,
  mode,
  payout,
}: {
  d: Derived;
  base: Derived | null;
  baseRecorded: boolean;
  mode: Mode;
  payout: Payout | null;
}) {
  const t = d.totals;
  const crashed = d.crashes.length > 0;
  const durable = mode === "durable";
  const headline = durable ? t.savedTokens : t.wastedTokens;
  const max = Math.max(t.tokens, base?.totals.tokens ?? 0, 1);
  const cols: { name: string; tokens: number; calls: number; wall: number; tone?: string }[] = [
    { name: crashed ? "Before crash" : "So far", tokens: t.before.tokens, calls: t.before.calls, wall: t.before.wallMs },
    ...(crashed ? [{ name: "After restart", tokens: t.after.tokens, calls: t.after.calls, wall: t.after.wallMs }] : []),
    ...(base
      ? [
          {
            name: `${durable ? "Naive" : "Durable"} baseline`,
            tokens: base.totals.tokens,
            calls: base.totals.calls,
            wall: base.totals.wallMs,
            tone: "text-muted-foreground",
          },
        ]
      : []),
  ];
  return (
    <Panel title="Cost ledger" meta={<span className="text-[0.75rem] text-muted-foreground">tokens from Nasiko · per StepAttempt</span>}>
      <div className="flex items-end justify-between gap-4">
        <div>
          <div className={cn("num text-[2.6rem] leading-none font-semibold tracking-tight", durable ? "text-ok" : "text-dup")}>
            {headline.toLocaleString("en-US")}
          </div>
          <div className="mt-1.5 text-[0.9rem] text-slate-300">
            {durable ? "tokens saved by durable resume" : "tokens wasted re-running finished steps"}
          </div>
        </div>
        <div className="text-right text-[0.8rem] leading-relaxed text-muted-foreground">
          {durable ? (
            <>
              <div>{t.replayedSteps} steps replayed · 0 tok</div>
              <div>{t.ledgerHits} ledger hit{t.ledgerHits === 1 ? "" : "s"}</div>
              <div>{t.savedCalls} LLM calls not repeated</div>
            </>
          ) : (
            <div>no history: restarted from step 1</div>
          )}
        </div>
      </div>

      {/* durable vs baseline bars */}
      <div className="mt-4 space-y-2">
        <Bar label="This run" value={t.tokens} max={max} cls={durable ? "bg-ok" : "bg-dup"} />
        {base && <Bar label={`${durable ? "Naive" : "Durable"}${baseRecorded ? " (recorded)" : ""}`} value={base.totals.tokens} max={max} cls="bg-slate-500" />}
      </div>

      <table className="num mt-4 w-full text-[0.85rem]">
        <thead>
          <tr className="text-left text-[0.72rem] uppercase tracking-[0.1em] text-muted-foreground">
            <th className="py-1 font-medium" />
            {cols.map((c) => (
              <th key={c.name} className="py-1 text-right font-medium">
                {c.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-white/[0.06]">
            <td className="py-1.5 text-muted-foreground">Tokens</td>
            {cols.map((c) => (
              <td key={c.name} className={cn("py-1.5 text-right", c.tone)}>
                {c.tokens.toLocaleString("en-US")}
              </td>
            ))}
          </tr>
          <tr className="border-t border-white/[0.06]">
            <td className="py-1.5 text-muted-foreground">LLM calls</td>
            {cols.map((c) => (
              <td key={c.name} className={cn("py-1.5 text-right", c.tone)}>
                {c.calls}
              </td>
            ))}
          </tr>
          <tr className="border-t border-white/[0.06]">
            <td className="py-1.5 text-muted-foreground">Wall time</td>
            {cols.map((c) => (
              <td key={c.name} className={cn("py-1.5 text-right", c.tone)}>
                {fmtDur(c.wall)}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
      {crashed && <div className="mt-1 text-[0.78rem] text-muted-foreground">worker down for {fmtDur(t.downMs)} in total</div>}

      <div
        className={cn(
          "mt-3 flex items-center justify-between rounded-lg border px-3 py-2 text-[0.85rem]",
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
                ? `${payout.duplicateAttempts} duplicate payout attempt${payout.duplicateAttempts > 1 ? "s" : ""} ${durable ? "blocked" : "— double spend"}`
                : "0 duplicate attempts"}
            </span>
          </>
        ) : (
          <span>No payout yet · Payout is a MERGE, so it can only happen once</span>
        )}
      </div>
    </Panel>
  );
}

function Bar({ label, value, max, cls }: { label: string; value: number; max: number; cls: string }) {
  return (
    <div className="flex items-center gap-3 text-[0.8rem]">
      <span className="w-32 shrink-0 text-muted-foreground">{label}</span>
      <div className="h-3 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
        <motion.div className={cn("h-full rounded-full", cls)} animate={{ width: `${(value / max) * 100}%` }} transition={{ duration: 0.4 }} />
      </div>
      <span className="num w-16 shrink-0 text-right font-medium">{fmtTok(value)}</span>
    </div>
  );
}

// ---------- Approval card ----------
const GATE_TIMEOUT = 10 * 60 * 1000;

export function ApprovalCard({
  d,
  now,
  workerAlive,
  decision,
  recommendation,
  amount,
  onDecide,
}: {
  d: Derived;
  now: number;
  workerAlive: boolean;
  decision: Decision | null;
  recommendation: { recommendation?: string; rationale?: string; confidence?: number } | null;
  amount: number | null;
  onDecide: (approved: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  // The wait segment is Diagrid's wait_for_external_event after the instant adjuster_gate activity.
  const wait = [...d.lanes.find((l) => l.step === "adjuster_gate")!.segments].reverse().find((s) => s.kind === "waiting");
  if (!wait) return null;
  const left = GATE_TIMEOUT - (now - wait.start);

  if (!wait.live) {
    return (
      <div className="flex items-start gap-3 rounded-xl border border-ok/30 bg-ok/[0.07] px-4 py-3 text-[0.9rem]">
        <Gavel className="mt-0.5 size-5 shrink-0 text-ok" aria-hidden />
        <span>
          <span className="font-semibold">{decision ? decision.outcome.replaceAll("_", " ") : "Decision received"}</span>
          {decision?.rationale && <span className="text-slate-300"> · {decision.rationale.split(":")[0]}</span>}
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
            waiting on event <span className="font-mono text-slate-300">adjuster_decision</span> · escalates to a senior adjuster on timeout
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
        <p className="mt-3 rounded-lg bg-black/25 px-3 py-2 text-[0.84rem] leading-snug text-slate-200">
          <span className="font-semibold text-foreground">Fraud Investigator recommends {recommendation.recommendation}</span>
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

// ---------- Chaos menu ----------
export function ChaosPanel({
  d,
  workerAlive,
  onKill,
  onKillDuring,
  onRateLimit,
}: {
  d: Derived;
  workerAlive: boolean;
  onKill: () => Promise<void>;
  onKillDuring: (step: string) => Promise<void>;
  onRateLimit: () => Promise<void>;
}) {
  const steps = d.lanes.map((l) => l.step);
  const cur = d.currentStep ? steps.indexOf(d.currentStep) : -1;
  const next = steps[Math.min(cur + 1, steps.length - 1)] ?? "settle";
  const off = !workerAlive || d.finished;
  return (
    <Panel title="Chaos" meta={<span className="text-[0.75rem] text-muted-foreground">real os._exit on the worker</span>}>
      <div className="flex flex-col gap-2">
        <Button
          size="lg"
          disabled={off}
          onClick={onKill}
          className="h-12 bg-crash text-[1rem] font-semibold text-white shadow-[0_0_30px_-8px_rgb(239_68_68/0.8)] hover:bg-crash/85"
          aria-label="Kill the orchestrator worker now"
        >
          <Skull className="size-5" /> Kill worker now
        </Button>
        <div className="grid grid-cols-2 gap-2">
          <Button variant="outline" size="lg" disabled={off} onClick={() => onKillDuring(next)} className="h-10" aria-label={`Kill the worker during step ${next}`}>
            <Skull className="size-4 text-red-300" /> Kill during <span className="font-mono">{next}</span>
          </Button>
          <Button variant="outline" size="lg" disabled={off} onClick={onRateLimit} className="h-10" aria-label="Inject two 429 rate limit errors">
            <Zap className="size-4 text-run" /> Inject 429 ×2
          </Button>
        </div>
      </div>
    </Panel>
  );
}
