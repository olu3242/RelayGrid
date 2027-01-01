import { OrderDetail } from "../order-detail";

export default async function Order({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <OrderDetail id={(await params).id} sp={await searchParams} back={{ href: "/app/orders", label: "All orders" }} />;
}
