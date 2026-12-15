import { NextResponse, type NextRequest } from "next/server";
import { asUser } from "@/server/auth";
import { requirePlatformRole } from "@/server/guards";
import { economicsInputs } from "@/server/services/economics";
import { compareModels, fixedOverheadCents, OPERATING_MODELS, reconcileReported, sensitivity, SENSITIVITY_AXES, stressTest, toCsv } from "@/domains/economics/founder";
import { DENSITY_POLICY_V1, simulate } from "@/domains/simulation/sim";

export const dynamic = "force-dynamic";

/** CSV export of simulated founder economics. Owner/admin/finance only; every file states it is simulated. */
export async function GET(req: NextRequest) {
  await requirePlatformRole(["owner", "admin", "finance"]);
  const sp = Object.fromEntries(req.nextUrl.searchParams.entries());
  const { base, assumptions, model } = await asUser((q) => economicsInputs(q, sp));
  const kind = sp.kind ?? "models";
  let rows: Record<string, unknown>[];
  if (kind === "models") rows = compareModels(base, assumptions).map((m) => ({ model: m.model, label: m.label, ...m.metrics, unfulfilledShare: m.unfulfilledShare, breakEvenDaily: m.breakEvenDaily }));
  else if (kind === "sensitivity") rows = sensitivity(base, assumptions, model, { merchants: SENSITIVITY_AXES.merchants, operatingDays: SENSITIVITY_AXES.operatingDays, density: SENSITIVITY_AXES.density }) as unknown as Record<string, unknown>[];
  else if (kind === "stress") rows = stressTest(base, assumptions, model);
  else if (kind === "reconciliation") { const r = reconcileReported(); rows = [...r.rows, { daily: 50, claim: r.claim50.claim, holds: r.claim50.holds, explanation: r.claim50.explanation }]; }
  else if (kind === "routes") rows = simulate({ ...OPERATING_MODELS[model].apply(base), fixedOverheadMonthlyCents: fixedOverheadCents(assumptions), collectRoutes: true, density: DENSITY_POLICY_V1 }).routes as unknown as Record<string, unknown>[];
  else return NextResponse.json({ error: "unknown export" }, { status: 400 });
  const header = `# SIMULATED — assumptions ${assumptions.version}; seed ${base.seed}; ${base.pricing?.version}; ${base.compensation?.version}; not actual results\n`;
  return new NextResponse(header + toCsv(rows), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="relaygrid-${kind}-${assumptions.version}.csv"` } });
}
