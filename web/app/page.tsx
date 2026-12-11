import { ClaimsDesk } from "@/components/claims-desk";

export default async function Home({ searchParams }: PageProps<"/">) {
  const { mock } = await searchParams;
  return <ClaimsDesk forceMock={mock === "1"} />;
}
