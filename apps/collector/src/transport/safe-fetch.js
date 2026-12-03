import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const MAX_FETCH_RESPONSE_BYTES = 6 * 1024 * 1024;
export const MAX_FETCH_REDIRECTS = 5;

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "com.hk",
  "com.tw",
  "com.sg",
  "com.au",
  "net.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "com.my",
  "com.vn",
  "co.kr"
]);

const STOREFRONT_SUBDOMAIN_RE =
  /^(?:www|my|billing|store|client|clients|portal|app|console|account|buy|cloud)\./i;

function stripHostBrackets(hostname) {
  return String(hostname ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "")
    .replace(/\.+$/, "");
}

function isPrivateOrReservedIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && octets[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && octets[2] === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && octets[2] === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && octets[2] === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Words(host) {
  if (!host || typeof host !== "string") return null;
  let normalized = host.toLowerCase();

  // Convert embedded dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4Part = normalized.slice(lastColon + 1);
    const octets = v4Part.split(".").map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }

  const words = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function extractMappedIpv4FromIpv6(host) {
  const words = parseIpv6Words(host);
  if (!words) return null;
  // IPv4-mapped IPv6 address: ::ffff:0:0/96
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  ) {
    const hi = words[6];
    const lo = words[7];
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isPrivateOrReservedIpv6(host) {
  const words = parseIpv6Words(host);
  if (!words) return true;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words;

  // ::ffff:0:0/96 IPv4-mapped IPv6 -> apply full IPv4 private/reserved filter
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    const mappedV4 = `${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`;
    return isPrivateOrReservedIpv4(mappedV4);
  }

  // ::/96 (covers ::/128 unspecified, ::1/128 loopback, deprecated IPv4-compatible)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return true;
  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) return true;
  // 64:ff9b::/96 (NAT64 Well-Known Prefix, RFC 6052)
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return true;
  // 64:ff9b:1::/48 (NAT64 Local-Use Prefix, RFC 8215)
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0x0001) return true;
  // 100::/64 (Discard-Only, RFC 6666) & 100:0:0:1::/64 (Dummy IPv6 Prefix, RFC 9780)
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && (w3 === 0 || w3 === 1)) return true;
  // 2001::/23 (IETF Protocol Assignments: Teredo 2001:0::/32, Benchmarking 2001:2::/48,
  // AMT 2001:3::/32, AS112 2001:4:112::/48, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28, etc.)
  if (w0 === 0x2001 && (w1 & 0xfe00) === 0x0000) return true;
  // 2001:db8::/32 (Documentation, RFC 3849)
  if (w0 === 0x2001 && w1 === 0x0db8) return true;
  // 2002::/16 (6to4, RFC 3056)
  if (w0 === 0x2002) return true;
  // 3fff::/20 (Documentation, RFC 9637)
  if (w0 === 0x3fff && (w1 & 0xf000) === 0x0000) return true;
  // 5f00::/16 (SRv6 SIDs, RFC 9602)
  if (w0 === 0x5f00) return true;
  // fc00::/7 (Unique-Local ULA, RFC 4193)
  if ((w0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local Unicast, RFC 4291)
  if ((w0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Deprecated Site-Local, RFC 3879)
  if ((w0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast, RFC 4291)
  if ((w0 & 0xff00) === 0xff00) return true;
  // Reject all remaining non-Global-Unicast space outside 2000::/3
  if ((w0 & 0xe000) !== 0x2000) return true;

  return false;
}

export function isLoopbackHost(hostname) {
  const host = stripHostBrackets(hostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host) === 4 && host.startsWith("127.")) return true;
  if (isIP(host) === 6) {
    const words = parseIpv6Words(host);
    if (
      words &&
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 1
    ) {
      return true;
    }
    const mapped = extractMappedIpv4FromIpv6(host);
    if (mapped && mapped.startsWith("127.")) return true;
  }
  return false;
}

export function isPrivateOrInternalHost(hostname) {
  const host = stripHostBrackets(hostname);
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateOrReservedIpv4(host);
  if (ipVersion === 6) return isPrivateOrReservedIpv6(host);
  return false;
}

function baseDomainForHost(hostname) {
  const host = stripHostBrackets(hostname);
  if (!host || isIP(host) !== 0 || !host.includes(".")) return host;
  const stripped = host.replace(STOREFRONT_SUBDOMAIN_RE, "");
  if (stripped && stripped.includes(".") && !MULTI_PART_PUBLIC_SUFFIXES.has(stripped)) {
    return stripped;
  }
  return host;
}

function hostMatchesDomain(targetHost, allowedHost) {
  const target = stripHostBrackets(targetHost);
  const allowed = stripHostBrackets(allowedHost);
  if (!target || !allowed) return false;
  if (target === allowed) return true;
  if (isIP(target) !== 0 || isIP(allowed) !== 0) return false;
  const base = baseDomainForHost(allowed);
  if (!base || !base.includes(".") || MULTI_PART_PUBLIC_SUFFIXES.has(base)) {
    return target === allowed;
  }
  return target === base || target.endsWith(`.${base}`);
}

/**
 * Validates an HTTP(S) URL for outbound fetch / manual redirect hops.
 * Rejects non-HTTP(S) schemes, embedded credentials, private/loopback/link-local
 * hosts (unless the initial configured URL itself was loopback for local tests),
 * and off-provider redirect destinations.
 */
export function validateSafeFetchUrl(
  rawUrl,
  { baseUrl, initialUrl, source = null, allowLoopback = false } = {}
) {
  let target;
  try {
    target = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
  } catch {
    throw new Error(`Invalid HTTP URL: ${String(rawUrl)}`);
  }

  if (!["http:", "https:"].includes(target.protocol)) {
    throw new Error(`Disallowed URL protocol for fetch: ${target.protocol}`);
  }
  if (target.username || target.password) {
    throw new Error("Fetch URL must not contain embedded credentials");
  }

  const targetHost = stripHostBrackets(target.hostname);
  const initialParsed = initialUrl ? new URL(initialUrl) : null;
  const sourceParsed = (() => {
    if (!source?.url) return null;
    try {
      return new URL(source.url);
    } catch {
      return null;
    }
  })();
  const initialHost = initialParsed ? stripHostBrackets(initialParsed.hostname) : targetHost;
  const initialIsLoopback = Boolean(allowLoopback && isLoopbackHost(initialHost));

  const enforceHttpsOrigin =
    source?.strictHttpsOrigin === true ||
    source?.adapter === "public_catalog" ||
    ["vmiss", "blossomhost", "hkcloudx", "pqs"].includes(source?.catalogFormat);
  if (
    enforceHttpsOrigin &&
    !initialIsLoopback &&
    (initialParsed?.protocol === "https:" || (!initialParsed && sourceParsed?.protocol === "https:")) &&
    target.protocol !== "https:"
  ) {
    throw new Error(`Refused insecure protocol downgrade to ${target.protocol} for ${target.host}`);
  }

  if (isPrivateOrInternalHost(targetHost)) {
    if (!(initialIsLoopback && isLoopbackHost(targetHost) && targetHost === initialHost)) {
      throw new Error(`Blocked fetch to private or internal host: ${targetHost}`);
    }
  }

  if (initialUrl) {
    const allowedOrigins = Array.isArray(source?.allowedOrigins) ? source.allowedOrigins : [];
    const configuredHosts = [initialHost];
    for (const candidateUrl of [
      source?.url,
      source?.website,
      ...(Array.isArray(source?.fallbackUrls) ? source.fallbackUrls : [])
    ]) {
      if (!candidateUrl) continue;
      try {
        configuredHosts.push(stripHostBrackets(new URL(candidateUrl).hostname));
      } catch {
        // ignore invalid optional metadata URL
      }
    }

    const originAllowed = allowedOrigins.includes(target.origin);
    const hostAllowed = configuredHosts.some((host) => hostMatchesDomain(targetHost, host));
    if (!originAllowed && !hostAllowed) {
      throw new Error(`Redirect outside approved provider host: ${target.origin}`);
    }
  }

  return target.href;
}

export function isNativeNodeFetch(fn) {
  if (typeof fn !== "function") return false;
  const src = Function.prototype.toString.call(fn);
  return (
    /^function fetch\b/.test(src) &&
    (src.includes("[native code]") || src.includes("internal/deps/undici/undici"))
  );
}

/**
 * Performs fail-closed URL + DNS-resolution SSRF validation before an outbound
 * request or redirect hop. Unconditionally rejects any hostname whose DNS
 * resolution includes a private, loopback, link-local, or reserved IP (including
 * RFC 2544 198.18.0.0/15, with zero TUN carve-outs) and fails closed on ALL DNS
 * errors (`ESERVFAIL`, `ETIMEOUT`, `EREFUSED`, `EAI_AGAIN`, `ENOTFOUND`, empty
 * responses) unless explicit test-only `allowUnresolvedForMockFetch: true` is
 * passed (which only permits `ENOTFOUND`).
 */
export async function validateSafeFetchDestination(
  rawUrl,
  {
    baseUrl,
    initialUrl,
    source = null,
    allowLoopback = false,
    lookupImpl = dnsLookup,
    allowUnresolvedForMockFetch = false,
    ipFamily = null
  } = {}
) {
  const href = validateSafeFetchUrl(rawUrl, { baseUrl, initialUrl, source, allowLoopback });
  const target = new URL(href);
  const targetHost = stripHostBrackets(target.hostname);
  const initialHost = initialUrl ? stripHostBrackets(new URL(initialUrl).hostname) : targetHost;
  const initialIsLoopback = Boolean(allowLoopback && isLoopbackHost(initialHost));
  const requiredFamily = ipFamily === 4 || ipFamily === 6 ? ipFamily : null;

  if (isIP(targetHost) !== 0) {
    if (requiredFamily && isIP(targetHost) !== requiredFamily) {
      throw new Error(`DNS validation found no IPv${requiredFamily} address for ${targetHost}`);
    }
    return href;
  }
  if (initialIsLoopback && isLoopbackHost(targetHost) && targetHost === initialHost) {
    return href;
  }

  let addresses = [];
  try {
    const lookedUp = await lookupImpl(targetHost, { all: true, verbatim: true });
    addresses = Array.isArray(lookedUp) ? lookedUp : lookedUp ? [lookedUp] : [];
  } catch (err) {
    if (allowUnresolvedForMockFetch === true && err?.code === "ENOTFOUND") {
      return href;
    }
    const dnsError = new Error(
      `DNS validation failed for ${targetHost}: ${err?.message || String(err)}`,
      { cause: err }
    );
    if (err?.code) dnsError.code = err.code;
    dnsError.hostname = targetHost;
    throw dnsError;
  }

  let validCount = 0;
  let matchingFamilyCount = 0;
  for (const entry of addresses) {
    const ip = stripHostBrackets(typeof entry === "string" ? entry : entry?.address);
    if (!ip) continue;
    if (isPrivateOrInternalHost(ip)) {
      throw new Error(
        `Blocked DNS resolution to private or internal IP (${targetHost} -> ${ip})`
      );
    }
    const family =
      typeof entry === "object" && Number.isInteger(entry?.family) ? entry.family : isIP(ip);
    validCount += 1;
    if (!requiredFamily || family === requiredFamily) {
      matchingFamilyCount += 1;
    }
  }

  if (validCount === 0) {
    throw new Error(`DNS validation returned no valid addresses for ${targetHost}`);
  }
  if (requiredFamily && matchingFamilyCount === 0) {
    throw new Error(`DNS validation found no IPv${requiredFamily} address for ${targetHost}`);
  }

  return href;
}

/**
 * Returns a Node `net.connect` / `tls.connect` / `http2.connect`-compatible
 * `lookup` callback that enforces the exact same fail-closed private/reserved IP
 * policy at socket-connection time.
 */
export function createSafeDnsLookup({
  allowLoopback = false,
  initialHost = null,
  lookupImpl = dnsLookup,
  ipFamily = null
} = {}) {
  const normalizedInitial = initialHost ? stripHostBrackets(initialHost) : null;
  const initialIsLoopback = Boolean(
    allowLoopback && normalizedInitial && isLoopbackHost(normalizedInitial)
  );
  const pinnedFamily = ipFamily === 4 || ipFamily === 6 ? ipFamily : null;
  return (hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" ? {} : options || {};
    const targetHost = stripHostBrackets(hostname);
    lookupImpl(hostname, { all: true, verbatim: true })
      .then((lookedUp) => {
        const entries = Array.isArray(lookedUp) ? lookedUp : lookedUp ? [lookedUp] : [];
        const valid = [];
        for (const entry of entries) {
          const addr = stripHostBrackets(typeof entry === "string" ? entry : entry?.address);
          const family =
            typeof entry === "object" && Number.isInteger(entry?.family)
              ? entry.family
              : isIP(addr);
          if (!addr || (family !== 4 && family !== 6)) continue;
          if (
            isPrivateOrInternalHost(addr) &&
            !(initialIsLoopback && isLoopbackHost(addr) && targetHost === normalizedInitial)
          ) {
            throw new Error(
              `Blocked DNS resolution to private or internal IP (${targetHost} -> ${addr})`
            );
          }
          valid.push({ address: addr, family });
        }
        if (valid.length === 0) {
          throw new Error(`DNS validation returned no valid addresses for ${targetHost}`);
        }
        const effectiveFamily =
          pinnedFamily ?? (opts.family === 4 || opts.family === 6 ? opts.family : null);
        const filtered = effectiveFamily
          ? valid.filter((item) => item.family === effectiveFamily)
          : valid;
        if (filtered.length === 0) {
          throw new Error(`DNS validation found no IPv${effectiveFamily} address for ${targetHost}`);
        }
        if (opts.all) {
          cb(null, filtered);
        } else {
          cb(null, filtered[0].address, filtered[0].family);
        }
      })
      .catch((err) => cb(err));
  };
}

/**
 * Performs an HTTP/1.1 or HTTPS request using Node's native `http.request` / `https.request`
 * with `createSafeDnsLookup` bound directly to the socket connection (`agent: false`) so DNS
 * rebinding between preflight and socket connect can NEVER dial a private, loopback, link-local,
 * or reserved IP address. Streams and decompresses responses with a strict byte ceiling and
 * returns a standard Web `Response` object (`redirect: "manual"` semantics).
 */
export function fetchSafeHttp(
  input,
  {
    method = "GET",
    headers = {},
    body = undefined,
    signal = undefined,
    initialUrl = undefined,
    source = null,
    allowLoopback = false,
    lookupImpl = dnsLookup,
    ipFamily = null,
    maxBytes = MAX_FETCH_RESPONSE_BYTES
  } = {}
) {
  signal?.throwIfAborted();
  const href = validateSafeFetchUrl(input, { initialUrl, source, allowLoopback });
  const url = new URL(href);
  const secure = url.protocol === "https:";
  const initialHost = initialUrl ? new URL(initialUrl).hostname : url.hostname;
  const pinnedFamily = ipFamily === 4 || ipFamily === 6 ? ipFamily : null;
  const safeLookup = createSafeDnsLookup({
    allowLoopback,
    initialHost,
    lookupImpl,
    ipFamily: pinnedFamily
  });

  const normalizedHeaders = {};
  const appendHeaderEntry = (key, value) => {
    if (value === undefined || value === null) return;
    normalizedHeaders[String(key).toLowerCase()] = String(value);
  };
  if (headers instanceof Headers) {
    for (const [k, v] of headers.entries()) appendHeaderEntry(k, v);
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) appendHeaderEntry(k, v);
  } else if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) appendHeaderEntry(k, v);
  }
  if (!("accept-encoding" in normalizedHeaders)) {
    normalizedHeaders["accept-encoding"] = "gzip, deflate, br";
  }

  let bodyBuf = null;
  if (body !== undefined && body !== null) {
    if (body instanceof URLSearchParams) {
      bodyBuf = Buffer.from(body.toString(), "utf8");
      if (!("content-type" in normalizedHeaders)) {
        normalizedHeaders["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
      }
    } else if (typeof body === "string") {
      bodyBuf = Buffer.from(body, "utf8");
    } else if (Buffer.isBuffer(body)) {
      bodyBuf = body;
    } else if (ArrayBuffer.isView(body)) {
      bodyBuf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    } else if (body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(body);
    } else {
      bodyBuf = Buffer.from(String(body), "utf8");
    }
    if (!("content-length" in normalizedHeaders)) {
      normalizedHeaders["content-length"] = String(bodyBuf.byteLength);
    }
  }

  return new Promise((resolve, reject) => {
    let req = null;
    let incoming = null;
    let decoder = null;
    let settled = false;
    let decodedBytes = 0;
    let rawBytes = 0;
    const chunks = [];
    const upperMethod = String(method || "GET").toUpperCase();

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        decoder?.destroy();
        incoming?.destroy();
        req?.destroy();
        reject(error);
      } else {
        resolve(result);
      }
    };

    const onAbort = () => {
      finish(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };

    const buildResponseHeaders = (rawHeaders, stripDecodedHeaders) => {
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(rawHeaders || {})) {
        if (v === undefined) continue;
        if (stripDecodedHeaders && (k === "content-encoding" || k === "content-length")) {
          continue;
        }
        if (Array.isArray(v)) {
          for (const item of v) responseHeaders.append(k, String(item));
        } else {
          responseHeaders.append(k, String(v));
        }
      }
      return responseHeaders;
    };

    try {
      signal?.throwIfAborted();
      req = (secure ? httpsRequest : httpRequest)(url, {
        method: upperMethod,
        headers: normalizedHeaders,
        agent: false,
        lookup: safeLookup,
        ...(pinnedFamily ? { family: pinnedFamily } : {})
      });
      req.on("error", (err) => finish(err));
      req.on("upgrade", (res, socket) => {
        socket?.destroy();
        finish(
          new Error(
            `Unsupported HTTP ${Number(res?.statusCode || 101)} protocol upgrade response`
          )
        );
      });
      req.on("response", (res) => {
        incoming = res;
        const status = Number(res.statusCode || 0);
        if (status < 200 || status > 599) {
          return finish(new Error(`Unsupported HTTP ${status || "unknown"} response status`));
        }
        // RFC 9110 §8.6 & Fetch spec: HEAD and 204/205/304 responses carry no message body even when
        // Content-Length declares a representation size exceeding maxBytes; resolve immediately
        // instead of waiting on llhttp framing (e.g. 205 with non-zero Content-Length).
        const nullBodyStatus = upperMethod === "HEAD" || [204, 205, 304].includes(status);
        if (nullBodyStatus) {
          try {
            const response = new Response(null, {
              status,
              statusText: res.statusMessage || "",
              headers: buildResponseHeaders(res.headers, false)
            });
            Object.defineProperty(response, "url", { value: url.href });
            finish(null, response);
            res.destroy();
            req.destroy();
            return;
          } catch (buildErr) {
            return finish(buildErr);
          }
        }

        const encodingRaw = String(res.headers["content-encoding"] || "").trim().toLowerCase();
        const encoding = encodingRaw === "x-gzip" ? "gzip" : encodingRaw;
        const declaredLength = Number(res.headers["content-length"]);
        if (
          (!encoding || encoding === "identity") &&
          Number.isFinite(declaredLength) &&
          declaredLength > maxBytes
        ) {
          return finish(
            new Error(`HTTP response exceeds size limit (${declaredLength} > ${maxBytes} bytes)`)
          );
        }

        const isDecompressed = Boolean(encoding && encoding !== "identity");
        let stream = res;
        if (encoding === "gzip") {
          decoder = createGunzip({ maxOutputLength: maxBytes });
        } else if (encoding === "deflate") {
          decoder = createInflate({ maxOutputLength: maxBytes });
        } else if (encoding === "br") {
          decoder = createBrotliDecompress({ maxOutputLength: maxBytes });
        } else if (isDecompressed) {
          return finish(new Error(`Unsupported HTTP content encoding: ${encoding}`));
        }

        res.on("error", (err) => finish(err));
        res.on("aborted", () => finish(new Error("HTTP response interrupted")));
        if (decoder) {
          const maxWireBytes = Math.max(maxBytes * 2, 16 * 1024 * 1024);
          res.on("data", (chunk) => {
            rawBytes += chunk.length;
            if (rawBytes > maxWireBytes) {
              finish(new Error(`HTTP response exceeds size limit (> ${maxBytes} bytes)`));
            }
          });
          decoder.on("error", (err) => {
            if (err?.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength/i.test(String(err?.message))) {
              finish(new Error(`HTTP response exceeds size limit (> ${maxBytes} bytes)`));
            } else {
              finish(err);
            }
          });
          res.pipe(decoder);
          stream = decoder;
        }

        stream.on("data", (chunk) => {
          decodedBytes += chunk.length;
          if (decodedBytes > maxBytes) {
            return finish(new Error(`HTTP response exceeds size limit (> ${maxBytes} bytes)`));
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          if (settled) return;
          try {
            const response = new Response(Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage || "",
              headers: buildResponseHeaders(res.headers, isDecompressed)
            });
            Object.defineProperty(response, "url", { value: url.href });
            finish(null, response);
          } catch (buildErr) {
            finish(buildErr);
          }
        });
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        return onAbort();
      }
      if (bodyBuf) {
        req.end(bodyBuf);
      } else {
        req.end();
      }
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * Streams a fetch Response body as UTF-8 text while enforcing a strict decoded-byte
 * ceiling, canceling the underlying reader immediately upon overflow.
 */
export async function readResponseTextWithCap(response, maxBytes = MAX_FETCH_RESPONSE_BYTES) {
  // RFC 9110 §8.6: Bodyless responses (HEAD / 101 / 204 / 205 / 304, or Web Response with body === null)
  // transfer 0 body bytes even when Content-Length reflects a >maxBytes representation size.
  const status = Number(response?.status);
  if ([101, 204, 205, 304].includes(status) || response?.body === null) {
    return "";
  }
  const contentEncoding = response.headers?.get?.("content-encoding");
  const contentLength = Number(response.headers?.get?.("content-length"));
  if (!contentEncoding && Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP response exceeds size limit (${contentLength} > ${maxBytes} bytes)`);
  }

  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`HTTP response exceeds size limit (> ${maxBytes} bytes)`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let totalBytes = 0;
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`HTTP response exceeds size limit (> ${maxBytes} bytes)`);
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}
