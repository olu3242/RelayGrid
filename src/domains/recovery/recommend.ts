/**
 * B11 deterministic recovery recommendations. Recommendations are proposals for operators; none of them bypasses
 * financial, authorization or delivery-safety constraints (execution goes through the same guarded RPCs).
 */
export type ExceptionKind =
  | "merchant_not_ready" | "courier_cancellation" | "courier_no_show" | "recipient_unavailable" | "incorrect_address"
  | "vehicle_breakdown" | "missing_package" | "damaged_package" | "late_delivery" | "failed_proof" | "duplicate_order"
  | "incomplete_payment" | "failed_settlement" | "integration_outage" | "service_disruption" | "delivery_failed" | "dispute";

export interface Recommendation { action: string; rpc?: string; requiresHuman: boolean; rationale: string }

const R = (action: string, rationale: string, rpc?: string, requiresHuman = false): Recommendation => ({ action, rationale, rpc, requiresHuman });

export function recommendRecovery(kind: ExceptionKind, ctx: { retryCount: number; maxRetries: number; orderStatus?: string }): Recommendation[] {
  const exhausted = ctx.retryCount >= ctx.maxRetries;
  const recs: Recommendation[] = (() => {
    switch (kind) {
      case "merchant_not_ready": return [R("Ask merchant for ready time; hold courier up to the policy wait limit", "wait beyond max_expected_wait_minutes is unpaid risk"), R("Release courier and replan if not ready within limit", "protects courier hourly floor", "reassign_route")];
      case "courier_cancellation":
      case "courier_no_show": return [R("Re-offer route to ranked eligible couriers", "route is back in planning", "create_route_offer"), R("If no acceptance before window risk, notify merchant with revised ETA (draft)", "customer communication is capture-only", undefined, true)];
      case "recipient_unavailable": return [R("Contact recipient via captured notification draft", "no external send in pilot", undefined, true), R("Schedule re-attempt or start return workflow", "failed -> planned or return_required", "transition_order")];
      case "incorrect_address": return [R("Request corrected address from merchant; amend order (forces re-quote)", "price depends on distance", "amend_order", true)];
      case "vehicle_breakdown": return [R("Reassign undelivered orders to nearest eligible courier", "custody transfer must be recorded", "reassign_route", true)];
      case "missing_package":
      case "damaged_package": return [R("Freeze settlement; collect custody evidence; escalate to merchant", "settlement blocked while custody exception open", undefined, true)];
      case "late_delivery": return [R("Notify merchant/recipient with revised ETA (draft)", "transparency", undefined, true), R("Review route slack for future windows", "planning feedback")];
      case "failed_proof": return [R("Verify recipient identity via merchant; do not mark delivered without evidence", "evidence policy is a hard gate", undefined, true)];
      case "duplicate_order": return [R("Cancel the duplicate after merchant confirmation", "idempotency missed by source", "transition_order", true)];
      case "incomplete_payment":
      case "failed_settlement": return [R("Re-run reconciliation; post correcting entries only via reversal", "ledger is immutable", "reconcile_settlement_batch", true)];
      case "integration_outage": return [R("Switch to approximate routing/capture-only adapters; label outputs", "degraded mode must be visible")];
      case "service_disruption": return [R("Pause new offers; notify ops; hold confirmed orders", "safety first", undefined, true)];
      case "dispute": return [R("Gather proof of delivery; resolve via refund or release", "courier pay is protected", "resolve_dispute", true)];
      default: return [R("Investigate and resolve with root cause", "fallback")];
    }
  })();
  if (exhausted) recs.unshift(R("Retry budget exhausted: escalate to a human owner", "bounded retries", undefined, true));
  return recs;
}
