/** The report tables and their columns. The feed serves these, the Power BI query below types them, and a test holds both against the database. */
type Kind = "text" | "int" | "number" | "datetime" | "date" | "logical";
export const TABLES = {
  deliveries: { says: "One row for each booked delivery", columns: { delivery_id: "text", merchant_id: "text", courier_id: "text", route_id: "text", status: "text", outcome: "text", source: "text", service_level: "text", pickup_zip: "text", dropoff_zip: "text", packages: "int",
    price_cents: "int", booked_at: "datetime", promised_by: "datetime", delivered_at: "datetime", first_failed_at: "datetime", failed_attempts: "int", on_time: "logical", rating: "int" } },
  routes: { says: "One row for each finished route, with its money", columns: { route_id: "text", courier_id: "text", completed_at: "datetime", deliveries: "int", planned_minutes: "int", miles: "number", revenue_cents: "int", courier_pay_cents: "int", variable_costs_cents: "int", margin_cents: "int", courier_net_cents: "int" } },
  merchants: { says: "Merchants by name", columns: { merchant_id: "text", merchant: "text", status: "text", joined_on: "date" } },
  couriers: { says: "Couriers as a code, never a name", columns: { courier_id: "text", status: "text", vehicle: "text", fleet: "text", is_founder: "logical" } },
  dates: { says: "A calendar for the time axis", columns: { date: "date", week_start: "date", month_start: "date", weekday: "text", weekday_number: "int" } },
} as const satisfies Record<string, { says: string; columns: Record<string, Kind> }>;
export type TableName = keyof typeof TABLES;

const M: Record<Kind, string> = { text: "type text", int: "Int64.Type", number: "type number", datetime: "type datetime", date: "type date", logical: "type logical" };
/** The moments a chart is drawn by also come as a plain day, which is what the calendar joins to. */
const DAYS: Partial<Record<TableName, [string, string][]>> = { deliveries: [["booked_on", "booked_at"], ["delivered_on", "delivered_at"]], routes: [["completed_on", "completed_at"]] };

/** The address stays a fixed text and the rest goes into RelativePath and Query: Power BI refreshes only a source whose address it can read beforehand. */
export function powerQuery(table: TableName, site: string): string {
  const columns = Object.entries(TABLES[table].columns), list = columns.map(([c]) => `"${c}"`).join(", "), days = DAYS[table] ?? [];
  const typed = `Table.TransformColumnTypes(Rows, {${columns.map(([c, k]) => `{"${c}", ${M[k]}}`).join(", ")}}, "en-US")`;
  return `let
  GetPage = (n as number) => Json.Document(Web.Contents("${site}", [RelativePath = "api/reports/${table}", Query = [page = Text.From(n)]])),
  Pages = List.Generate(() => GetPage(1), each _ <> null, each if [next] = null then null else GetPage([next]), each [rows]),
  Rows = Table.FromRecords(List.Combine(Pages), {${list}}, MissingField.UseNull),
  Typed = ${typed}${days.map(([name, of], i) => `,\n  Day${i + 1} = Table.AddColumn(${i ? `Day${i}` : "Typed"}, "${name}", each Date.From([${of}]), type date)`).join("")}
in
  ${days.length ? `Day${days.length}` : "Typed"}`;
}

export const RELATIONS: [string, string, string?][] = [["deliveries[merchant_id]", "merchants[merchant_id]"], ["deliveries[courier_id]", "couriers[courier_id]"], ["deliveries[delivered_on]", "dates[date]"], ["routes[courier_id]", "couriers[courier_id]"], ["routes[completed_on]", "dates[date]"],
  ["deliveries[booked_on]", "dates[date]", "not active"]];

/** The same rules as the Insights page and the weekly report. */
export const MEASURES = `Delivered = CALCULATE(COUNTROWS(deliveries), deliveries[outcome] = "delivered")
Booked = CALCULATE(COUNTROWS(deliveries), USERELATIONSHIP(deliveries[booked_on], dates[date]))
On time % = DIVIDE(CALCULATE(COUNTROWS(deliveries), deliveries[on_time] = TRUE()), CALCULATE(COUNTROWS(deliveries), NOT ISBLANK(deliveries[on_time])))
Revenue = SUM(routes[revenue_cents]) / 100
Courier pay = SUM(routes[courier_pay_cents]) / 100
Margin = SUM(routes[margin_cents]) / 100
Margin % = DIVIDE(SUM(routes[margin_cents]), SUM(routes[revenue_cents]))
Deliveries per courier hour = DIVIDE(SUM(routes[deliveries]) * 60, SUM(routes[planned_minutes]))
Courier net per hour = DIVIDE(SUM(routes[courier_net_cents]) * 0.6, SUM(routes[planned_minutes]))`;
