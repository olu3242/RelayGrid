const at = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", minute: "2-digit" });

export interface ClaimedMessage { id: string; kind: "recipient_update" | "alert" | "test" | "report"; channel: "email" | "sms"; template: string; to: string; token: string | null;
  merchant: string | null; reference: string | null; window_end: string | null; alert: string | null }

/** The words of one message. Plain text, no courier name, no address, no PIN: a message can be read by someone else. */
export function composeMessage(m: ClaimedMessage, site: string): { subject: string; text: string } {
  const sms = m.channel === "sms";
  if (m.kind === "test") return { subject: "Ziplogistics test message", text: "This is a test. Alerts from Ziplogistics will reach you here." };
  if (m.kind === "alert") {
    const again = m.template === "alert_reminder" ? "Still open: " : "";
    return { subject: `Ziplogistics alert: ${again}${m.alert}`.slice(0, 150), text: `Ziplogistics alert. ${again}${m.alert}${sms ? " " : "\n\n"}${site}/app/health` };
  }
  if (m.kind === "report") return { subject: "Ziplogistics: your week", text: `${m.alert}\n\n${site}/app/week` };
  const from = m.merchant ?? "the sender", by = m.window_end ? ` by ${at(m.window_end)}` : "";
  const said: Record<string, [string, string]> = {
    confirmed: ["Your delivery is booked", `Your delivery from ${from} is booked. Expect it${by}.`], picked_up: ["Your delivery is on its way", `Your delivery from ${from} is on its way. Expect it${by}.`],
    running_late: ["Your delivery is running late", `Your delivery from ${from} is running late. It is now expected around ${m.window_end ? at(m.window_end) : "later today"}.`],
    delivered: ["Your delivery has arrived", `Your delivery from ${from} has arrived.`], failed: ["We could not deliver today", `We tried to deliver your package from ${from} and could not. They will arrange what happens next.`] };
  const [subject, body] = said[m.template] ?? ["Delivery update", `There is an update on your delivery from ${from}.`];
  const link = m.token ? `${site}/track/${m.token}` : null;
  if (sms) return { subject, text: `${body}${link ? ` ${link}` : ""} Reply STOP to end.` };
  return { subject: `${subject} (${from})`, text: `${body}\n\n${link ? `Follow it, leave a note for the courier or stop these messages:\n${link}` : `To stop these messages, ask ${from}.`}\n\nReference ${m.reference}` };
}
