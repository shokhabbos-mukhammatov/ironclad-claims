import { ClaimsDesk } from "@/components/claims-desk";

export default async function Home({ searchParams }: PageProps<"/">) {
  const { mock, focus } = await searchParams;
  return <ClaimsDesk forceMock={mock === "1"} focus={typeof focus === "string" ? focus : null} />;
}
