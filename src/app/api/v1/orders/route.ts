import type { NextRequest } from "next/server";
import { createFromApi, listOrders, merchantApi } from "@/server/merchant-api";

export const dynamic = "force-dynamic";
export const POST = (req: NextRequest) => merchantApi(req, (c) => createFromApi(c, req));
export const GET = (req: NextRequest) => merchantApi(req, async (c) => ({ body: { orders: await listOrders(c, req.nextUrl.searchParams) } }));
