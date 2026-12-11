"use client";
// The ring sweep on ONE time axis: the worker, the parent sweep workflow and one compact lane per child claim
// workflow. A single CRASH line crosses every lane: one worker died, every in-flight child resumed.
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { ArrowUpRight, RotateCcw, Skull } from "lucide-react";
import { cn } from "@/lib/utils";
import { fmtDur, fmtTok, type Segment, type SegKind } from "@/lib/derive";
import type { ChildStatus, SweepChildView, SweepView } from "@/lib/sweep";
import { Led, Panel, Pill, money, type Tone } from "@/components/ui-bits";

// Same palette as the Recovery Theater timeline (components/theater/timeline.tsx).
const BAR: Record<SegKind, string> = {
  done: "bg-ok/90 text-emerald-950",
  retry: "bg-ok/90 text-emerald-950",
  running: "bg-run text-amber-950 bar-live",
  waiting: "bg-run/15 text-run ring-1 ring-inset ring-run/70",
  failed: "bg-crash/85 text-white",
  interrupted: "hatch-crash text-red-200 ring-1 ring-inset ring-crash/80",
  reexec: "bg-ok text-emerald-950 ring-2 ring-inset ring-white/70",
  duplicate: "bg-dup text-indigo-950",
  ledger: "bg-ledger text-cyan-950 z-10 shadow-[0_0_14px_2px_rgb(34_211_238/0.45)]",
  replayed: "ghost-bar text-neutral-200",
};
const LEGEND: [string, string][] = [
  ["bg-ok", "done"],
  ["bg-run bar-live", "running"],
  ["ghost-bar", "replayed · 0 tokens"],
  ["bg-ok ring-2 ring-inset ring-white/70", "re-executed"],
  ["bg-ledger", "ledger hit · work reused"],
  ["hatch-crash ring-1 ring-inset ring-crash", "killed"],
];
const SHORT: Record<string, string> = {
  ingest_claim: "ingest",
  intake: "intake",
  detect_ring: "ring",
  investigate: "investigate",
  adjuster_gate: "adjuster",
  settle: "settle",
  notify: "notify",
};
const STATUS: Record<ChildStatus, Tone> = { queued: "muted", running: "run", waiting: "run", interrupted: "crash", failed: "crash", done: "ok" };

/** Longest label first; the bar shows the first one that fits. */
function labels(s: Segment, parent: boolean): string[] {
  if (parent) return [s.note];
  const n = SHORT[s.step] ?? s.step;
  switch (s.kind) {
    case "running":
      return [`${n}…`];
    case "waiting":
      return s.live ? [`${n}…`] : [n];
    case "failed":
      return [/429/.test(s.note) ? "429" : "failed"];
    case "interrupted":
      return [`${n} · killed`, "killed"];
    case "reexec":
      return [`${n} · re-run`, "re-run"];
    case "duplicate":
      return [`${n} · again`, "again"];
    case "ledger":
      return [`${n} · ledger hit`, "ledger hit", "ledger"];
    case "replayed":
      return [`replayed ×${s.step.split(",").length}`, `×${s.step.split(",").length}`];
    default:
      return [n];
  }
}

function ticks(t0: number, t1: number) {
  const span = (t1 - t0) / 1000;
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => span / s <= 9) ?? 1200;
  const out: number[] = [];
  for (let s = 0; s <= span; s += step) out.push(s);
  return out;
}

const ROW = "h-[3.75rem]";
const MIN_PX: Partial<Record<SegKind, number>> = { ledger: 64, replayed: 18 };

function Bar({ s, pct, w, t0, parent = false }: { s: Segment; pct: (t: number) => number; w: number; t0: number; parent?: boolean }) {
  const left = pct(s.start);
  const width = Math.max(pct(s.end) - left, 0.3);
  // The referral is the climax but lasts under a second: anchor it at its end and let it grow left over the
  // children bar, so its label always fits.
  const referral = s.step === "file_referral";
  const min = referral ? 250 : (MIN_PX[s.kind] ?? 6);
  const px = Math.max((width / 100) * w, min);
  const text = [...labels(s, parent), ...(referral ? ["SIU referral"] : [])].find((l) => px >= l.length * 7.6 + 16);
  const steps = s.step.split(",").join(", ");
  return (
    <motion.div
      initial={{ opacity: 0, scaleY: 0.4 }}
      animate={{ opacity: 1, scaleY: 1 }}
      transition={{ duration: 0.25 }}
      className={cn(
        "absolute top-1/2 flex h-8 -translate-y-1/2 items-center overflow-hidden rounded-md px-2 text-[0.8rem] font-semibold whitespace-nowrap",
        referral && s.kind === "done" ? "z-10 bg-fraud text-fuchsia-950 shadow-[0_0_16px_2px_rgb(232_121_249/0.45)]" : BAR[s.kind],
        referral && "z-10 justify-end",
        s.live && "bar-live",
      )}
      style={
        referral
          ? { right: `${100 - pct(s.end)}%`, width: `max(${width}%, ${min}px)` }
          : { left: `min(${left}%, calc(100% - ${min}px))`, width: `max(${width}%, ${min}px)`, transition: "width 200ms linear" }
      }
      title={`${steps} · ${s.kind}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}${s.pid ? ` · pid ${s.pid}` : ""} · ${fmtDur(s.start - t0)} → ${fmtDur(s.end - t0)}${s.note ? ` · ${s.note}` : ""}`}
    >
      {text}
    </motion.div>
  );
}

const SEG: Partial<Record<SegKind | "pending", string>> = {
  done: "done",
  retry: "done",
  duplicate: "done",
  ledger: "ledger",
  replayed: "replay",
  running: "run",
  waiting: "done",
  reexec: "done",
  interrupted: "killed",
  failed: "killed",
};

function ChildLabel({ c, mock }: { c: SweepChildView; mock: boolean }) {
  const rec = c.recommendation?.replace(/[_-]+/g, " ");
  const href = c.wf ? `/runs/${encodeURIComponent(c.wf)}?claim=${encodeURIComponent(c.claimId)}${mock ? "&mock=1" : ""}` : null;
  return (
    <li
      className={cn(ROW, "flex items-center justify-between gap-2 border-t border-white/[0.05]")}
      aria-label={`${c.claimId}: ${c.status}${rec ? `, investigator recommends ${rec}` : ""}, ${c.ledgerHits} ledger hits`}
    >
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-[1rem] font-semibold whitespace-nowrap text-foreground">{c.claimId}</span>
          {c.amount != null && <span className="num text-[0.8rem] text-neutral-400">{money(c.amount)}</span>}
        </div>
        <div className="mt-1 flex items-center gap-1.5">
          <Pill tone={STATUS[c.status]} className="px-2 py-0 text-[0.72rem] font-semibold uppercase tracking-wide">
            {c.status === "running" && <Led className="text-run" />}
            {c.status}
          </Pill>
          {rec && (
            <Pill tone={/deny|refer|fraud/i.test(rec) ? "ring" : /approv/i.test(rec) ? "ok" : "muted"} className="px-2 py-0 text-[0.72rem]" title="Investigator recommendation (ledger)">
              {rec}
            </Pill>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        {/* one LED cell per workflow step this child has (or still may) run */}
          <span className="seg w-16" aria-hidden>
            {c.d.lanes
              .filter((l) => l.attempts > 0 || c.status !== "done")
              .map((l) => (
                <i key={l.step} data-s={l.segments.at(-1)?.live ? "run" : SEG[l.state]} title={`${l.step}: ${l.state}`} />
              ))}
          </span>
        {c.ledgerHits > 0 ? (
          <span className="rounded bg-ledger/15 px-1.5 text-[0.72rem] font-semibold text-ledger" title="Re-executed steps answered by the Relate ledger (0 tokens)">
            {c.ledgerHits} ledger
          </span>
        ) : (
          c.tokens > 0 && <span className="num text-[0.72rem] text-muted-foreground">{fmtTok(c.tokens)} tok</span>
        )}
        {href && (
          <Link
            href={href}
            aria-label={`Open ${c.claimId} in its Recovery Theater`}
            title={`Open ${c.wf}`}
            className="grid size-6 place-items-center rounded-md border border-white/10 text-neutral-300 outline-none hover:bg-white/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        )}
      </div>
    </li>
  );
}

export function SweepTimeline({ v, now, mock }: { v: SweepView; now: number; mock: boolean }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(900);
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pct = (t: number) => ((t - v.t0) / (v.t1 - v.t0)) * 100;
  const n = v.children.length;

  return (
    <Panel
      title={`Fan-out timeline · ${n} child workflows on one worker`}
      meta={
        <ul className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[0.75rem] text-muted-foreground" aria-label="Legend">
          {LEGEND.map(([cls, name]) => (
            <li key={name} className="flex items-center gap-1.5">
              <span className={cn("inline-block h-2.5 w-5 rounded-[3px]", cls)} aria-hidden />
              {name}
            </li>
          ))}
        </ul>
      }
      bodyClassName="px-4 pt-2 pb-4"
    >
      <div className="flex">
        {/* lane labels */}
        <div className="w-[17rem] shrink-0 pr-3">
          <div className="h-8" />
          <div className="h-8" />
          <div className="flex h-10 items-center text-[0.8rem] font-medium uppercase tracking-wider text-muted-foreground">worker</div>
          <div className={cn(ROW, "flex flex-col justify-center border-t border-white/[0.08]")}>
            <h3 className="text-[0.95rem] font-semibold text-foreground">Sweep workflow</h3>
            <div className="text-[0.75rem] text-muted-foreground">parent · fan-out → SIU referral</div>
          </div>
          <ol aria-label="Child claim workflows">
            {v.children.map((c) => (
              <ChildLabel key={c.claimId} c={c} mock={mock} />
            ))}
          </ol>
        </div>

        {/* track: decorative bars; the lane labels and crash chips carry the text */}
        <div ref={trackRef} className="relative min-w-0 flex-1">
          <div className="h-8" />
          <div className="relative h-8 border-b border-white/[0.08]" aria-hidden>
            {ticks(v.t0, v.t1).map((s) => (
              <div key={s} className="absolute bottom-0 flex -translate-x-1/2 flex-col items-center" style={{ left: `${pct(v.t0 + s * 1000)}%` }}>
                <span className="num font-mono text-[0.72rem] text-muted-foreground">{fmtDur(s * 1000)}</span>
                <span className="mt-1 h-1.5 w-px bg-white/20" />
              </div>
            ))}
          </div>

          <div className="relative h-10" aria-hidden>
            {v.worker.map((s, i) => {
              const left = pct(s.start);
              const width = Math.max(pct(s.end) - left, 0.3);
              return (
                <div
                  key={i}
                  className={cn(
                    "absolute top-1/2 flex h-6 -translate-y-1/2 items-center overflow-hidden rounded-md px-2 text-[0.75rem] font-semibold whitespace-nowrap",
                    s.alive ? "bg-ok/15 text-ok ring-1 ring-inset ring-ok/30" : "hatch-crash text-red-200 ring-1 ring-inset ring-crash/70",
                  )}
                  style={{ left: `${left}%`, width: `${width}%` }}
                >
                  {(width / 100) * w > 70 && (s.alive ? `pid ${s.pid ?? "?"} · alive` : `DOWN ${fmtDur(s.end - s.start)}`)}
                </div>
              );
            })}
          </div>

          <div className={cn(ROW, "relative border-t border-white/[0.08] bg-white/[0.015]")} aria-hidden>
            {v.parent.map((s) => (
              <Bar key={s.key} s={s} pct={pct} w={w} t0={v.t0} parent />
            ))}
          </div>
          {v.children.map((c) => (
            <div key={c.claimId} className={cn(ROW, "relative border-t border-white/[0.05]")} aria-hidden>
              {c.segments.map((s) => (
                <Bar key={s.key} s={s} pct={pct} w={w} t0={v.t0} />
              ))}
            </div>
          ))}

          {/* overlay: downtime band, one CRASH line across every lane, the RESUMED line, now cursor */}
          <div className="pointer-events-none absolute inset-0">
            {v.crashes.map((c, i) => {
              const back = c.restartAt ?? (v.finished ? c.at : now);
              const right = pct(c.at) > 30; // chip goes left of the line once there is room
              const backLeft = c.restartAt != null && pct(c.restartAt) > 75; // RESUMED chip flips left near the edge
              const oneRow = right && !backLeft; // chips point away from each other; otherwise RESUMED drops a row
              return (
                <div key={i}>
                  <div className="hatch-down absolute top-16 bottom-0" style={{ left: `${pct(c.at)}%`, width: `${Math.max(pct(back) - pct(c.at), 0)}%` }} />
                  <motion.div
                    initial={{ scaleY: 0 }}
                    animate={{ scaleY: 1 }}
                    transition={{ duration: 0.45, ease: "easeOut" }}
                    style={{ left: `${pct(c.at)}%`, transformOrigin: "top" }}
                    className="absolute top-0 bottom-0 w-[3px] -translate-x-1/2 bg-crash shadow-[0_0_18px_4px_rgb(239_68_68/0.55)]"
                  />
                  <div
                    className={cn(
                      "absolute top-0 z-20 flex items-center gap-1.5 rounded-md whitespace-nowrap bg-crash px-2 py-1 text-[0.78rem] font-bold tracking-wide text-white shadow-lg",
                      right && "-translate-x-full",
                    )}
                    style={{ left: `calc(${pct(c.at)}% ${right ? "-" : "+"} 4px)` }}
                  >
                    <Skull className="size-3.5" aria-hidden />
                    CRASH · {c.inferred ? c.detail : `pid ${c.pid ?? "?"} killed`} · {c.inFlight.length}/{n} children in flight
                  </div>
                  {c.restartAt != null && (
                    <>
                      <div className="absolute top-0 bottom-0 w-0 -translate-x-1/2 border-l-2 border-dashed border-ok/80" style={{ left: `${pct(c.restartAt)}%` }} />
                      <div
                        className={cn(
                          "absolute z-20 flex items-center gap-1.5 rounded-md whitespace-nowrap bg-ok px-2 py-1 text-[0.78rem] font-bold tracking-wide text-emerald-950 shadow-lg",
                          oneRow ? "top-0" : "top-8",
                          backLeft && "-translate-x-full",
                        )}
                        style={{ left: `calc(${pct(c.restartAt)}% ${backLeft ? "-" : "+"} 4px)` }}
                      >
                        <RotateCcw className="size-3.5" aria-hidden />
                        RESUMED · pid {c.newPid ?? "?"} · {c.resumed.length}/{c.inFlight.length} children
                      </div>
                    </>
                  )}
                </div>
              );
            })}
            {!v.finished && <div className="absolute top-16 bottom-0 w-px bg-white/35" style={{ left: `${pct(now)}%` }} />}
          </div>
        </div>
      </div>
    </Panel>
  );
}
