"use client";
// The Relate case graph (claim, parties, shared phones/shops/accounts, evidence, decision, payout).
// The fraud ring lights up once detect_ring has run; the counter proves the graph survived the crash.
import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { Database } from "lucide-react";
import type { CaseGraph as G, Ring } from "@/lib/types";
import { Panel, Pill } from "@/components/ui-bits";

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

export type N = { id: string; label: string; caption: string; ring: boolean; main: boolean; x?: number; y?: number };
export type L = { source: string | N; target: string | N; type: string; ring: boolean };

function ringNodeIds(g: G, ring: Ring | null): Set<string> {
  const out = new Set<string>();
  if (!ring) return out;
  const members = new Set(ring.members);
  const vias = new Set(ring.links.map((l) => l.via));
  const val = (n: G["nodes"][number]) =>
    [n.id, n.caption, ...["id", "number", "line", "iban", "name"].map((k) => n.props?.[k])].filter((v) => v != null).map(String);
  for (const n of g.nodes) {
    const vs = val(n);
    if ((n.label === "Claim" && vs.some((v) => members.has(v))) || vs.some((v) => vias.has(v))) out.add(n.id);
  }
  // People who connect a ring claim to a shared entity are part of the ring too.
  for (const n of g.nodes.filter((x) => x.label === "Person")) {
    const nb = g.edges.filter((e) => e.from === n.id || e.to === n.id).map((e) => (e.from === n.id ? e.to : e.from));
    if (nb.some((id) => out.has(id) && g.nodes.find((x) => x.id === id)?.label === "Claim") && nb.some((id) => out.has(id) && g.nodes.find((x) => x.id === id)?.label !== "Claim"))
      out.add(n.id);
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
    const nodes = graph.nodes.map((n) => {
      const o = cache.get(n.id) ?? ({ id: n.id } as N);
      Object.assign(o, {
        label: n.label,
        caption: n.caption,
        ring: ringIds.has(n.id),
        main: n.label === "Claim" && (n.caption === claimId || n.props?.id === claimId || n.id.endsWith(`${claimId}`)),
      });
      cache.set(n.id, o);
      return o;
    });
    const links: L[] = graph.edges.map((e) => ({ source: e.from, target: e.to, type: e.type, ring: ringIds.has(e.from) && ringIds.has(e.to) }));
    return { nodes, links };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const [font] = useState(() => (typeof document === "undefined" ? "system-ui, sans-serif" : getComputedStyle(document.body).fontFamily));

  const nodes = graph?.nodes.length ?? 0;
  const edges = graph?.edges.length ?? 0;

  return (
    <Panel
      title="Case graph · Relate"
      className="flex flex-col"
      bodyClassName="relative flex-1 p-0"
      meta={
        <div className="flex items-center gap-2">
          {ring && ring.members.length > 1 ? (
            <Pill tone="ring">
              Fraud ring · {ring.members.length} claims · score {ring.score.toFixed(2)}
            </Pill>
          ) : (
            <Pill tone="muted">{ring ? "no fraud ring found" : "ring: not evaluated yet"}</Pill>
          )}
        </div>
      }
    >
      <div ref={boxRef} className="dot-grid relative h-[25rem] w-full overflow-hidden rounded-b-xl" aria-label="Case graph visualization">
        {graph && (
          <GraphCanvas data={data} w={size.w} h={size.h} font={font} />
        )}
        {!graph && <div className="grid h-full place-items-center text-muted-foreground">Waiting for the graph service…</div>}

        {/* legend */}
        <ul className="pointer-events-none absolute top-3 left-3 flex flex-col gap-1 rounded-lg bg-black/40 p-2 text-[0.72rem] text-slate-300 backdrop-blur">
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
        </ul>

        {/* survived counter */}
        <div className="absolute right-3 bottom-3 rounded-xl border border-white/10 bg-black/55 px-4 py-3 text-right backdrop-blur">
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

        {ring?.explanation && (
          <p className="absolute bottom-3 left-3 max-w-[55%] rounded-lg bg-black/45 px-3 py-2 text-[0.8rem] leading-snug text-fuchsia-100/90 backdrop-blur">
            {ring.explanation}
          </p>
        )}
      </div>
    </Panel>
  );
}
