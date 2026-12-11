// Small shared pieces of the console look: panels, pills, brand.
import Link from "next/link";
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
  const c = { ok: "bg-ok", crash: "bg-crash", run: "bg-run", muted: "bg-neutral-500" }[tone];
  return (
    <span className="relative inline-flex size-2.5">
      {pulse && <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-60", c)} />}
      <span className={cn("relative inline-flex size-2.5 rounded-full", c)} />
    </span>
  );
}

export function Brand() {
  return (
    // The shield mark lives in the icon rail; the top bar carries the word mark.
    <Link href="/" className="flex items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="Ironclad Claims home">
      <span className="text-[1.05rem] font-semibold tracking-tight">
        Ironclad <span className="text-muted-foreground font-normal">Claims</span>
      </span>
    </Link>
  );
}

// Spiral order of the 3x3 LED grid (effects in globals.css: .led, .ekg).
const LED_ORDER = [0, 1, 2, 7, 8, 3, 6, 5, 4];
export function Led({ className, big }: { className?: string; big?: boolean }) {
  return (
    <span className={cn("led", big && "led-lg", className)} aria-hidden>
      {LED_ORDER.map((o, i) => (
        <i key={i} style={{ "--o": o } as React.CSSProperties} />
      ))}
    </span>
  );
}

/** Worker heartbeat: a moving EKG trace while alive, a flat line when down. */
export function Ekg({ down, className }: { down?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 64 16" className={cn("ekg", down && "ekg-flat", className)} aria-hidden>
      <path pathLength={100} d={down ? "M0 8h64" : "M0 8h22l3-6 4 12 3-6h32"} />
    </svg>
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

/** Minimal accessible tabs (WAI-ARIA tablist): arrow keys move between tabs, only the active panel renders. */
export function Tabs<K extends string>({
  tabs,
  value,
  onChange,
  label,
  children,
}: {
  tabs: { key: K; label: React.ReactNode; hint?: React.ReactNode }[];
  value: K;
  onChange: (k: K) => void;
  label: string;
  children: React.ReactNode;
}) {
  const move = (dir: number) => {
    const i = tabs.findIndex((t) => t.key === value);
    const next = tabs[(i + dir + tabs.length) % tabs.length].key;
    onChange(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  return (
    <section>
      <div
        role="tablist"
        aria-label={label}
        className="flex flex-wrap items-end gap-1 border-b border-white/[0.08]"
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") move(1);
          if (e.key === "ArrowLeft") move(-1);
        }}
      >
        {tabs.map((t) => {
          const on = t.key === value;
          return (
            <button
              key={t.key}
              id={`tab-${t.key}`}
              type="button"
              role="tab"
              aria-selected={on}
              aria-controls={`panel-${t.key}`}
              tabIndex={on ? 0 : -1}
              onClick={() => onChange(t.key)}
              className={cn(
                "-mb-px flex items-baseline gap-2 border-b-2 px-3.5 py-2.5 text-[0.92rem] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                on ? "border-ember text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.label}
              {t.hint != null && <span className="num text-[0.78rem] font-normal text-muted-foreground">{t.hint}</span>}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={`panel-${value}`} aria-labelledby={`tab-${value}`} className="pt-4">
        {children}
      </div>
    </section>
  );
}
