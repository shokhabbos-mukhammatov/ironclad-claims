"use client";
// Canvas half of the case graph, loaded client-only (react-force-graph touches window at import time).
import { useEffect, useRef } from "react";
import ForceGraph2D, { type ForceGraphMethods } from "react-force-graph-2d";
import { COLOR, RADIUS, RING, type L, type N } from "./case-graph";

export default function GraphCanvas({ data, w, h, font }: { data: { nodes: N[]; links: L[] }; w: number; h: number; font: string }) {
  const fgRef = useRef<ForceGraphMethods<N, L> | undefined>(undefined);
  // Spread the layout out a bit more than the defaults so captions stay readable.
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    (fg.d3Force("charge") as unknown as { strength: (n: number) => void } | undefined)?.strength(-320);
    (fg.d3Force("link") as unknown as { distance: (n: number) => void } | undefined)?.distance(58);
    fg.d3ReheatSimulation();
    const t = setTimeout(() => fg.zoomToFit(500, 40), 1800);
    return () => clearTimeout(t);
  }, [data]);
  return (
    <ForceGraph2D
      ref={fgRef}
      width={w}
      height={h}
      graphData={data}
      backgroundColor="rgba(0,0,0,0)"
      cooldownTicks={160}
      d3VelocityDecay={0.32}
      onEngineStop={() => fgRef.current?.zoomToFit(500, 40)}
      nodeRelSize={5}
      linkColor={(l) => ((l as L).ring ? "rgba(232,121,249,0.85)" : "rgba(148,163,184,0.28)")}
      linkWidth={(l) => ((l as L).ring ? 2 : 1)}
      linkDirectionalParticles={(l) => ((l as L).ring ? 2 : 0)}
      linkDirectionalParticleWidth={2.5}
      linkDirectionalParticleColor={() => RING}
      nodeLabel={(n) => `${(n as N).label}: ${(n as N).caption}`}
      nodeCanvasObject={(node, ctx, scale) => {
        const n = node as N;
        const r = (RADIUS[n.label] ?? 4.5) * (n.main ? 1.45 : 1);
        const x = n.x ?? 0;
        const y = n.y ?? 0;
        ctx.save();
        if (n.ring) {
          ctx.shadowColor = RING;
          ctx.shadowBlur = 18;
        }
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 2 * Math.PI);
        ctx.fillStyle = COLOR[n.label] ?? "#cbd5e1";
        ctx.fill();
        ctx.shadowBlur = 0;
        if (n.ring || n.main) {
          ctx.lineWidth = n.main ? 2.2 : 1.6;
          ctx.strokeStyle = n.ring ? RING : "#f8fafc";
          ctx.stroke();
        }
        if (n.main) {
          ctx.beginPath();
          ctx.arc(x, y, r + 4, 0, 2 * Math.PI);
          ctx.strokeStyle = "rgba(248,250,252,0.35)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        const fs = Math.max(11 / scale, 2.2);
        ctx.font = `${n.main ? 600 : 500} ${fs}px ${font}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillStyle = n.ring ? "#f5d0fe" : n.main ? "#f8fafc" : "rgba(203,213,225,0.85)";
        // Evidence captions only when zoomed in: they cluster around the claim and bury the ring labels.
        if (n.label !== "Evidence" || scale > 2.2) ctx.fillText(n.caption.length > 22 ? `${n.caption.slice(0, 21)}…` : n.caption, x, y + r + 2.5);
        ctx.restore();
      }}
      nodePointerAreaPaint={(node, color, ctx) => {
        const n = node as N;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(n.x ?? 0, n.y ?? 0, 9, 0, 2 * Math.PI);
        ctx.fill();
      }}
    />
  );
}
