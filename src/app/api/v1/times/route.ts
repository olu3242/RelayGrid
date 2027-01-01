import type { NextRequest } from "next/server";
import { freeTimes, merchantApi } from "@/server/merchant-api";

export const dynamic = "force-dynamic";
/** Times that can still be promised. Empty while the switch is off: then any time in the service hours can be asked for. */
export const GET = (req: NextRequest) => merchantApi(req, async (c) => ({ body: { times: await freeTimes(c) } }));
