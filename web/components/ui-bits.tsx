// Small shared pieces of the console look: panels, pills, brand.
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

export function Panel({
  title,
  meta,
  className,
  children,
  bodyClassName,
}: {
  title: React.ReactNode;
  meta?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("rounded-xl border border-white/[0.08] bg-panel/90 shadow-[0_1px_0_0_rgb(255_255_255/0.04)_inset]", className)}>
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-white/[0.06] px-4 py-2.5">
        <h2 className="text-[0.8rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{title}</h2>
        {meta}
      </header>
      <div className={cn("p-4", bodyClassName)}>{children}</div>
    </section>
  );
}

const TONES = {
  ok: "border-ok/30 bg-ok/10 text-ok",
  run: "border-run/30 bg-run/10 text-run",
  crash: "border-crash/40 bg-crash/15 text-red-300",
  ledger: "border-ledger/30 bg-ledger/10 text-ledger",
  dup: "border-dup/30 bg-dup/10 text-dup",
  ring: "border-fraud/40 bg-fraud/10 text-fraud",
  muted: "border-white/10 bg-white/[0.04] text-muted-foreground",
  bright: "border-white/15 bg-white/[0.07] text-foreground",
} as const;
export type Tone = keyof typeof TONES;

export function Pill({ tone = "muted", className, children, ...rest }: { tone?: Tone } & React.ComponentProps<"span">) {
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[0.78rem] font-medium whitespace-nowrap", TONES[tone], className)}
      {...rest}
    >
      {children}
    </span>
  );
}

export function Dot({ tone, pulse }: { tone: "ok" | "crash" | "run" | "muted"; pulse?: boolean }) {
  const c = { ok: "bg-ok", crash: "bg-crash", run: "bg-run", muted: "bg-slate-500" }[tone];
  return (
    <span className="relative inline-flex size-2.5">
      {pulse && <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-60", c)} />}
      <span className={cn("relative inline-flex size-2.5 rounded-full", c)} />
    </span>
  );
}

export function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="Ironclad Claims home">
      <span className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-brand/25 to-emerald-400/20 ring-1 ring-white/15">
        <ShieldCheck className="size-[18px] text-brand-soft" aria-hidden />
      </span>
      <span className="text-[1.05rem] font-semibold tracking-tight">
        Ironclad <span className="text-muted-foreground font-normal">Claims</span>
      </span>
    </Link>
  );
}

export const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Impossible-to-miss strip for simulated data: nothing on screen may pass for a real run on stage. */
export function MockBanner({ reason, liveHref }: { reason: string; liveHref?: string }) {
  return (
    // Render it inside the page's sticky header so it never scrolls away.
    <div className="mock-stripes border-b-2 border-amber-300 text-amber-950" role="alert" data-testid="mock-banner">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2">
        <span className="rounded bg-amber-950 px-2 py-0.5 text-[0.85rem] font-black tracking-[0.18em] text-amber-200">SIMULATED</span>
        <span className="text-[1rem] font-bold">Mock data in the browser — not a real run.</span>
        <span className="text-[0.9rem] font-medium">{reason}</span>
        {liveHref && (
          <Link href={liveHref} className="ml-auto rounded-md bg-amber-950 px-3 py-1 text-[0.85rem] font-semibold text-amber-100 outline-none hover:bg-amber-900 focus-visible:ring-2 focus-visible:ring-ring">
            Switch to live
          </Link>
        )}
      </div>
    </div>
  );
}
