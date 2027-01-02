/** What a label's code looks like. The database reads it the same way (record_label_scan). */
const CODE = /(ZL[2-9A-HJKMNP-Z]{10})-([0-9]{1,2})(?![0-9])/;

/** The label in whatever a scanner or a person gives: the bare code, or the address the picture holds. */
export function readLabel(text: string): { code: string; package: number } | null {
  const m = CODE.exec(text.toUpperCase());
  return m && Number(m[2]) >= 1 ? { code: m[1]!, package: Number(m[2]) } : null;
}
export const labelText = (code: string, n: number) => `${code}-${n}`;
/** An address, so a phone's own camera app opens the courier page with the code filled in. */
export const labelUrl = (site: string, code: string, n: number) => `${site}/app/courier?scan=${labelText(code, n)}`;

export type LabelStage = "pickup" | "dropoff";
export const STAGE_WORD: Record<LabelStage, string> = { pickup: "Pickup", dropoff: "Drop-off" };
/** Which scan an order is waiting for, by its status. */
export const stageOf = (status: string): LabelStage | null =>
  ["assigned", "arrived_pickup"].includes(status) ? "pickup" : ["picked_up", "in_transit", "arrived_dropoff"].includes(status) ? "dropoff" : null;

/** Before the courier sets off a label can still be made; afterwards only printed again. */
export const LABEL_STATUSES = ["confirmed", "ready_for_pickup", "planned", "offered", "assigned", "arrived_pickup"];
export const MAX_LABEL_ORDERS = 50;
