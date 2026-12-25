/** Deterministic daily briefing / weekly review from live command-center data. No model inference; every line cites its source field. */
export interface CommandCenterExtended {
  money: { merchant_receivables_cents: number; courier_payable_cents: number; tips_payable_cents: number; return_charges_mtd_cents: number; returns_on_hold: number; returns_awaiting_billing: number };
  risks: { routes_failing_economics: number; routes_starting_unassigned_2h: number; failed_orders_open: number; sla_breaches: number; merchant_concentration_top_share: number | null; courier_documents_expiring_30d: number };
  opportunities: { prospects_interested: number; pilot_commitments: number; orders_awaiting_consolidation: number; inbound_interest_7d: number };
  founder_income: { founder_driving_mtd_cents: number; basis: string };
  ai_workforce: Record<string, { enabled: boolean; runs_today: number; denied_today: number; escalated_open: number }>;
  week: { from: string; to: string; delivered: number; failed: number; revenue_cents: number; courier_comp_cents: number; exceptions_opened: number; exceptions_resolved: number; routes_completed: number };
  source: string;
}
export interface BriefingLine { tone: "good" | "warn" | "bad" | "info"; text: string; href: string; source: string }

const $ = (c: number) => `$${(c / 100).toFixed(2)}`;

export function dailyBriefing(x: CommandCenterExtended, today: { delivered: number; revenueCents: number; incomeTargetCents: number }): BriefingLine[] {
  const out: BriefingLine[] = [];
  const r = x.risks;
  if (r.sla_breaches) out.push({ tone: "bad", text: `${r.sla_breaches} exception(s) past SLA — resolve first.`, href: "/app/ops", source: "risks.sla_breaches" });
  if (r.routes_starting_unassigned_2h) out.push({ tone: "warn", text: `${r.routes_starting_unassigned_2h} route(s) start within 2 h without a courier.`, href: "/app/ops", source: "risks.routes_starting_unassigned_2h" });
  if (r.routes_failing_economics) out.push({ tone: "warn", text: `${r.routes_failing_economics} route(s) failed economic revalidation — consolidate or re-plan.`, href: "/app/ops", source: "risks.routes_failing_economics" });
  if (r.failed_orders_open) out.push({ tone: "warn", text: `${r.failed_orders_open} failed order(s) need a recovery decision.`, href: "/app/ops", source: "risks.failed_orders_open" });
  if (x.money.returns_on_hold) out.push({ tone: "warn", text: `${x.money.returns_on_hold} return assessment(s) held for adjudication.`, href: "/app/finance", source: "money.returns_on_hold" });
  if (x.money.returns_awaiting_billing) out.push({ tone: "info", text: `${x.money.returns_awaiting_billing} merchant return charge(s) ready to bill.`, href: "/app/finance", source: "money.returns_awaiting_billing" });
  if ((r.merchant_concentration_top_share ?? 0) > 0.3) out.push({ tone: "warn", text: `One merchant is ${Math.round((r.merchant_concentration_top_share ?? 0) * 100)}% of this month's orders — concentration risk.`, href: "/app/economics", source: "risks.merchant_concentration_top_share" });
  if (r.courier_documents_expiring_30d) out.push({ tone: "warn", text: `${r.courier_documents_expiring_30d} courier eligibility record(s) expire within 30 days.`, href: "/app/ops", source: "risks.courier_documents_expiring_30d" });
  const escalated = Object.values(x.ai_workforce).reduce((s, a) => s + a.escalated_open, 0);
  if (escalated) out.push({ tone: "warn", text: `${escalated} agent proposal(s) await human review.`, href: "/app/agents", source: "ai_workforce.*.escalated_open" });
  if (x.opportunities.orders_awaiting_consolidation) out.push({ tone: "info", text: `${x.opportunities.orders_awaiting_consolidation} ready order(s) can be consolidated into routes.`, href: "/app/ops", source: "opportunities.orders_awaiting_consolidation" });
  if (x.opportunities.prospects_interested) out.push({ tone: "good", text: `${x.opportunities.prospects_interested} prospect(s) interested or price-accepted — follow up personally.`, href: "/app/crm", source: "opportunities.prospects_interested" });
  out.push({ tone: "info", text: `Delivered today: ${today.delivered}; revenue ${$(today.revenueCents)}. Founder driving pay MTD ${$(x.founder_income.founder_driving_mtd_cents)} against a ${$(today.incomeTargetCents)}/mo income target (target, not achievement).`, href: "/app/economics", source: "orders.delivered_today, finance_today_cents.revenue, founder_income" });
  return out;
}

export function weeklyReview(x: CommandCenterExtended) {
  const w = x.week, attempts = w.delivered + w.failed;
  return {
    period: `${w.from} → ${w.to}`,
    successRate: attempts ? Math.round((w.delivered / attempts) * 1000) / 10 : null,
    contributionBeforeVariableCents: w.revenue_cents - w.courier_comp_cents,
    rows: [
      ["Delivered", w.delivered], ["Failed attempts", w.failed], ["Revenue", $(w.revenue_cents)], ["Courier compensation", $(w.courier_comp_cents)],
      ["Exceptions opened / resolved", `${w.exceptions_opened} / ${w.exceptions_resolved}`], ["Routes completed", w.routes_completed],
    ] as [string, string | number][],
  };
}
