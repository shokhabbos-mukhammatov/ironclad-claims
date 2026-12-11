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
// Never smaller than ~7px on screen, however far the fit zooms out.
const radius = (n: N, scale: number) => Math.max((RADIUS[n.label] ?? 4.5) * (n.main ? 1.45 : 1), (n.main ? 11 : 7) / scale);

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
// Evidence sits in a tight halo around its claim so the ring keeps the room; SAME_AS variants sit together.
const linkDistance = (l: L) => (l.same ? 26 : l.type === "ABOUT" || l.type === "BASED_ON" ? 24 : 58);
const charge = (n: N) => (n.label === "Evidence" ? -40 : -320);
const particleColor = () => RING;
const nodeLabel = (n: NodeObject<N>) => `${n.label}: ${n.caption}`;
const pointerArea = (n: NodeObject<N>, color: string, ctx: CanvasRenderingContext2D) => {
  ctx.fillStyle = color;
  ctx.beginPath();
  // claim pins: the hit circle also covers the tail
  if (n.label === "Claim") ctx.arc(n.x ?? 0, (n.y ?? 0) + 5, 14, 0, 2 * Math.PI);
  else ctx.arc(n.x ?? 0, n.y ?? 0, 9, 0, 2 * Math.PI);
  ctx.fill();
};
function pin(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string, stroke: string, halo?: string) {
  if (halo) {
    ctx.beginPath();
    ctx.arc(x, y, r * 2.2, 0, 2 * Math.PI);
    ctx.fillStyle = halo;
    ctx.fill();
  }
  ctx.shadowBlur = 0;
  ctx.beginPath();
  ctx.moveTo(x, y + r * 2.1); // tail tip, then the head
  ctx.arc(x, y, r, Math.PI * 0.75, Math.PI * 0.25);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = Math.max(1.2, r * 0.22);
  ctx.strokeStyle = stroke;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, r * 0.42, 0, 2 * Math.PI);
  ctx.fillStyle = "#0a0a0a";
  ctx.fill();
}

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
  }, [data, ready, w, h]);

  const onEngineStop = useCallback(() => fgRef.current && fit(fgRef.current), []);
  const paint = useCallback(
    (n: NodeObject<N>, ctx: CanvasRenderingContext2D, scale: number) => {
      const r = radius(n, scale);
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
      if (n.label === "Claim") {
        // Claims are map pins (the case graph reads as a map of the ring); ember outline = "you are here".
        pin(ctx, x, y, r, n.ring ? RING : COLOR.Claim, n.main ? "#e78728" : n.ring ? "#fdf4ff" : "#f8fafc", n.ring ? "rgba(232,121,249,.18)" : undefined);
        ctx.restore();
        return;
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
      ctx.restore();
    },
    [],
  );

  // Labels: drawn after all nodes, most important first, each only where it overlaps no other label or node
  // (the dense 40+ node ring was unreadable). Hovering a node always labels it and its neighbours.
  const hover = useRef<{ id: string | null; near: Set<string> }>({ id: null, near: new Set() });
  const onHover = useCallback(
    (n: NodeObject<N> | null) => {
      const near = new Set<string>();
      if (n)
        for (const l of data.links) {
          const a = typeof l.source === "object" ? l.source.id : l.source;
          const b = typeof l.target === "object" ? l.target.id : l.target;
          if (a === n.id) near.add(b);
          if (b === n.id) near.add(a);
        }
      hover.current = { id: n?.id ?? null, near };
    },
    [data],
  );
  const labels = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number) => {
      const { id: hid, near } = hover.current;
      const rank = (n: N) =>
        n.id === hid ? 0 : n.main ? 1 : near.has(n.id) ? 2 : n.label === "Claim" ? (n.ring ? 3 : 4) : n.ring ? 5 : n.label === "Evidence" ? 9 : 6;
      const nodes = data.nodes.filter((n) => n.x != null && (n.label !== "Evidence" || scale > 2.2 || near.has(n.id) || n.id === hid));
      const discs = nodes.map((n) => ({ x: n.x!, y: n.y!, r: radius(n, scale) }));
      const placed: { x0: number; y0: number; x1: number; y1: number }[] = [];
      const pad = 2 / scale;
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const n of [...nodes].sort((a, b) => rank(a) - rank(b))) {
        const focus = n.id === hid || near.has(n.id);
        const px = (n.main || n.id === hid ? 12.5 : 11) / scale;
        ctx.font = `${n.main || n.id === hid ? 650 : 500} ${px}px ${font}`;
        const text = n.caption.length > 24 && n.id !== hid ? `${n.caption.slice(0, 23)}…` : n.caption;
        const w = ctx.measureText(text).width;
        const r = radius(n, scale);
        // below, above, right, left of the node
        const spots = [
          [n.x!, n.y! + (n.label === "Claim" ? r * 2.1 : r) + pad + px / 2],
          [n.x!, n.y! - r - pad - px / 2],
          [n.x! + r + pad + w / 2, n.y!],
          [n.x! - r - pad - w / 2, n.y!],
        ];
        const fit = spots
          .map(([x, y]) => ({ x, y, x0: x - w / 2 - pad, y0: y - px / 2 - pad, x1: x + w / 2 + pad, y1: y + px / 2 + pad }))
          .find(
            (b) =>
              (focus && n.id === hid) ||
              (!placed.some((o) => b.x0 < o.x1 && b.x1 > o.x0 && b.y0 < o.y1 && b.y1 > o.y0) &&
                !discs.some((d) => d.x !== n.x && d.x + d.r > b.x0 && d.x - d.r < b.x1 && d.y + d.r > b.y0 && d.y - d.r < b.y1)),
          );
        if (!fit) continue; // no free spot: hover the node to read it
        placed.push(fit);
        if (focus) {
          ctx.fillStyle = "rgba(7,9,12,0.88)";
          ctx.fillRect(fit.x0, fit.y0, fit.x1 - fit.x0, fit.y1 - fit.y0);
        } else {
          ctx.lineWidth = 3 / scale;
          ctx.strokeStyle = "rgba(7,9,12,0.85)";
          ctx.strokeText(text, fit.x, fit.y);
        }
        ctx.fillStyle = n.ring ? "#f5d0fe" : n.main || focus ? "#f8fafc" : "rgba(203,213,225,0.9)";
        ctx.fillText(text, fit.x, fit.y);
      }
      // "same as" captions on identity-resolution edges, last, only where they collide with nothing.
      ctx.font = `600 ${10 / scale}px ${font}`;
      for (const l of data.links) {
        const a = l.source as N;
        const b = l.target as N;
        if (!l.same || a.x == null || b.x == null) continue;
        const x = (a.x + b.x) / 2;
        const y = ((a.y ?? 0) + (b.y ?? 0)) / 2;
        const w = ctx.measureText("same as").width / 2 + pad;
        const box = { x0: x - w, y0: y - 6 / scale, x1: x + w, y1: y + 6 / scale };
        if (placed.some((o) => box.x0 < o.x1 && box.x1 > o.x0 && box.y0 < o.y1 && box.y1 > o.y0)) continue;
        if (discs.some((d) => d.x + d.r > box.x0 && d.x - d.r < box.x1 && d.y + d.r > box.y0 && d.y - d.r < box.y1)) continue;
        placed.push(box);
        ctx.fillStyle = "rgba(7,9,12,0.85)";
        ctx.fillRect(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
        ctx.fillStyle = "#f8fafc";
        ctx.fillText("same as", x, y);
      }
      ctx.restore();
    },
    [data, font],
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
      linkDirectionalParticles={particles}
      linkDirectionalParticleWidth={2.5}
      linkDirectionalParticleColor={particleColor}
      nodeLabel={nodeLabel}
      nodeCanvasObject={paint}
      onNodeHover={onHover}
      onRenderFramePost={labels}
      nodePointerAreaPaint={pointerArea}
    />
  );
}

export default memo(GraphCanvas);
