"use client";
// Ctrl+K: jump to any claim, run or sweep. Navigation only, on purpose: starting a run changes live state, so it
// stays on the desk's buttons and a mistyped Enter on stage can never start one.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Activity, FileText, LayoutGrid, Network } from "lucide-react";
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { GRAPH, getJson, normClaim, normRun } from "@/lib/api";
import { money } from "@/components/ui-bits";

type Raw = Record<string, unknown>;
type Item = { group: Group; label: string; sub: string; href: string };
type Group = "Pages" | "Claims" | "Runs" | "Sweeps";
const GROUPS: Group[] = ["Pages", "Claims", "Runs", "Sweeps"];
const ICON = { Pages: LayoutGrid, Claims: FileText, Runs: Activity, Sweeps: Network };

/** Open the palette from anywhere (rail, top-bar search pill), optionally scoped to one group. */
export const openPalette = (group?: Group) => window.dispatchEvent(new CustomEvent("ironclad:palette", { detail: group ?? null }));

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<Group | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const router = useRouter();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setScope(null);
        setOpen((o) => !o);
      }
    };
    const onOpen = (e: Event) => {
      setScope((e as CustomEvent<Group | null>).detail);
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("ironclad:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("ironclad:palette", onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return; // fetched on open only: three read-only GETs
    const list = (u: string) => getJson<Raw[]>(u).then((x) => (Array.isArray(x) ? x : []), () => [] as Raw[]);
    Promise.all([list(`${GRAPH}/claims`), list(`${GRAPH}/runs`), list(`${GRAPH}/sweeps`)]).then(([cs, rs, ss]) => {
      const runs = rs
        .filter((r) => !r.kind && !r.sweep) // sweep parents and children are listed under Sweeps
        .map((r) => normRun(r))
        .filter((r) => !!r)
        .sort((a, b) => b!.startedAt - a!.startedAt)
        .slice(0, 20);
      setItems([
        { group: "Pages", label: "Claims desk", sub: "queue, preflight, headline numbers", href: "/" },
        ...(runs[0] ? [{ group: "Pages" as const, label: "Verify it yourself", sub: `latest run · ${runs[0].wf}`, href: `/runs/${encodeURIComponent(runs[0].wf)}?claim=${runs[0].claimId}#verify` }] : []),
        ...cs.map(normClaim).map((c) => ({ group: "Claims" as const, label: c.id, sub: `${money(c.amount)} · ${c.type}${c.flagged ? " · ring suspected" : ""}`, href: `/?focus=${c.id}` })),
        ...runs.map((r) => ({
          group: "Runs" as const,
          label: r!.wf,
          sub: `${r!.mode} · ${new Date(r!.startedAt).toLocaleTimeString()}`,
          href: `/runs/${encodeURIComponent(r!.wf)}?claim=${r!.claimId}&mode=${r!.mode}`,
        })),
        ...ss.map((s) => ({ group: "Sweeps" as const, label: String(s.wf), sub: `ring of ${String(s.claimId ?? "")}`, href: `/sweeps/${encodeURIComponent(String(s.wf))}?claim=${String(s.claimId ?? "")}` })),
      ]);
    });
  }, [open]);

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Jump to"
      description="Search claims, runs and sweeps"
      className="rounded-2xl! bg-popover shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08),0_24px_80px_-12px_rgb(0_0_0/0.8)] sm:max-w-xl"
    >
      <Command className="bg-transparent">
        <CommandInput autoFocus placeholder={scope ? `Jump to ${scope.toLowerCase()}…` : "Jump to a claim, run or sweep…"} className="text-[15px]" />
        <CommandList className="max-h-[26rem]">
          <CommandEmpty>No match.</CommandEmpty>
          {GROUPS.filter((g) => !scope || g === scope).map((g) => {
            const Icon = ICON[g];
            const rows = items.filter((i) => i.group === g);
            if (!rows.length) return null;
            return (
              <CommandGroup key={g} heading={g} className="**:[[cmdk-group-heading]]:text-[11px] **:[[cmdk-group-heading]]:font-semibold **:[[cmdk-group-heading]]:tracking-[0.12em] **:[[cmdk-group-heading]]:uppercase">
                {rows.map((i) => (
                  <CommandItem
                    key={i.href}
                    value={`${i.label} ${i.sub}`}
                    onSelect={() => {
                      setOpen(false);
                      router.push(i.href);
                    }}
                    className="relative h-10 gap-3 rounded-lg! data-selected:bg-white/[0.06] data-selected:before:absolute data-selected:before:inset-y-2 data-selected:before:left-0 data-selected:before:w-[2px] data-selected:before:rounded-full data-selected:before:bg-ember"
                  >
                    <Icon className="size-4 text-muted-foreground" aria-hidden />
                    <span className="font-mono text-[0.9rem]">{i.label}</span>
                    <span className="truncate text-[0.8rem] text-muted-foreground">{i.sub}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            );
          })}
        </CommandList>
        <div className="flex gap-3 border-t border-white/[0.06] px-3 py-2 font-mono text-[11px] text-muted-foreground">
          <span>↵ open</span>
          <span>↑↓ move</span>
          <span>esc close</span>
          <span className="ml-auto">navigation only · nothing here starts a run</span>
        </div>
      </Command>
    </CommandDialog>
  );
}
