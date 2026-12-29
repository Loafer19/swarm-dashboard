// Response compression with the built-in zlib (no extra dependency).
// Buffers the response body, then gzips or brotli-compresses text-like payloads
// above a small threshold when the client accepts it. Already-encoded, tiny,
// and binary responses pass through untouched.
import zlib from "node:zlib";

const THRESHOLD = 1024;
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|x-javascript|xml|manifest\+json|wasm)|image\/svg\+xml)/i;

function pickEncoding(header) {
  const ae = String(header || "");
  if (/\bbr\b/.test(ae)) return "br";
  if (/\bgzip\b/.test(ae)) return "gzip";
  return null;
}

function compress(encoding, buf) {
  return new Promise((resolve, reject) => {
    if (encoding === "br") {
      zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, (err, out) => (err ? reject(err) : resolve(out)));
    } else {
      zlib.gzip(buf, { level: 6 }, (err, out) => (err ? reject(err) : resolve(out)));
    }
  });
}

export function compression() {
  return function compressionMiddleware(req, res, next) {
    const encoding = pickEncoding(req.headers["accept-encoding"]);
    if (!encoding || req.method === "HEAD") return next();

    const chunks = [];
    const origWrite = res.write;
    const origEnd = res.end;

    const toBuf = (chunk, enc) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? enc : "utf8"));

    res.write = function (chunk, enc, cb) {
      if (typeof enc === "function") cb = enc;
      if (chunk != null) chunks.push(toBuf(chunk, enc));
      if (typeof cb === "function") cb();
      return true;
    };

    res.end = function (chunk, enc, cb) {
      if (typeof chunk === "function") { cb = chunk; chunk = null; }
      else if (typeof enc === "function") { cb = enc; enc = undefined; }
      if (chunk != null) chunks.push(toBuf(chunk, enc));
      res.write = origWrite;
      res.end = origEnd;
      const buf = Buffer.concat(chunks);
      const type = String(res.getHeader("Content-Type") || "");
      const skip = res.getHeader("Content-Encoding")
        || buf.length < THRESHOLD
        || !COMPRESSIBLE.test(type)
        || res.statusCode === 204
        || res.statusCode === 304
        || /no-transform/.test(String(res.getHeader("Cache-Control") || ""));
      const vary = res.getHeader("Vary");
      if (!vary) res.setHeader("Vary", "Accept-Encoding");
      else if (!/accept-encoding/i.test(String(vary)) && vary !== "*") res.setHeader("Vary", vary + ", Accept-Encoding");
      if (skip) return origEnd.call(res, buf, cb);
      compress(encoding, buf).then((out) => {
        if (res.headersSent) return;
        res.setHeader("Content-Encoding", encoding);
        res.removeHeader("Content-Length");
        origEnd.call(res, out, cb);
      }).catch(() => {
        if (!res.headersSent) origEnd.call(res, buf, cb);
      });
      return res;
    };
    next();
  };
}
