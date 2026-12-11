"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, Loader2, Network, PlayCircle, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GRAPH, ORCH, getJson, normClaim, normRun, post } from "@/lib/api";
import { MOCK_CLAIMS } from "@/lib/mock";
import type { ClaimSummary, Mode, Run } from "@/lib/types";
import { Brand, Dot, Panel, Pill, money } from "@/components/ui-bits";

type Health = "checking" | "up" | "down";

export function ClaimsDesk({ forceMock }: { forceMock: boolean }) {
  const router = useRouter();
  const [graph, setGraph] = useState<Health>(forceMock ? "down" : "checking");
  const [orch, setOrch] = useState<Health>(forceMock ? "down" : "checking");
  const [claims, setClaims] = useState<ClaimSummary[] | null>(forceMock ? MOCK_CLAIMS : null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mock = forceMock || graph === "down";

  useEffect(() => {
    if (forceMock) return;
    const load = async () => {
      try {
        const cs = await getJson<Record<string, unknown>[]>(`${GRAPH}/claims`);
        setClaims((Array.isArray(cs) ? cs : []).map(normClaim));
        setGraph("up");
        const rs = await getJson<Record<string, unknown>[]>(`${GRAPH}/runs`).catch(() => []);
        setRuns(
          (Array.isArray(rs) ? rs : [])
            .map((r) => normRun(r))
            .filter((r): r is Run => !!r)
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, 12),
        );
      } catch {
        setGraph("down");
        setClaims((c) => c ?? MOCK_CLAIMS);
      }
      // Any HTTP answer (even 404) means the orchestrator process is up.
      fetch(`${ORCH}/health`, { mode: "no-cors", signal: AbortSignal.timeout(1500) })
        .then(() => setOrch("up"))
        .catch(() => setOrch("down"));
    };
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [forceMock]);

  const investigate = async (c: ClaimSummary, mode: Mode) => {
    setError(null);
    if (mock) {
      // eslint-disable-next-line react-hooks/purity -- runs in a click handler, not during render
      router.push(`/runs/claim-${c.id}-${mode === "naive" ? "naive" : "demo"}${Date.now().toString(36).slice(-4)}?mock=1&mode=${mode}&claim=${c.id}`);
      return;
    }
    setBusy(`${c.id}:${mode}`);
    try {
      const r = await post<{ wf?: string }>(`${ORCH}/claims/${encodeURIComponent(c.id)}/investigate`, { mode }, 8000);
      if (!r?.wf) throw new Error("orchestrator returned no wf");
      router.push(`/runs/${encodeURIComponent(r.wf)}?mode=${mode}&claim=${encodeURIComponent(c.id)}`);
    } catch (e) {
      setError(`Could not start the investigation: ${(e as Error).message}. Is the orchestrator running on :8002?`);
      setBusy(null);
    }
  };

  return (
    <main className="min-h-screen pb-16">
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-canvas/85 backdrop-blur-md">
        <div className="flex flex-wrap items-center gap-4 px-6 py-3">
          <Brand />
          <span className="text-[0.85rem] text-muted-foreground">Claims desk</span>
          <div className="ml-auto flex items-center gap-2">
            {mock && <Pill tone="bright">MOCK{forceMock ? "" : " · backend offline"}</Pill>}
            <Pill tone={graph === "up" ? "ok" : graph === "down" ? "crash" : "muted"}>
              <Dot tone={graph === "up" ? "ok" : graph === "down" ? "crash" : "muted"} /> graph service :7400
            </Pill>
            <Pill tone={orch === "up" ? "ok" : orch === "down" ? "crash" : "muted"}>
              <Dot tone={orch === "up" ? "ok" : orch === "down" ? "crash" : "muted"} /> orchestrator :8002
            </Pill>
          </div>
        </div>
      </header>

      <section className="px-6 pt-10 pb-8">
        <motion.h1 initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="max-w-4xl text-[2.6rem] leading-[1.08] font-semibold tracking-tight">
          A crew of AI claim investigators that <span className="text-ok">keeps working through its own crash.</span>
        </motion.h1>
        <p className="mt-4 max-w-3xl text-[1.05rem] leading-relaxed text-slate-300">
          Each claim is investigated by CrewAI agents orchestrated as a durable Diagrid workflow, with the case graph and an
          idempotency ledger in Relate and every LLM turn traced in Nasiko. Kill the worker mid-investigation: finished steps are
          replayed for free, the payout happens exactly once.
        </p>
      </section>

      {error && (
        <div className="mx-6 mb-4 rounded-lg border border-crash/40 bg-crash/10 px-4 py-3 text-[0.9rem] text-red-200" role="alert">
          {error}
        </div>
      )}

      <div className="grid grid-cols-12 gap-5 px-6">
        <Panel title="Claim queue" className="col-span-12 xl:col-span-8" meta={<span className="text-[0.78rem] text-muted-foreground">{claims?.length ?? 0} open</span>} bodyClassName="p-0">
          {!claims && (
            <div className="flex items-center gap-2 px-4 py-6 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading claims…
            </div>
          )}
          <ul>
            {claims?.map((c, i) => (
              <motion.li
                key={c.id}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.03 }}
                className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-white/[0.05] px-4 py-4 last:border-0 hover:bg-white/[0.02]"
              >
                <div className="w-24 shrink-0">
                  <div className="font-mono text-[1rem] font-semibold">{c.id}</div>
                  <div className="text-[0.78rem] text-muted-foreground capitalize">{c.status}</div>
                </div>
                <div className="w-32 shrink-0">
                  <div className="num text-[1.15rem] font-semibold">{money(c.amount)}</div>
                  <div className="text-[0.8rem] text-slate-300 capitalize">{c.type}</div>
                </div>
                <div className="min-w-[16rem] flex-1">
                  {c.flagged && (
                    <Pill tone="ring" className="mb-1">
                      <ShieldAlert className="size-3.5" aria-hidden /> ring suspected
                    </Pill>
                  )}
                  <p className="line-clamp-2 text-[0.9rem] leading-snug text-slate-300">{c.narrative}</p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    size="lg"
                    className="h-10 px-4 text-[0.9rem] font-semibold"
                    disabled={!!busy}
                    onClick={() => investigate(c, "durable")}
                    aria-label={`Investigate claim ${c.id} with the durable workflow`}
                  >
                    {busy === `${c.id}:durable` ? <Loader2 className="size-4 animate-spin" /> : <PlayCircle className="size-4" />}
                    Investigate <span className="font-normal opacity-70">durable</span>
                  </Button>
                  <Button
                    size="lg"
                    variant="outline"
                    className="h-10 px-3 text-[0.9rem]"
                    disabled={!!busy}
                    onClick={() => investigate(c, "naive")}
                    aria-label={`Investigate claim ${c.id} in naive mode, without the idempotency ledger`}
                  >
                    {busy === `${c.id}:naive` && <Loader2 className="size-4 animate-spin" />}
                    naive <span className="font-normal opacity-70">no ledger</span>
                  </Button>
                </div>
              </motion.li>
            ))}
          </ul>
        </Panel>

        <div className="col-span-12 flex flex-col gap-5 xl:col-span-4">
          <Panel title="Recent runs" meta={<Network className="size-4 text-muted-foreground" aria-hidden />} bodyClassName="p-0">
            {runs.length === 0 && (
              <div className="px-4 py-5 text-[0.9rem] text-muted-foreground">
                {mock ? (
                  <div className="flex flex-col gap-3">
                    <span>Backends are offline, so runs are simulated in the browser.</span>
                    <Link
                      href="/runs/claim-C-1042-demo?mock=1&mode=durable&claim=C-1042"
                      className="flex items-center justify-between rounded-lg border border-white/10 px-3 py-2.5 text-foreground hover:bg-white/[0.04] focus-visible:ring-2 focus-visible:ring-ring outline-none"
                    >
                      Scripted demo · durable, crash in investigate <ArrowRight className="size-4" />
                    </Link>
                    <Link
                      href="/runs/claim-C-1042-naive?mock=1&mode=naive&claim=C-1042"
                      className="flex items-center justify-between rounded-lg border border-white/10 px-3 py-2.5 text-foreground hover:bg-white/[0.04] focus-visible:ring-2 focus-visible:ring-ring outline-none"
                    >
                      Scripted demo · no ledger (at-least-once) <ArrowRight className="size-4" />
                    </Link>
                  </div>
                ) : (
                  "No runs yet. Start one from the queue."
                )}
              </div>
            )}
            <ul>
              {runs.map((r) => (
                <li key={r.wf} className="border-b border-white/[0.05] last:border-0">
                  <Link
                    href={`/runs/${encodeURIComponent(r.wf)}?claim=${encodeURIComponent(r.claimId)}&mode=${r.mode}`}
                    className="flex items-center gap-3 px-4 py-3 hover:bg-white/[0.03] focus-visible:bg-white/[0.05] outline-none"
                  >
                    <Pill tone={r.mode === "durable" ? "ok" : "dup"} className="uppercase">
                      {r.mode}
                    </Pill>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-[0.85rem]">{r.wf}</div>
                      <div className="text-[0.75rem] text-muted-foreground">
                        {r.claimId} · {new Date(r.startedAt).toLocaleTimeString()}
                      </div>
                    </div>
                    <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title="How to read the theater">
            <ul className="space-y-2.5 text-[0.9rem] leading-snug text-slate-300">
              <li>
                <span className="mr-2 inline-block h-2.5 w-5 rounded-[3px] bg-ok align-middle" />
                a step that ran and finished
              </li>
              <li>
                <span className="ghost-bar mr-2 inline-block h-2.5 w-5 rounded-[3px] align-middle" />
                replayed from Diagrid history after a crash — 0 tokens
              </li>
              <li>
                <span className="mr-2 inline-block h-2.5 w-5 rounded-[3px] bg-ledger align-middle" />
                interrupted step answered by the Relate ledger — 0 tokens
              </li>
              <li>
                <span className="mr-2 inline-block h-2.5 w-5 rounded-[3px] bg-dup align-middle" />
                naive (no ledger): the interrupted agent turn is paid for twice
              </li>
              <li>
                <span className="mr-2 inline-block h-3 w-[3px] bg-crash align-middle shadow-[0_0_8px_2px_rgb(239_68_68/0.6)]" />
                <span className="ml-3">the moment the worker process was killed</span>
              </li>
            </ul>
          </Panel>
        </div>
      </div>
    </main>
  );
}
