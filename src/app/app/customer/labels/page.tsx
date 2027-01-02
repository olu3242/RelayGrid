import { LabelSheet } from "../../orders/label-sheet";

export default async function Labels({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <LabelSheet sp={await searchParams} base="/app/customer" />;
}
