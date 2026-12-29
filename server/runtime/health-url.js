// Environment health-check target filter.
// Blocks loopback, RFC1918, link-local, and cloud metadata addresses.
// Set SWARM_HEALTHCHECK_ALLOW_PRIVATE=1 to restore the previous open behavior.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
]);

const METADATA_V4 = new Set([
  "169.254.169.254", // AWS, GCP, Azure, Oracle, DO IMDS
  "169.254.170.2", // ECS task metadata
  "100.100.100.200", // Alibaba
  "168.63.129.16", // Azure WireServer
]);

export function healthChecksAllowPrivate(env = process.env) {
  const raw = String(env.SWARM_HEALTHCHECK_ALLOW_PRIVATE || "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function bareHost(hostname) {
  let host = String(hostname || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

function ipv4ToInt(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function inCidr(ip, base, bits) {
  const addr = ipv4ToInt(ip);
  const network = ipv4ToInt(base);
  if (addr == null || network == null) return false;
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return (addr & mask) === (network & mask);
}

function classifyV4(ip) {
  if (METADATA_V4.has(ip)) return "metadata";
  if (inCidr(ip, "0.0.0.0", 8) || inCidr(ip, "127.0.0.0", 8)) return "loopback";
  if (inCidr(ip, "169.254.0.0", 16)) return "link-local";
  if (inCidr(ip, "10.0.0.0", 8) || inCidr(ip, "172.16.0.0", 12) || inCidr(ip, "192.168.0.0", 16)) return "private";
  return null;
}

function ipv6Hextets(ip) {
  let text = String(ip || "").toLowerCase().split("%")[0];
  const dotted = text.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[1]);
    if (v4 == null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = text.slice(0, -dotted[1].length) + hi + ":" + lo;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (piece) => {
    if (!piece) return [];
    const items = piece.split(":");
    const out = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };
  const left = parse(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parse(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

function v4FromHextets(hi, lo) {
  return ((hi >> 8) & 255) + "." + (hi & 255) + "." + ((lo >> 8) & 255) + "." + (lo & 255);
}

function classifyV6(ip) {
  const h = ipv6Hextets(ip);
  if (!h || h.length !== 8 || h.some((n) => !Number.isInteger(n))) return "restricted";
  const [a, b, c, d, e, f, g, i] = h;
  if (a === 0xfd00 && b === 0xec2 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && i === 0x254) return "metadata";
  if (h.every((n) => n === 0) || (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && i === 1)) return "loopback";
  // IPv4-mapped ::ffff:0:0/96 and deprecated IPv4-compatible ::/96 (except :: and ::1).
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) {
    const why = classifyV4(v4FromHextets(g, i));
    if (why) return why;
    if (f === 0 && (g !== 0 || i !== 0)) return null;
  }
  if ((a & 0xfe00) === 0xfc00) return "private";
  if ((a & 0xffc0) === 0xfe80) return "link-local";
  if (a === 0x2002) {
    const embedded = classifyV4(v4FromHextets(b, c));
    if (embedded) return embedded;
  }
  return null;
}

export function classifyHealthAddress(address) {
  const ip = bareHost(address).split("%")[0];
  const kind = net.isIP(ip);
  if (kind === 4) return classifyV4(ip);
  if (kind === 6) return classifyV6(ip);
  return null;
}

export function classifyHealthHostname(hostname) {
  const host = bareHost(hostname);
  if (!host) return "restricted";
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (METADATA_HOSTS.has(host) || [...METADATA_HOSTS].some((name) => host.endsWith("." + name))) return "metadata";
  return classifyHealthAddress(host);
}

function blocked(reason) {
  return { blocked: true, ok: false, status: 0, error: "blocked: " + reason };
}

function resolveHost(hostname) {
  const host = bareHost(hostname);
  return new Promise((resolve, reject) => {
    if (net.isIP(host)) return resolve([host]);
    dns.lookup(host, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve((addresses || []).map((item) => item.address));
    });
  });
}

function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const host = bareHost(hostname);
    const finish = (err, addresses) => {
      if (err) return callback(err);
      if (!allowPrivate) {
        const named = classifyHealthHostname(host);
        if (named) {
          const error = new Error("blocked: " + named);
          error.code = "SSRF_BLOCKED";
          return callback(error);
        }
        for (const item of addresses) {
          const why = classifyHealthAddress(item.address);
          if (why) {
            const error = new Error("blocked: " + why);
            error.code = "SSRF_BLOCKED";
            return callback(error);
          }
        }
      }
      if (!addresses.length) {
        const error = new Error("unreachable");
        error.code = "ENOTFOUND";
        return callback(error);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    };
    if (net.isIP(host)) {
      return finish(null, [{ address: host, family: net.isIP(host) }]);
    }
    dns.lookup(host, { all: true, verbatim: true }, finish);
  };
}

function locationOf(headers) {
  const value = headers?.location;
  if (Array.isArray(value)) return value[0] || "";
  return value || "";
}

function defaultTransport(url, { allowPrivate, timeoutMs }) {
  const host = bareHost(url.hostname);
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request({
      protocol: url.protocol,
      hostname: host,
      port: url.port || undefined,
      path: (url.pathname || "/") + url.search,
      method: "GET",
      headers: {
        "user-agent": "swarm-dashboard-health/1",
        accept: "*/*",
        host: url.host,
      },
      lookup: guardedLookup(allowPrivate),
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode || 0, headers: res.headers });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
    req.on("error", reject);
    req.end();
  });
}

export async function probeHealthUrl(rawUrl, {
  allowPrivate = false,
  timeoutMs = 4000,
  maxRedirects = 4,
  transport = null,
  resolveHost: resolve = resolveHost,
} = {}) {
  let current = String(rawUrl || "").trim();
  const seen = new Set();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!current || seen.has(current)) return blocked("invalid url");
    seen.add(current);
    let url;
    try { url = new URL(current); }
    catch { return blocked("invalid url"); }
    if (url.username || url.password) return blocked("credentials");
    if (url.protocol !== "http:" && url.protocol !== "https:") return blocked("unsupported protocol");
    if (!allowPrivate) {
      const named = classifyHealthHostname(url.hostname);
      if (named) return blocked(named);
      let addresses = [];
      try { addresses = await resolve(url.hostname); }
      catch (err) {
        return { blocked: false, ok: false, status: 0, error: String(err?.code === "ENOTFOUND" ? "unreachable" : (err?.message || "unreachable")).slice(0, 140) };
      }
      if (!addresses.length) return { blocked: false, ok: false, status: 0, error: "unreachable" };
      for (const address of addresses) {
        const why = classifyHealthAddress(address);
        if (why) return blocked(why);
      }
    }
    let res;
    try {
      res = await (transport || defaultTransport)(url, { allowPrivate, timeoutMs });
    } catch (err) {
      if (err && err.code === "SSRF_BLOCKED") return blocked(String(err.message || "restricted").replace(/^blocked:\s*/, "") || "restricted");
      if (err && (err.code === "TIMEOUT" || err.name === "TimeoutError")) {
        return { blocked: false, ok: false, status: 0, error: "timeout" };
      }
      return { blocked: false, ok: false, status: 0, error: String(err?.message || "unreachable").slice(0, 140) };
    }
    const statusCode = Number(res?.statusCode || 0);
    const location = locationOf(res?.headers);
    if (statusCode >= 300 && statusCode < 400 && location) {
      if (hop === maxRedirects) return { blocked: false, ok: false, status: statusCode, error: "HTTP " + statusCode };
      try { current = new URL(location, url).toString(); }
      catch { return blocked("invalid redirect"); }
      continue;
    }
    const ok = statusCode >= 200 && statusCode < 300;
    return { blocked: false, ok, status: statusCode, error: ok ? null : ("HTTP " + statusCode) };
  }
  return { blocked: false, ok: false, status: 0, error: "HTTP redirect limit" };
}
