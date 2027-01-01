import type { NextRequest } from "next/server";
import { Command, commandOrder, merchantApi, readBody, viewOrder } from "@/server/merchant-api";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };
export const GET = (req: NextRequest, { params }: P) => merchantApi(req, async (c) => ({ body: { order: await viewOrder(c, (await params).id) } }));
export const POST = (req: NextRequest, { params }: P) => merchantApi(req, async (c) => commandOrder(c, (await params).id, await readBody(req, Command)));
