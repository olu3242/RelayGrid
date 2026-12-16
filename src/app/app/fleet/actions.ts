"use server";
import { act, num, str } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/fleet";
const TYPES = ["bike", "cargo_bike", "car", "suv", "van"];

/** B72: fleet vehicle registry. The database enforces fleet-admin scope, label uniqueness and insurance validity. */
export async function saveVehicle(f: FormData) {
  return act(P, async () => {
    const type = str(f, "vehicle_type");
    if (!TYPES.includes(type)) throw new Error("Choose a vehicle type.");
    const lbs = num(f, "max_weight_lbs");
    await asUser((q) => q("select public.upsert_fleet_vehicle($1, $2, $3, $4, $5, $6, $7, $8::date)", [
      str(f, "id") || null, str(f, "org"), str(f, "label"), type, num(f, "capacity_parcels"),
      lbs === null ? null : Math.round(lbs * 453.592), str(f, "plate_last4") || null, str(f, "insurance_expires_on") || null]));
    return "Vehicle saved.";
  });
}

export async function vehicleControl(f: FormData) {
  return act(P, async () => {
    const id = str(f, "id");
    const op = str(f, "op");
    if (op === "assign") {
      const driver = str(f, "driver") || null;
      await asUser((q) => q("select public.assign_fleet_vehicle($1, $2)", [id, driver]));
      return driver ? "Vehicle assigned; the driver's dispatch capacity now follows it." : "Vehicle unassigned.";
    }
    await asUser((q) => q("select public.set_fleet_vehicle_status($1, $2, $3)", [id, op, str(f, "reason")]));
    return op === "retired" ? "Vehicle retired." : op === "maintenance" ? "Vehicle in maintenance; its driver was released." : "Vehicle active.";
  });
}

/** Driver lifecycle: fleets can pause (inactive) or suspend drivers. Activation stays with platform operations after verification. */
export async function driverStatus(f: FormData) {
  return act(P, async () => {
    const status = str(f, "status");
    if (!["inactive", "suspended"].includes(status)) throw new Error("Fleets can set drivers inactive or suspended only.");
    await asUser((q) => q("select public.set_courier_status($1, $2, $3)", [str(f, "user"), status, str(f, "reason")]));
    return `Driver ${status}.`;
  });
}
