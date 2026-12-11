import { Theater } from "@/components/theater/theater";

export default async function RunPage({ params, searchParams }: PageProps<"/runs/[wf]">) {
  const { wf } = await params;
  const q = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;
  const mode = one(q.mode);
  return (
    <Theater
      wf={decodeURIComponent(wf)}
      forceMock={one(q.mock) === "1"}
      mode={mode === "naive" || mode === "durable" ? mode : null}
      claimId={one(q.claim)}
    />
  );
}
