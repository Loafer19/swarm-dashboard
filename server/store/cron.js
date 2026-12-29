// Zero-dependency 5-field cron parser and timezone-aware next-run calculator.
// Fields: minute (0-59) hour (0-23) day-of-month (1-31) month (1-12) day-of-week (0-6, Sun=0 or 7).

const ALIASES = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_LABELS = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const DEFAULT_TZ = "Europe/Kiev";

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseAtom(raw, min, max, names, isDow) {
  const s = raw.toLowerCase();
  if (names && Object.prototype.hasOwnProperty.call(names, s)) return names[s];
  if (!/^\d+$/.test(s)) throw new Error("invalid value: " + raw);
  let n = Number(s);
  if (isDow && n === 7) n = 0;
  if (n < min || n > max) throw new Error("value out of range (" + min + "-" + max + "): " + raw);
  return n;
}

function parseField(raw, min, max, names, isDow = false) {
  const field = String(raw || "").trim();
  if (!field) throw new Error("empty cron field");
  const values = new Set();
  const isWildcard = field === "*";
  const parts = field.split(",");
  for (const part of parts) {
    if (!part) throw new Error("empty list item in " + field);
    const slashIdx = part.indexOf("/");
    let rangePart = part;
    let step = 1;
    if (slashIdx >= 0) {
      rangePart = part.slice(0, slashIdx);
      const stepStr = part.slice(slashIdx + 1);
      if (!/^\d+$/.test(stepStr)) throw new Error("invalid step: " + part);
      step = Number(stepStr);
      if (step < 1 || step > max - min + 1) throw new Error("step out of range: " + part);
    }
    if (rangePart === "*" || rangePart === "") {
      for (let v = min; v <= max; v += step) values.add(v);
    } else if (rangePart.includes("-")) {
      const [aRaw, bRaw, extra] = rangePart.split("-");
      if (extra !== undefined || !aRaw || !bRaw) throw new Error("invalid range: " + part);
      let a = parseAtom(aRaw, min, max, names, false);
      let b = parseAtom(bRaw, min, max, names, false);
      if (isDow && a === 7) a = 0;
      if (isDow && b === 7) b = 7;
      if (a > b) throw new Error("range start > end: " + part);
      for (let v = a; v <= b; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
    } else {
      const v = parseAtom(rangePart, min, max, names, isDow);
      if (slashIdx >= 0) {
        for (let cur = v; cur <= max; cur += step) values.add(isDow && cur === 7 ? 0 : cur);
      } else {
        values.add(v);
      }
    }
  }
  if (!values.size) throw new Error("empty field: " + field);
  return { raw: field, values, isWildcard };
}

export function parseCron(expr) {
  const trimmed = String(expr || "").trim();
  if (!trimmed) throw new Error("cron expression is required");
  const expanded = ALIASES[trimmed.toLowerCase()] || trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error("expected 5 fields (min hour dom month dow), got " + parts.length);
  }
  return {
    expr: trimmed,
    expanded,
    minute: parseField(parts[0], 0, 59, null, false),
    hour: parseField(parts[1], 0, 23, null, false),
    dom: parseField(parts[2], 1, 31, null, false),
    month: parseField(parts[3], 1, 12, MONTH_NAMES, false),
    dow: parseField(parts[4], 0, 6, DOW_NAMES, true),
  };
}

const formatterCache = new Map();
function getFormatter(tz) {
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function zonedParts(date, tz = DEFAULT_TZ) {
  const parts = getFormatter(tz).formatToParts(date);
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, dow = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") dow = WEEKDAY_MAP[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

export function formatZoned(date, tz = DEFAULT_TZ) {
  const p = zonedParts(date, tz);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} (${tz})`;
}

export function formatZonedDate(date, tz = DEFAULT_TZ) {
  const p = zonedParts(date, tz);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function matchesCron(parsed, date, tz = DEFAULT_TZ) {
  const p = zonedParts(date, tz);
  if (!parsed.month.values.has(p.month)) return false;
  if (!parsed.hour.values.has(p.hour)) return false;
  if (!parsed.minute.values.has(p.minute)) return false;
  const domWild = parsed.dom.isWildcard;
  const dowWild = parsed.dow.isWildcard;
  if (domWild && dowWild) return true;
  if (domWild) return parsed.dow.values.has(p.dow);
  if (dowWild) return parsed.dom.values.has(p.day);
  // Standard Vixie cron: if both DOM and DOW are restricted, either match fires.
  return parsed.dom.values.has(p.day) || parsed.dow.values.has(p.dow);
}

export function nextCronTimes(expr, tz = DEFAULT_TZ, count = 5, fromDate = new Date()) {
  if (!isValidTimeZone(tz)) throw new Error("invalid timezone: " + tz);
  const parsed = typeof expr === "string" ? parseCron(expr) : expr;
  const n = Math.max(1, Math.min(20, Number(count) || 5));
  const out = [];
  // Start at the next whole minute strictly after fromDate.
  let curMs = (Math.floor(fromDate.getTime() / 60000) + 1) * 60000;
  // Cap search at 4 years + 1 week (covers Feb 29 leap years).
  const maxMs = curMs + (4 * 366 + 7) * 86400 * 1000;
  let guard = 0;
  while (out.length < n && curMs <= maxMs && guard < 600000) {
    guard++;
    const d = new Date(curMs);
    const p = zonedParts(d, tz);
    if (!parsed.month.values.has(p.month)) {
      // Jump ahead by at least 24h (or to next day) safely.
      curMs += (24 - p.hour) * 3600000 - p.minute * 60000;
      continue;
    }
    const domMatch = parsed.dom.isWildcard || parsed.dom.values.has(p.day);
    const dowMatch = parsed.dow.isWildcard || parsed.dow.values.has(p.dow);
    const dayOk = (parsed.dom.isWildcard && parsed.dow.isWildcard)
      ? true
      : parsed.dom.isWildcard ? dowMatch
      : parsed.dow.isWildcard ? domMatch
      : (domMatch || dowMatch);
    if (!dayOk) {
      // Jump to roughly midnight of next day (subtract 1h to never skip over DST spring-forward).
      const hrsLeft = Math.max(1, 24 - p.hour - 1);
      curMs += hrsLeft * 3600000 - p.minute * 60000;
      if (curMs <= d.getTime()) curMs = d.getTime() + 60000;
      continue;
    }
    if (!parsed.hour.values.has(p.hour)) {
      curMs += (60 - p.minute) * 60000;
      continue;
    }
    if (parsed.minute.values.has(p.minute)) {
      out.push({
        iso: d.toISOString(),
        local: formatZoned(d, tz),
        slotMs: curMs,
      });
    }
    curMs += 60000;
  }
  return out;
}

export function describeCron(expr, tz = DEFAULT_TZ) {
  const p = typeof expr === "string" ? parseCron(expr) : expr;
  const pad = (n) => String(n).padStart(2, "0");
  const mins = [...p.minute.values].sort((a, b) => a - b);
  const hrs = [...p.hour.values].sort((a, b) => a - b);
  const doms = [...p.dom.values].sort((a, b) => a - b);
  const mons = [...p.month.values].sort((a, b) => a - b);
  const dows = [...p.dow.values].sort((a, b) => a - b);

  let timePart = "";
  if (p.minute.raw === "*" && p.hour.raw === "*") {
    timePart = "Every minute";
  } else if (/^\*\/(\d+)$/.test(p.minute.raw) && p.hour.raw === "*") {
    timePart = "Every " + p.minute.raw.slice(2) + " minutes";
  } else if (mins.length === 1 && p.hour.raw === "*") {
    timePart = mins[0] === 0 ? "Every hour" : "Every hour at :" + pad(mins[0]);
  } else if (mins.length === 1 && /^\*\/(\d+)$/.test(p.hour.raw)) {
    timePart = "Every " + p.hour.raw.slice(2) + " hours at :" + pad(mins[0]);
  } else if (mins.length === 1 && hrs.length === 1) {
    timePart = "At " + pad(hrs[0]) + ":" + pad(mins[0]);
  } else if (mins.length === 1 && hrs.length <= 4) {
    timePart = "At " + hrs.map((h) => pad(h) + ":" + pad(mins[0])).join(", ");
  } else {
    timePart = "Cron " + p.expanded;
  }

  let dayPart = "";
  if (!p.dom.isWildcard && p.dow.isWildcard) {
    dayPart = "on day " + doms.join(", ") + " of the month";
  } else if (p.dom.isWildcard && !p.dow.isWildcard) {
    if (dows.join(",") === "1,2,3,4,5") dayPart = "on weekdays";
    else if (dows.join(",") === "0,6") dayPart = "on weekends";
    else dayPart = "on " + dows.map((d) => DOW_LABELS[d]).join(", ");
  } else if (!p.dom.isWildcard && !p.dow.isWildcard) {
    dayPart = "on day " + doms.join(",") + " or " + dows.map((d) => DOW_LABELS[d]).join(",");
  } else if (timePart.startsWith("At ")) {
    dayPart = "every day";
  }

  let monPart = "";
  if (!p.month.isWildcard) {
    monPart = "in " + mons.map((m) => MONTH_LABELS[m]).join(", ");
  }

  const parts = [timePart, dayPart, monPart].filter(Boolean);
  return parts.join(" ") + " (" + tz + ")";
}

export function validateCron(expr, tz = DEFAULT_TZ) {
  if (!isValidTimeZone(tz)) {
    return { ok: false, error: "Invalid timezone: " + tz };
  }
  try {
    const parsed = parseCron(expr);
    const nextRuns = nextCronTimes(parsed, tz, 5);
    return {
      ok: true,
      expr: parsed.expr,
      tz,
      human: describeCron(parsed, tz),
      nextRuns,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}
