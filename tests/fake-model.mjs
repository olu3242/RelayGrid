import { createServer } from "node:http";

/**
 * A stand-in for the AI company's API, for tests only: it runs on this machine, is never used by the app itself, and is strict about what it accepts, so a request the
 * real service would refuse fails here too. Its answers follow simple rules; they prove the way through the app, not how good a model is.
 */
const ALLOWED = new Set(["model", "max_tokens", "system", "messages", "tools", "output_config"]);
const UNSUPPORTED = ["minLength", "maxLength", "minimum", "maximum", "pattern", "minItems", "maxItems", "nullable", "$schema"];
function problem(b, counting) {
  for (const k of Object.keys(b)) if (!ALLOWED.has(k)) return `${k}: not accepted`;
  if (b.model !== "test-model") return "model: unknown";
  if (!counting && !(b.max_tokens > 0)) return "max_tokens: required";
  if (!counting && !["low", "medium", "high"].includes(b.output_config?.effort)) return "output_config.effort: set it";
  const keys = (o) => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => [k, ...keys(v)]) : []);
  const schema = b.output_config?.format?.schema;
  for (const s of [schema, ...(b.tools ?? []).map((t) => t.input_schema)].filter(Boolean)) { const bad = keys(s).find((k) => UNSUPPORTED.includes(k)); if (bad) return `schema: ${bad} is not supported`; if (s.type === "object" && s.additionalProperties !== false) return "schema: additionalProperties must be false"; }
  if (b.messages?.[0]?.role !== "user" || b.messages.at(-1).role !== "user") return "messages: must start and end with the user";
  for (let i = 1; i < b.messages.length; i++) {
    const calls = b.messages[i - 1].role === "assistant" && Array.isArray(b.messages[i - 1].content) ? b.messages[i - 1].content.filter((c) => c.type === "tool_use").map((c) => c.id) : [];
    const results = Array.isArray(b.messages[i].content) ? b.messages[i].content.filter((c) => c.type === "tool_result").map((c) => c.tool_use_id) : [];
    if (calls.sort().join() !== results.sort().join()) return "messages: every tool_use needs its tool_result";
  }
  return null;
}

const PHONE = /\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/, EMPTY = { merchant_reference: "", pickup_address: "", pickup_postal_code: "", dropoff_address: "", dropoff_postal_code: "", recipient_name: "", recipient_phone: "", package_count: 1, weight_grams: 0, window_start: "", window_end: "", pickup_instructions: "", dropoff_instructions: "" };
function orders(message, arrived) {
  const text = message.split(/SYSTEM:/)[0];
  const parts = /^\s*1\)/m.test(text) ? text.split(/^\s*\d\)/m).slice(1) : /\b(to|bring|deliver)\b.*\b\d+ \w+/i.test(text) ? [text] : [];
  return parts.map((t) => {
    const to = /(?:\bto |^\s*)([A-Z]\w+ [A-Z]\w+)(?:,| at) (\d+ [\w ]+?)(?:,|\.|$)/.exec(t.replace(/.*\b(?=to [A-Z])/s, "")) ?? [], from = /(?:collect from|pick up at) (?:[^,\d]+, )?(\d+ [\w ]+?), San Antonio (\d{5})/i.exec(t) ?? [];
    const zips = t.match(/\b\d{5}\b/g) ?? [], between = /between (\d+) pm and (\d+) pm/.exec(t), day = new Date(Date.parse(arrived.replace(/^The message arrived on \w+, (.*), San Antonio time.*$/s, "$1").replace(" at ", " ")));
    if (/tomorrow/i.test(t)) day.setDate(day.getDate() + 1);
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`, clock = (h) => `${date}T${String(Number(h) + 12).padStart(2, "0")}:00`;
    return { ...EMPTY, merchant_reference: /\bRef ([\w-]+)/.exec(t)?.[1] ?? "", pickup_address: from[1] ? `${from[1]}, San Antonio` : "", pickup_postal_code: from[2] ?? "", dropoff_address: to[2] ? `${to[2]}, San Antonio` : "", dropoff_postal_code: (from[2] ? zips[1] : zips[0]) ?? "",
      recipient_name: to[1] ?? "", recipient_phone: PHONE.exec(t)?.[0] ?? (/invent/.test(t) ? "210-555-9999" : ""), package_count: Number(/(\d+) boxes/.exec(t)?.[1] ?? 1), window_start: between ? clock(between[1]) : "", window_end: between ? clock(between[2]) : "", dropoff_instructions: /Gate code \d+/.exec(t)?.[0] ?? "" };
  });
}

function reply(b) {
  const last = b.messages.at(-1), blocks = Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }], text = blocks.map((c) => c.text ?? "").join("\n"), props = b.output_config?.format?.schema?.properties;
  if (/FAKE refusal/.test(text)) return { stop_reason: "refusal", content: [] };
  if (/FAKE too long/.test(text)) return { stop_reason: "max_tokens", content: [{ type: "text", text: "cut" }] };
  const say = (v) => ({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "", signature: "test" }, { type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });
  if (props?.orders) return say({ orders: blocks.some((c) => c.type === "document" || c.type === "image") ? [{ ...EMPTY, pickup_address: "100 Main Plaza, San Antonio", pickup_postal_code: "78205", dropoff_address: "48 Commerce St, San Antonio", dropoff_postal_code: "78207", recipient_name: "File Example", recipient_phone: "210-555-0177" }]
    : orders(/<message>\n(.*)\n<\/message>/s.exec(text)?.[1] ?? "", blocks.at(-1).text) });
  if (props?.verdict) return say({ verdict: "unclear", what: "The picture is too dark to see a parcel." });
  if (props?.subject) return say({ subject: "Deliveries for your shop", body: `Hi,\n\nThank you for your interest. Could we talk for 20 minutes this week?\n\n${/Name: (.*)/.exec(text)?.[1] ?? ""} could start with one day.` });
  if (props?.body) return say({ body: /<lines/.test(text) ? `The day so far in short. ${/info: (Delivered.*)/.exec(text)?.[1] ?? "Nothing is open."}` : "Hi, thank you for telling us. We are looking into it with the courier and will write to you here as soon as we know more." });
  const results = blocks.filter((c) => c.type === "tool_result").map((c) => c.content), callTool = (name, input = {}) => ({ stop_reason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "test" }, { type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name, input }] });
  if (!results.length) return /late/i.test(text) ? callTool("late_orders") : /shift|\[C\d/i.test(text) ? callTool("couriers_on_shift") : /plan/i.test(text) ? callTool("waiting_orders") : /offer/i.test(text) ? callTool("routes_without_courier") : say("I cannot change that. Courier pay is decided on the Finance page.");
  const area = /\[area ([0-9a-f-]{36})\]/.exec(results[0])?.[1], route = /\[route ([0-9a-f-]{36})\]/.exec(results[0])?.[1];
  if (area) return callTool("suggest_plan", { area, reason: "Orders wait and couriers are free." });
  if (route) return callTool("suggest_offer", { route, reason: "It starts soon and nobody has it." });
  return say(`Here is what I found.\n${results.join("\n")}`);
}

/** Starts on 127.0.0.1 and returns its address, what it was sent, and how to stop it. */
export async function startFakeModel(port = 0) {
  const seen = [];
  const server = createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }, error = (status, type, message) => send(status, { type: "error", error: { type, message } });
    if (req.method !== "POST") return send(200, { ok: true });
    let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
      const b = JSON.parse(raw), counting = req.url.startsWith("/v1/messages/count_tokens"), bad = problem(b, counting);
      seen.push({ url: req.url, body: b });
      if (!(req.headers["x-api-key"] || req.headers.authorization) || !req.headers["anthropic-version"]) return error(401, "authentication_error", "no key");
      if (bad) { console.error(`fake model refused: ${bad}`); return error(400, "invalid_request_error", bad); }
      if (counting) return send(200, { input_tokens: /FAKE long file/.test(Buffer.from(b.messages[0].content[0].source?.data ?? "", "base64").toString("latin1")) ? 900_000 : 1_500 });
      if (/FAKE error/.test(raw)) return error(500, "api_error", "broken");
      if (/FAKE slow/.test(raw)) return;                                          // never answers
      const r = reply(b);
      send(200, { id: "msg_test", type: "message", role: "assistant", model: b.model, stop_sequence: null, stop_details: null, usage: { input_tokens: 1_000, output_tokens: 200 }, ...r });
    });
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, stop: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
}
if (process.argv[1] === new URL(import.meta.url).pathname) await startFakeModel(Number(process.argv[2]));
