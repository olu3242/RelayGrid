import type { NextRequest } from "next/server";
import { reportFeed } from "@/server/report-feed";

export const dynamic = "force-dynamic";
export const GET = async (req: NextRequest, { params }: { params: Promise<{ table: string }> }) => reportFeed(req, (await params).table);
