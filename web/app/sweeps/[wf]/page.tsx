import { SweepView } from "@/components/sweep/sweep-view";

export default async function SweepPage({ params, searchParams }: PageProps<"/sweeps/[wf]">) {
  const { wf } = await params;
  const q = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;
  const id = decodeURIComponent(wf);
  return <SweepView key={id} wf={id} forceMock={one(q.mock) === "1"} claimId={one(q.claim)} />;
}
