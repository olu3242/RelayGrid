import { OrderDetail } from "../../../orders/order-detail";

export default async function CustomerOrder({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <OrderDetail id={(await params).id} sp={await searchParams} back={{ href: "/app/customer", label: "My deliveries" }} />;
}
