"use client";
// Temporal/Inngest-style waterfall: one lane per workflow step on a shared time axis, a worker lane on top,
// a red CRASH line where the process died and a restart marker where Diagrid resumed it.
import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { RotateCcw, Skull } from "lucide-react";
import { cn } from "@/lib/utils";
import { fmtDur, fmtTok, type Derived, type Segment, type SegKind } from "@/lib/derive";
import { Led, Panel } from "@/components/ui-bits";

const AGENT: Record<string, string> = {
  ingest_claim: "loader · no LLM",
  intake: "Intake Analyst",
  detect_ring: "Cypher ring query",
  investigate: "Fraud Investigator",
  adjuster_gate: "human in the loop",
  settle: "payout · idempotent",
  notify: "Claims Communicator",
};

const BAR: Record<SegKind, string> = {
  done: "bg-ok/90 text-emerald-950",
  retry: "bg-ok/90 text-emerald-950",
  running: "bg-run text-amber-950 bar-live",
  waiting: "bg-run/15 text-run ring-1 ring-inset ring-run/70",
  failed: "bg-crash/85 text-white",
  interrupted: "hatch-crash text-red-200 ring-1 ring-inset ring-crash/80",
  reexec: "bg-ok text-emerald-950 ring-2 ring-inset ring-white/70",
  duplicate: "bg-dup text-indigo-950",
  ledger: "bg-ledger text-cyan-950",
  replayed: "ghost-bar text-neutral-200",
};

function label(s: Segment): string {
  const t = s.tokens > 0 ? `${fmtTok(s.tokens)} tok` : "";
  switch (s.kind) {
    case "done":
      return t || "done";
    case "retry":
      return `retry ok${t ? ` · ${t}` : ""}`;
    case "running":
      return "running…";
    case "waiting":
      return s.live ? "waiting for adjuster…" : "adjuster decided";
    case "failed":
      return /429/.test(s.note) ? "429 rate limited" : "failed";
    case "interrupted":
      return "killed mid-step";
    case "reexec":
      return s.live ? "re-executing…" : `re-executed · ${t || "0 tok"}`;
    case "duplicate":
      return s.live ? "running again…" : `ran again · ${t || "0 tok"} wasted`;
    case "ledger":
      return "ledger hit · reused · 0 tok";
    case "replayed":
      return "replayed · 0 tokens spent";
  }
}

// Fallback labels for bars squeezed between neighbours (narrow screens, short runs).
const SHORT: Partial<Record<SegKind, string>> = { ledger: "ledger hit", interrupted: "killed", replayed: "replayed", reexec: "re-exec", duplicate: "ran again" };

const LEGEND: [string, string][] = [
  ["bg-ok", "done"],
  ["bg-run bar-live", "running"],
  ["ghost-bar", "replayed · 0 tokens spent"],
  ["bg-ok ring-2 ring-inset ring-white/70", "re-executed"],
  ["bg-ledger", "ledger hit · work reused"],
  ["hatch-crash ring-1 ring-inset ring-crash", "killed"],
];

function ticks(t0: number, t1: number) {
  const span = (t1 - t0) / 1000;
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => span / s <= 9) ?? 1200;
  const out: number[] = [];
  for (let s = 0; s <= span; s += step) out.push(s);
  return out;
}

const ROW = "h-[3.9rem]";

export function Timeline({ d, now, live }: { d: Derived; now: number; live: boolean }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(900);
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const span = d.t1 - d.t0;
  const pct = (t: number) => ((t - d.t0) / span) * 100;
  // RESUMED chip: in the axis row next to the CRASH chip when they cannot touch (CRASH extends left of its line past
  // 22%, RESUMED right of its line below 80%), else at the bottom of the track, where it can cover a late bar's label.
  const resumedSpot = (crashAt: number, backAt: number) => {
    const gapPx = ((pct(backAt) - pct(crashAt)) / 100) * w;
    const crashRight = pct(crashAt) <= 22;
    const backLeft = pct(backAt) > 80;
    const clear = crashRight ? !backLeft && gapPx > 240 : !backLeft || gapPx > 170;
    return cn(clear ? "top-0" : "bottom-1", backLeft && "-translate-x-full");
  };

  return (
    <Panel
      title="Execution timeline"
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
      bodyClassName="px-4 pt-3 pb-4"
    >
      <div className="flex">
        {/* lane labels */}
        <div className="w-[13.5rem] shrink-0 pr-3">
          <div className="h-9" />
          <div className="flex h-10 items-center text-[0.8rem] font-medium uppercase tracking-wider text-muted-foreground">worker</div>
          {d.lanes.map((l) => {
            const active = d.currentStep === l.step && !d.finished;
            return (
              <div key={l.step} className={cn(ROW, "flex items-center justify-between gap-2 border-t border-white/[0.05]")}>
                <div className="min-w-0">
                  <div className={cn("truncate font-mono text-[0.95rem] font-medium", active ? "text-foreground" : "text-neutral-300")}>
                    {active && <Led className="mr-2 -translate-y-px text-run" />}
                    {l.step}
                  </div>
                  <div className="truncate text-[0.75rem] text-muted-foreground">{AGENT[l.step]}</div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-0.5">
                  {l.attempts > 1 && (
                    <span className="rounded bg-white/10 px-1.5 text-[0.72rem] font-semibold text-foreground" title={`${l.attempts} attempts recorded in Relate`}>
                      ×{l.attempts}
                    </span>
                  )}
                  {l.tokens > 0 && <span className="num text-[0.72rem] text-muted-foreground">{fmtTok(l.tokens)}</span>}
                </div>
              </div>
            );
          })}
        </div>

        {/* track */}
        <div ref={trackRef} className="relative min-w-0 flex-1">
          {/* axis */}
          <div className="relative h-9 border-b border-white/[0.08]">
            {ticks(d.t0, d.t1)
              // a tick label under a CRASH / RESUMED chip is unreadable: drop ticks within ~110 px of a marker
              .filter((s) => !d.crashes.some((c) => [c.at, c.restartAt].some((m) => m != null && Math.abs(((pct(d.t0 + s * 1000) - pct(m)) / 100) * w) < 110)))
              .map((s) => (
              <div key={s} className="absolute bottom-0 flex -translate-x-1/2 flex-col items-center" style={{ left: `${pct(d.t0 + s * 1000)}%` }}>
                <span className="num font-mono text-[0.72rem] text-muted-foreground">{fmtDur(s * 1000)}</span>
                <span className="mt-1 h-1.5 w-px bg-white/20" />
              </div>
            ))}
          </div>

          {/* worker lane */}
          <div className="relative h-10">
            {d.worker.map((s, i) => {
              const left = pct(s.start);
              const width = Math.max(pct(s.end) - left, 0.3);
              const px = (width / 100) * w;
              return (
                <div
                  key={i}
                  className={cn(
                    "absolute top-1/2 flex h-6 -translate-y-1/2 items-center overflow-hidden rounded-md px-2 text-[0.75rem] font-semibold whitespace-nowrap",
                    s.alive ? "bg-ok/15 text-ok ring-1 ring-inset ring-ok/30" : "hatch-crash text-red-200 ring-1 ring-inset ring-crash/70",
                  )}
                  style={{ left: `${left}%`, width: `${width}%` }}
                >
                  {px > 70 && (s.alive ? `pid ${s.pid ?? "?"} · alive` : `DOWN ${fmtDur(s.end - s.start)}`)}
                </div>
              );
            })}
          </div>

          {/* step lanes */}
          {d.lanes.map((l) => (
            <div key={l.step} className={cn(ROW, "relative border-t border-white/[0.05]")}>
              {l.segments.map((s) => {
                const left = pct(s.start);
                const width = Math.max(pct(s.end) - left, 0.45);
                const px = (width / 100) * w;
                // Outside labels go right of the bar (left of it near the track's right edge), switch sides when the
                // neighbouring bar leaves no room, fall back to a short label, and yield when neither side has room
                // (e.g. the instant adjuster_gate activity right before its wait).
                const room = (fromPct: number, toPct: number) => ((toPct - fromPct) / 100) * w;
                const fits = (t: string) => {
                  const labelPx = t.length * 7.6 + (s.attempt > 1 ? 36 : 20);
                  // The gap to the left may already hold the previous bar's outside label (a narrow bar puts its label right).
                  const outsideLabelPx = (o: Segment) => {
                    const lp = label(o).length * 7.6 + 20;
                    return ((pct(o.end) - pct(o.start)) / 100) * w > lp ? 0 : lp;
                  };
                  const blockedLeft =
                    left < (labelPx / w) * 100 ||
                    l.segments.some((o) => o !== s && o.end <= s.start + 1 && room(pct(o.end), left) < labelPx + outsideLabelPx(o));
                  const blockedRight =
                    left + width + (labelPx / w) * 100 > 100 ||
                    l.segments.some((o) => o !== s && o.start >= s.end - 1 && room(left + width, pct(o.start)) < labelPx);
                  const inside = px > labelPx;
                  return { text: t, inside, blockedLeft, blockedRight, crowded: !inside && blockedLeft && blockedRight };
                };
                const full = fits(label(s));
                const { text, inside, blockedLeft, blockedRight, crowded } = full.crowded && SHORT[s.kind] ? fits(SHORT[s.kind]!) : full;
                const placeLeft = left + width > 72 ? !blockedLeft || blockedRight : blockedRight && !blockedLeft;
                return (
                  <motion.div
                    key={s.key}
                    initial={{ opacity: 0, scaleY: 0.4 }}
                    animate={{ opacity: 1, scaleY: 1 }}
                    transition={{ duration: 0.25 }}
                    className={cn(
                      "group absolute top-1/2 flex h-8 -translate-y-1/2 items-center rounded-md text-[0.8rem] font-semibold whitespace-nowrap",
                      BAR[s.kind],
                      s.live && "bar-live",
                    )}
                    style={{ left: `${left}%`, width: `max(${width}%, ${s.kind === "replayed" ? 18 : 8}px)`, transition: "width 200ms linear" }}
                    title={`${s.step} · attempt ${s.attempt}${s.pid ? ` · pid ${s.pid}` : ""} · ${fmtDur(s.start - d.t0)} → ${fmtDur(s.end - d.t0)}${s.note ? ` · ${s.note}` : ""}`}
                  >
                    <span
                      className={cn(
                        "flex items-center gap-1.5 px-2",
                        // outside labels go right of the bar, or left of it near the right edge of the track
                        !inside && (placeLeft ? "absolute right-full mr-1 text-foreground" : "absolute left-full ml-1 text-foreground"),
                      )}
                    >
                      {s.attempt > 1 && (
                        <span className={cn("rounded px-1 text-[0.7rem] font-bold", inside ? "bg-black/20" : "bg-white/15")}>#{s.attempt}</span>
                      )}
                      {!crowded && (
                        <span className={cn(!inside && s.kind === "replayed" && "text-neutral-300 italic", !inside && s.kind === "ledger" && "text-ledger")}>{text}</span>
                      )}
                    </span>
                  </motion.div>
                );
              })}
            </div>
          ))}

          {/* overlay: downtime bands, crash + restart markers, now cursor */}
          <div className="pointer-events-none absolute inset-x-0 top-0 bottom-0">
            {d.crashes.map((c, i) => {
              const back = c.restartAt ?? (d.finished ? c.at : now);
              return (
                <div key={i}>
                  <div className="hatch-down absolute top-9 bottom-0" style={{ left: `${pct(c.at)}%`, width: `${Math.max(pct(back) - pct(c.at), 0)}%` }} />
                  <motion.div
                    initial={{ scaleY: 0 }}
                    animate={{ scaleY: 1 }}
                    transition={{ duration: 0.45, ease: "easeOut" }}
                    style={{ left: `${pct(c.at)}%`, transformOrigin: "top" }}
                    className="absolute top-0 bottom-0 w-[3px] -translate-x-1/2 bg-crash shadow-[0_0_18px_4px_rgb(239_68_68/0.55)]"
                  />
                  <div
                    className={cn(
                      "absolute top-0 z-10 flex items-center gap-1.5 rounded-md whitespace-nowrap bg-crash px-2 py-1 text-[0.75rem] font-bold tracking-wide text-white shadow-lg",
                      pct(c.at) > 22 && "-translate-x-full",
                    )}
                    style={{ left: `calc(${pct(c.at)}% ${pct(c.at) > 22 ? "-" : "+"} 4px)` }}
                  >
                    <Skull className="size-3.5" aria-hidden />
                    CRASH · {c.inferred ? c.detail : `pid ${c.pid ?? "?"} killed`}
                  </div>
                  {c.restartAt != null && (
                    <>
                      <div className="absolute top-0 bottom-0 w-0 -translate-x-1/2 border-l-2 border-dashed border-ok/80" style={{ left: `${pct(c.restartAt)}%` }} />
                      <div
                        className={cn(
                          "absolute z-10 flex items-center gap-1.5 rounded-md whitespace-nowrap bg-ok px-2 py-1 text-[0.75rem] font-bold tracking-wide text-emerald-950 shadow-lg",
                          resumedSpot(c.at, c.restartAt),
                        )}
                        style={{ left: `calc(${pct(c.restartAt)}% ${pct(c.restartAt) > 80 ? "-" : "+"} 4px)` }}
                      >
                        <RotateCcw className="size-3.5" aria-hidden />
                        RESUMED · pid {c.newPid ?? "?"}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
            {live && <div className="absolute top-9 bottom-0 w-px bg-white/35" style={{ left: `${pct(now)}%` }} />}
          </div>
        </div>
      </div>
    </Panel>
  );
}
