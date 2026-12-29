// Webhook authentication. Fail closed: a configured bot must present
// TELEGRAM_WEBHOOK_SECRET, and the header must match. Polling does not call this.
import { timingSafeEqual } from "node:crypto";

export function webhookAuthError(secret, header) {
  const expected = String(secret ?? "").trim();
  if (!expected) {
    const e = new Error("webhook secret required");
    e.status = 401;
    return e;
  }
  const raw = Array.isArray(header) ? header[0] : header;
  const got = String(raw ?? "");
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  const match = a.length === b.length && timingSafeEqual(a, b);
  if (!match) {
    const e = new Error("bad webhook secret");
    e.status = 401;
    return e;
  }
  return null;
}
