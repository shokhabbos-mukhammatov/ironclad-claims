"use client";
// "Verify it yourself": for each claim on this screen, the independent place a judge can check it (each sponsor's
// own console or raw data), what to look for there, and what this screen currently shows for comparison.
import { useState } from "react";
import { ArrowUpRight, Check, ClipboardCopy, ScanSearch } from "lucide-react";
import { GRAPH, diagridUrl } from "@/lib/api";
import { fmtTok, type Derived } from "@/lib/derive";
import type { DiagridState, Mode, NasikoRun } from "@/lib/types";
import { cn } from "@/lib/utils";

const REPO = "https://github.com/shokhabbos-mukhammatov/ironclad-claims/blob/main";

function Out({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2.5 py-1 text-[0.85rem] font-semibold text-brand-soft ring-1 ring-white/10 outline-none hover:bg-white/[0.1] focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
      <ArrowUpRight className="size-3.5" aria-hidden />
    </a>
  );
}

function Cypher({ query }: { query: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-lg bg-black/40 px-3 py-2 pr-11 font-mono text-[0.78rem] leading-relaxed text-neutral-200 ring-1 ring-white/[0.06]">{query}</pre>
      <button
        type="button"
        onClick={() => navigator.clipboard?.writeText(query).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)))}
        className="absolute top-1.5 right-1.5 grid size-7 place-items-center rounded-md text-muted-foreground outline-none hover:bg-white/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Copy Cypher query"
      >
        {copied ? <Check className="size-4 text-ok" aria-hidden /> : <ClipboardCopy className="size-4" aria-hidden />}
      </button>
    </div>
  );
}

function Check1({ who, sponsor, tone, children }: { who: string; sponsor: string; tone: string; children: React.ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-2 bg-panel px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className={cn("text-[0.95rem] font-bold tracking-tight", tone)}>{sponsor}</h3>
        <span className="truncate text-[0.72rem] text-muted-foreground">{who}</span>
      </div>
      {children}
    </li>
  );
}

const Look = ({ children }: { children: React.ReactNode }) => (
  <p className="text-[0.85rem] leading-snug text-neutral-300">
    <span className="font-semibold text-foreground">Look for: </span>
    {children}
  </p>
);
const Shows = ({ children }: { children: React.ReactNode }) => (
  <p className="text-[0.8rem] leading-snug text-muted-foreground">
    <span className="font-medium">This screen shows: </span>
    {children}
  </p>
);

export function VerifyPanel({
  wf,
  mode,
  claimId,
  d,
  diagrid,
  nasiko,
  mock,
}: {
  wf: string;
  mode: Mode;
  claimId: string | null;
  d: Derived;
  diagrid: DiagridState | null;
  nasiko: NasikoRun | null;
  mock: boolean;
}) {
  const inv = d.witnesses.find((w) => w.step === "investigate");
  const crashed = d.crashes.length > 0;
  const q = (s: string) => JSON.stringify(s);
  return (
    <details id="verify" open className="group scroll-mt-24 rounded-xl border border-brand/20 bg-panel/90">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ScanSearch className="size-5 text-brand" aria-hidden />
        <h2 className="text-[0.8rem] font-semibold uppercase tracking-[0.12em] text-brand-soft">Verify it yourself</h2>
        <span className="text-[0.85rem] text-muted-foreground">
          every number above, checked somewhere this UI does not control · same id everywhere: <span className="font-mono text-neutral-300">{wf}</span>
        </span>
        {mock && <span className="rounded bg-amber-400 px-1.5 text-[0.75rem] font-bold text-amber-950">simulated run: these links will not find it</span>}
        <span className="ml-auto text-[0.8rem] text-muted-foreground group-open:hidden">show</span>
        <span className="ml-auto hidden text-[0.8rem] text-muted-foreground group-open:inline">hide</span>
      </summary>
      <ul className="grid grid-cols-1 gap-px overflow-hidden rounded-b-xl border-t border-white/[0.06] bg-white/[0.05] md:grid-cols-2 2xl:grid-cols-4">
        <Check1 sponsor="Diagrid · workflow history" who="for Mark Fussell, Yaron Schneider" tone="text-brand-soft">
          <div className="flex flex-wrap gap-1.5">
            <Out href={diagridUrl(wf)}>Diagrid console</Out>
          </div>
          <Look>
            {crashed
              ? "investigate scheduled once, completed once, although the worker was killed inside it; the steps before it completed once and were never re-run."
              : "every step scheduled once and completed once."}
          </Look>
          <Shows>
            Diagrid status {diagrid?.status ?? "unreachable"}
            {crashed && ` · ${d.crashes.length} crash${d.crashes.length > 1 ? "es" : ""}, ${d.totals.replayedSteps} steps replayed from history`}
          </Shows>
        </Check1>

        <Check1 sponsor="Nasiko · per-turn record" who="for Rahul Todkar" tone="text-violet-200">
          <div className="flex flex-wrap gap-1.5">
            {nasiko?.sessionUrl ? <Out href={nasiko.sessionUrl}>Nasiko session</Out> : <span className="text-[0.85rem] text-muted-foreground">session link appears once Nasiko answers</span>}
            <Out href={`${GRAPH}/runs/${encodeURIComponent(wf)}/nasiko`}>turns as JSON</Out>
          </div>
          <Look>
            {mode === "durable"
              ? "one investigator turn for this run, even though Relate shows the investigate step started twice."
              : "two investigator turns for one investigate step: the no-ledger run paid for the same work twice."}
          </Look>
          <Shows>
            {inv?.nasikoTurns ?? 0} investigator turn{inv?.nasikoTurns === 1 ? "" : "s"} · {fmtTok(inv?.nasikoTokens ?? 0)} tokens
            {nasiko?.available ? "" : " (Nasiko unavailable right now)"}
          </Shows>
        </Check1>

        <Check1 sponsor="Relate · the graph itself" who="for Benjamin Squire" tone="text-fuchsia-200">
          <Cypher
            query={`MATCH (a:StepAttempt {wf: ${q(wf)}})\nRETURN a.step, a.attempt, a.pid, a.status, a.ledgerHit\nORDER BY a.startedAt`}
          />
          {claimId && <Cypher query={`MATCH (p:Payout {claimId: ${q(claimId)}})\nRETURN p.amount, p.duplicateAttempts`} />}
          <div className="flex flex-wrap gap-1.5">
            <Out href={`${GRAPH}/runs/${encodeURIComponent(wf)}/timeline`}>timeline JSON (same rows)</Out>
          </div>
          <Look>
            {crashed
              ? "investigate attempt 1 under the killed pid never ended; attempt 2 under the new pid has ledgerHit = true. At most one Payout per claim (a MERGE on claimId)."
              : "one attempt per step; at most one Payout per claim (a MERGE on claimId)."}
          </Look>
          <Shows>
            investigate: {inv?.relateAttempts ?? 0} attempt{inv?.relateAttempts === 1 ? "" : "s"}
            {inv?.ledgerHit ? ", ledger hit" : ""} · {d.totals.ledgerHits} ledger hit{d.totals.ledgerHits === 1 ? "" : "s"} in the run
          </Shows>
        </Check1>

        <Check1 sponsor="CrewAI + the why" who="for Lorenze Jay, and everyone" tone="text-emerald-200">
          <div className="flex flex-wrap gap-1.5">
            <Out href={`${REPO}/agents/src/ironclad.py`}>the crew (code)</Out>
            <Out href={`${REPO}/WHY-IT-MATTERS.md`}>WHY-IT-MATTERS.md</Out>
          </div>
          <Look>
            a two-agent investigator crew (Graph Analyst + Fraud Investigator) whose tools query Relate; its tool calls appear as spans in the Nasiko
            trace of the investigator turn. The one-pager sources every fraud and cost figure.
          </Look>
        </Check1>
      </ul>
    </details>
  );
}
