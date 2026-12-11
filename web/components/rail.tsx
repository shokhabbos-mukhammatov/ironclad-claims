"use client";
// Slim icon rail (MetaForge/Linear pattern): Desk, Runs, Sweeps, Verify, and the Ctrl+K search at the bottom.
// There are no /runs or /sweeps index pages: those items open the palette scoped to that group.
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Activity, LayoutGrid, Network, Search, ShieldCheck, ScanSearch } from "lucide-react";
import { openPalette } from "@/components/command-palette";
import { GRAPH, getJson } from "@/lib/api";
import { cn } from "@/lib/utils";

const ITEM =
  "relative grid size-10 place-items-center rounded-[10px] text-[#8a8a8a] outline-none transition-colors hover:bg-white/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ember";
const ACTIVE =
  "bg-white/[0.06] text-foreground before:absolute before:top-2.5 before:bottom-2.5 before:-left-3 before:w-[3px] before:rounded-r before:bg-ember before:shadow-[0_0_10px_#e78728]";

function Tip({ label }: { label: string }) {
  return (
    <span className="pointer-events-none absolute left-full z-50 ml-3 rounded-md bg-popover px-2 py-1 text-[0.78rem] whitespace-nowrap text-foreground opacity-0 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
      {label}
    </span>
  );
}

export function Rail() {
  const path = usePathname();
  const router = useRouter();
  // Verify: this run's panel when on a run page, else the newest run's.
  const verify = async () => {
    if (path.startsWith("/runs/")) return document.getElementById("verify")?.scrollIntoView({ behavior: "smooth", block: "start" });
    const rs = await getJson<{ wf: string; claimId: string; startedAt: number; kind?: string; sweep?: string }[]>(`${GRAPH}/runs`).catch(() => []);
    const r = (Array.isArray(rs) ? rs : []).filter((x) => !x.kind && !x.sweep).sort((a, b) => b.startedAt - a.startedAt)[0];
    if (r) router.push(`/runs/${encodeURIComponent(r.wf)}?claim=${encodeURIComponent(r.claimId)}#verify`);
    else openPalette("Pages");
  };
  return (
    <nav aria-label="Primary" className="fixed inset-y-0 left-0 z-40 flex w-16 flex-col items-center gap-1.5 border-r border-white/[0.07] bg-[#0d0d0d] py-3">
      <Link href="/" aria-label="Ironclad Claims home" className="mb-3 grid size-10 place-items-center rounded-xl bg-ember/15 shadow-[inset_0_0_0_1px_rgb(231_135_40/0.4)] outline-none focus-visible:ring-2 focus-visible:ring-ember">
        <ShieldCheck className="size-5 text-ember" aria-hidden />
      </Link>
      <Link href="/" aria-label="Claims desk" aria-current={path === "/" ? "page" : undefined} className={cn("group", ITEM, path === "/" && ACTIVE)}>
        <LayoutGrid className="size-[18px]" aria-hidden />
        <Tip label="Claims desk" />
      </Link>
      <button type="button" aria-label="Runs" onClick={() => openPalette("Runs")} className={cn("group", ITEM, path.startsWith("/runs/") && ACTIVE)}>
        <Activity className="size-[18px]" aria-hidden />
        <Tip label="Runs" />
      </button>
      <button type="button" aria-label="Sweeps" onClick={() => openPalette("Sweeps")} className={cn("group", ITEM, path.startsWith("/sweeps/") && ACTIVE)}>
        <Network className="size-[18px]" aria-hidden />
        <Tip label="Ring sweeps" />
      </button>
      <button type="button" aria-label="Verify it yourself" onClick={verify} className={cn("group", ITEM)}>
        <ScanSearch className="size-[18px]" aria-hidden />
        <Tip label="Verify it yourself" />
      </button>
      <div className="flex-1" />
      <button type="button" aria-label="Search (Ctrl+K)" onClick={() => openPalette()} className={cn("group", ITEM)}>
        <Search className="size-[18px]" aria-hidden />
        <Tip label="Search · Ctrl K" />
      </button>
    </nav>
  );
}

/** Expanding search pill for a top bar: opens the Ctrl+K palette. */
export function SearchPill() {
  return (
    <button
      type="button"
      onClick={() => openPalette()}
      className="flex h-9 w-[13rem] items-center gap-2 rounded-full whitespace-nowrap bg-panel px-3.5 text-[0.85rem] text-[#8a8a8a] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08)] outline-none transition-[width,color] duration-200 hover:w-[16rem] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ember"
    >
      <Search className="size-4" aria-hidden />
      Jump to…
      <kbd className="ml-auto rounded-md px-1.5 font-mono text-[11px] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)]">Ctrl K</kbd>
    </button>
  );
}
