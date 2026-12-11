"use client";
// The Relate case graph (claim, parties, shared phones/shops/accounts, evidence, decision, payout).
// The fraud ring lights up as detect_ring runs; identity resolution (SAME_AS) then grows it, and the
// before/after strip says by how much. The counter proves the graph survived the crash.
import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Database, Fingerprint } from "lucide-react";
import type { CaseGraph as G, Ring } from "@/lib/types";
import { Panel } from "@/components/ui-bits";

const GraphCanvas = dynamic(() => import("./graph-canvas"), { ssr: false });

export const COLOR: Record<string, string> = {
  Claim: "#60a5fa",
  Person: "#a78bfa",
  Phone: "#94a3b8",
  Address: "#94a3b8",
  Shop: "#94a3b8",
  BankAccount: "#94a3b8",
  Evidence: "#22d3ee",
  Decision: "#34d399",
  Payout: "#34d399",
  Precedent: "#f9a8d4",
};
export const RADIUS: Record<string, number> = { Claim: 7, Person: 5.5, Evidence: 4, Decision: 6.5, Payout: 7.5 };
export const RING = "#e879f9";

// litAt: when the node joined the ring after the first render (drives the "ring grows" pulse).
export type N = { id: string; label: string; caption: string; ring: boolean; main: boolean; litAt: number | null; x?: number; y?: number };
export type L = { source: string | N; target: string | N; type: string; ring: boolean; same: boolean };

function ringNodeIds(g: G, ring: Ring | null): Set<string> {
  const out = new Set<string>();
  if (!ring || ring.members.length < 2) return out;
  const members = new Set(ring.members);
  const vias = new Set([...ring.variants, ...ring.links.flatMap((l) => [l.via, l.resolvedVia ?? ""])].filter(Boolean));
  const val = (n: G["nodes"][number]) =>
    [n.id, n.caption, ...["id", "number", "line", "iban", "name"].map((k) => n.props?.[k])].filter((v) => v != null).map(String);
  const label = new Map(g.nodes.map((n) => [n.id, n.label]));
  for (const n of g.nodes) {
    const vs = val(n);
    if ((n.label === "Claim" && vs.some((v) => members.has(v))) || (n.label !== "Claim" && vs.some((v) => vias.has(v)))) out.add(n.id);
  }
  // People who connect a ring claim to a shared identifier are part of the ring too.
  for (const n of g.nodes.filter((x) => x.label === "Person")) {
    const nb = g.edges.filter((e) => e.from === n.id || e.to === n.id).map((e) => (e.from === n.id ? e.to : e.from));
    if (nb.some((id) => out.has(id) && label.get(id) === "Claim") && nb.some((id) => out.has(id) && label.get(id) !== "Claim")) out.add(n.id);
  }
  return out;
}

export function CaseGraph({
  graph,
  ring,
  claimId,
  survived,
  crashed,
}: {
  graph: G | null;
  ring: Ring | null;
  claimId: string | null;
  survived: { nodes: number; edges: number } | null;
  crashed: boolean;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 600, h: 400 });
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reuse node objects across polls so the force layout keeps positions as the graph grows.
  const [cache] = useState(() => new Map<string, N>());
  const ringIds = useMemo(() => (graph ? ringNodeIds(graph, ring) : new Set<string>()), [graph, ring]);
  const key = graph ? `${graph.nodes.map((n) => n.id).join("|")}#${graph.edges.length}#${[...ringIds].join("|")}` : "";
  const data = useMemo(() => {
    if (!graph) return { nodes: [] as N[], links: [] as L[] };
    const firstPaint = cache.size === 0;
    const nodes = graph.nodes.map((n) => {
      const o = cache.get(n.id) ?? ({ id: n.id, ring: false, litAt: null } as N);
      const inRing = ringIds.has(n.id);
      if (inRing && !o.ring && !firstPaint) o.litAt = -1; // stamped with the real time on its first paint
      Object.assign(o, {
        label: n.label,
        caption: n.caption,
        ring: inRing,
        main: n.label === "Claim" && (n.caption === claimId || n.props?.id === claimId || n.id.endsWith(`${claimId}`)),
      });
      cache.set(n.id, o);
      return o;
    });
    const links: L[] = graph.edges.map((e) => ({
      source: e.from,
      target: e.to,
      type: e.type,
      ring: ringIds.has(e.from) && ringIds.has(e.to),
      same: e.type === "SAME_AS",
    }));
    return { nodes, links };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const [font] = useState(() => (typeof document === "undefined" ? "system-ui, sans-serif" : getComputedStyle(document.body).fontFamily));

  const nodes = graph?.nodes.length ?? 0;
  const edges = graph?.edges.length ?? 0;
  const sameAs = graph?.edges.filter((e) => e.type === "SAME_AS").length ?? 0;
  const exactN = ring?.unresolvedMembers?.length ?? null;
  const grew = ring && exactN != null && (ring.members.length > exactN || (ring.unresolvedScore ?? ring.score) < ring.score);

  return (
    <Panel
      title="Case graph · Relate"
      className="flex flex-col"
      bodyClassName="relative flex-1 p-0"
      meta={<span className="text-[0.75rem] text-muted-foreground">{sameAs ? `${sameAs} SAME_AS edges` : "no SAME_AS edges yet"}</span>}
    >
      {/* identity resolution: before -> after */}
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-white/[0.06] bg-fraud/[0.06] px-4 py-3"
        aria-live="polite"
        title={ring?.explanation}
      >
        <Fingerprint className="size-6 shrink-0 text-fraud" aria-hidden />
        {!ring ? (
          <span className="text-[0.95rem] text-muted-foreground">Fraud ring: evaluated during detect_ring</span>
        ) : (
          <>
            <Stage
              label="exact match"
              claims={exactN ?? ring.members.length}
              score={ring.unresolvedScore ?? ring.score}
              dim={!!grew}
            />
            <ArrowRight className={grew ? "size-6 text-fraud" : "size-6 text-muted-foreground"} aria-hidden />
            {grew ? (
              <Stage label="after identity resolution" claims={ring.members.length} score={ring.score} hot />
            ) : (
              <span className="text-[0.95rem] text-muted-foreground">identity resolution: no new links yet</span>
            )}
          </>
        )}
      </div>

      <div ref={boxRef} className="dot-grid relative h-[26rem] w-full overflow-hidden rounded-b-xl" aria-label="Case graph visualization">
        {graph && <GraphCanvas data={data} w={size.w} h={size.h} font={font} />}
        {!graph && <div className="grid h-full place-items-center text-muted-foreground">Waiting for the graph service…</div>}

        <ul className="pointer-events-none absolute bottom-3 left-3 flex max-w-[60%] flex-wrap gap-x-3 gap-y-1 rounded-lg bg-black/50 px-2.5 py-1.5 text-[0.72rem] text-neutral-300 backdrop-blur">
          {[
            ["Claim", COLOR.Claim],
            ["Person", COLOR.Person],
            ["Phone / address / shop / account", COLOR.Phone],
            ["Evidence", COLOR.Evidence],
            ["Decision / payout", COLOR.Decision],
            ["Fraud ring", RING],
          ].map(([name, c]) => (
            <li key={name} className="flex items-center gap-2">
              <span className="size-2.5 rounded-full" style={{ background: c, boxShadow: name === "Fraud ring" ? `0 0 8px ${c}` : undefined }} />
              {name}
            </li>
          ))}
          <li className="flex items-center gap-2">
            <span className="w-2.5 border-t-2 border-dashed border-white/80" />
            same as (identity resolution)
          </li>
        </ul>

        <div className="absolute right-3 bottom-3 rounded-xl border border-white/10 bg-black/60 px-4 py-3 text-right backdrop-blur">
          <div className="flex items-center justify-end gap-1.5 text-[0.72rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            <Database className="size-3.5" aria-hidden />
            {crashed ? "Survived the crash" : "Persisted in Relate"}
          </div>
          <div className="num mt-0.5 text-2xl font-semibold tracking-tight">
            {(crashed && survived ? survived.nodes : nodes).toLocaleString()} <span className="text-base font-normal text-muted-foreground">nodes</span>{" "}
            {(crashed && survived ? survived.edges : edges).toLocaleString()} <span className="text-base font-normal text-muted-foreground">edges</span>
          </div>
          {crashed && survived && (
            <div className="num text-[0.75rem] text-muted-foreground">
              all still there · now {nodes} / {edges}
            </div>
          )}
        </div>

      </div>
    </Panel>
  );
}

function Stage({ label, claims, score, dim, hot }: { label: string; claims: number; score: number; dim?: boolean; hot?: boolean }) {
  return (
    <div className={dim ? "opacity-60" : undefined}>
      <div className="text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</div>
      <div className={`num text-[1.35rem] leading-tight font-bold ${hot ? "text-fraud" : "text-neutral-200"}`}>
        {claims} claim{claims === 1 ? "" : "s"} <span className="font-medium text-muted-foreground">·</span> score {score.toFixed(2)}
      </div>
    </div>
  );
}
