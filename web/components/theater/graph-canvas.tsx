"use client";
// Canvas half of the case graph, loaded client-only (react-force-graph touches window at import time).
// Props are kept referentially stable: the parent re-renders several times a second with live data.
import { memo, useCallback, useEffect, useRef, useState } from "react";
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-2d";
import { COLOR, RADIUS, RING, type L, type N } from "./case-graph";

// Fit everything, but never blow a 5-node graph up to one giant circle.
function fit(fg: ForceGraphMethods<N, L>) {
  fg.zoomToFit(400, 50);
  setTimeout(() => fg.zoom() > 2.6 && fg.zoom(2.6, 300), 450);
}

const EMPTY = { nodes: [] as N[], links: [] as L[] };

// Pull nodes toward the origin, harder vertically, so the layout fills a wide panel instead of a long chain.
function gravity(kx: number, ky: number) {
  let nodes: (N & { vx?: number; vy?: number })[] = [];
  const force = (alpha: number) => {
    for (const n of nodes) {
      n.vx = (n.vx ?? 0) - (n.x ?? 0) * kx * alpha;
      n.vy = (n.vy ?? 0) - (n.y ?? 0) * ky * alpha;
    }
  };
  force.initialize = (ns: N[]) => (nodes = ns);
  return force;
}
const linkColor = (l: LinkObject<N, L>) =>
  (l as L).same ? "rgba(248,250,252,0.85)" : (l as L).ring ? "rgba(232,121,249,0.85)" : "rgba(148,163,184,0.28)";
const linkWidth = (l: LinkObject<N, L>) => ((l as L).same ? 1.8 : (l as L).ring ? 2 : 1);
const linkDash = (l: LinkObject<N, L>) => ((l as L).same ? [4, 3] : null);
const particles = (l: LinkObject<N, L>) => ((l as L).ring && !(l as L).same ? 2 : 0);
const sameAsMode = (l: LinkObject<N, L>) => ((l as L).same ? "after" : undefined);
// Evidence sits in a tight halo around its claim so the ring keeps the room; SAME_AS variants sit together.
const linkDistance = (l: L) => (l.same ? 26 : l.type === "ABOUT" || l.type === "BASED_ON" ? 24 : 58);
const charge = (n: N) => (n.label === "Evidence" ? -40 : -320);
const particleColor = () => RING;
const nodeLabel = (n: NodeObject<N>) => `${n.label}: ${n.caption}`;
const pointerArea = (n: NodeObject<N>, color: string, ctx: CanvasRenderingContext2D) => {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(n.x ?? 0, n.y ?? 0, 9, 0, 2 * Math.PI);
  ctx.fill();
};

function GraphCanvas({ data, w, h, font }: { data: { nodes: N[]; links: L[] }; w: number; h: number; font: string }) {
  const fgRef = useRef<ForceGraphMethods<N, L> | undefined>(undefined);
  // Configure forces before handing over any data, so warmup ticks (run synchronously, no rAF needed) use them.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    (fg.d3Force("charge") as unknown as { strength: (f: (n: N) => number) => void } | undefined)?.strength(charge);
    (fg.d3Force("link") as unknown as { distance: (f: (l: L) => number) => void } | undefined)?.distance(linkDistance);
    fg.d3Force("gravity", gravity(0.06, 0.16) as never);
    setReady(true);
  }, []);
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || !ready) return;
    const t = setTimeout(() => fit(fg), 600);
    return () => clearTimeout(t);
  }, [data, ready]);

  const onEngineStop = useCallback(() => fgRef.current && fit(fgRef.current), []);
  const sameAsLabel = useCallback(
    (l: LinkObject<N, L>, ctx: CanvasRenderingContext2D, scale: number) => {
      const a = l.source as N;
      const b = l.target as N;
      if (a.x == null || b.x == null) return;
      ctx.save();
      ctx.font = `600 ${Math.max(11 / scale, 2)}px ${font}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "rgba(7,9,12,0.8)";
      const x = (a.x + b.x) / 2;
      const y = ((a.y ?? 0) + (b.y ?? 0)) / 2;
      const w = ctx.measureText("same as").width + 4 / scale;
      ctx.fillRect(x - w / 2, y - 6 / scale, w, 12 / scale);
      ctx.fillStyle = "#f8fafc";
      ctx.fillText("same as", x, y);
      ctx.restore();
    },
    [font],
  );
  const paint = useCallback(
    (n: NodeObject<N>, ctx: CanvasRenderingContext2D, scale: number) => {
      // Never smaller than ~7px on screen, however far the fit zooms out.
      const r = Math.max((RADIUS[n.label] ?? 4.5) * (n.main ? 1.45 : 1), (n.main ? 11 : 7) / scale);
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      ctx.save();
      // Ring growth: nodes that just joined the ring (identity resolution) pulse for a few seconds.
      if (n.litAt === -1) n.litAt = performance.now();
      const age = n.litAt == null ? Infinity : performance.now() - n.litAt;
      if (age < 3500) {
        for (const k of [0, 0.5]) {
          const p = ((age / 1400 + k) % 1 + 1) % 1;
          ctx.beginPath();
          ctx.arc(x, y, r + (6 + 26 * p) / scale, 0, 2 * Math.PI);
          ctx.strokeStyle = `rgba(232,121,249,${0.9 * (1 - p)})`;
          ctx.lineWidth = 2.5 / scale;
          ctx.stroke();
        }
      }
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
      ctx.font = `${n.main ? 600 : 500} ${Math.max(11 / scale, 2.2)}px ${font}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = n.ring ? "#f5d0fe" : n.main ? "#f8fafc" : "rgba(203,213,225,0.85)";
      // Evidence captions only when zoomed in: they cluster around the claim and bury the ring labels.
      if (n.label !== "Evidence" || scale > 2.2) ctx.fillText(n.caption.length > 22 ? `${n.caption.slice(0, 21)}…` : n.caption, x, y + r + 2.5);
      ctx.restore();
    },
    [font],
  );

  return (
    <ForceGraph2D
      ref={fgRef}
      width={w}
      height={h}
      graphData={ready ? data : EMPTY}
      backgroundColor="rgba(0,0,0,0)"
      warmupTicks={120}
      cooldownTicks={120}
      d3VelocityDecay={0.32}
      onEngineStop={onEngineStop}
      autoPauseRedraw={false}
      linkColor={linkColor}
      linkWidth={linkWidth}
      linkLineDash={linkDash}
      linkCanvasObjectMode={sameAsMode}
      linkCanvasObject={sameAsLabel}
      linkDirectionalParticles={particles}
      linkDirectionalParticleWidth={2.5}
      linkDirectionalParticleColor={particleColor}
      nodeLabel={nodeLabel}
      nodeCanvasObject={paint}
      nodePointerAreaPaint={pointerArea}
    />
  );
}

export default memo(GraphCanvas);
