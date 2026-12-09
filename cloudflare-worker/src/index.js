const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const DEFAULT_CACHE_TTL = 30 * 24 * 60 * 60; // 30 days
const MAX_REDIRECTS = 3;
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const REFERER_RULES = [
  { match: /(?:jm.*comic|18comic)/i, referer: "https://18comic.vip/" },
];

const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "etag",
  "last-modified",
  "accept-ranges",
];

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function extractTargetUrlParam(reqUrl) {
  const search = reqUrl.search;
  if (search.startsWith("?url=")) {
    const raw = search.slice(5);
    if (/^https?%3a%2f%2f/i.test(raw)) {
      return reqUrl.searchParams.get("url") || "";
    }
    return raw;
  }
  return reqUrl.searchParams.get("url") || "";
}

export function isPrivateOrReservedHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 literal
  if (host.startsWith("[") && host.endsWith("]")) {
    const ip6 = host.slice(1, -1);
    return (
      ip6 === "::" ||
      ip6 === "::1" ||
      ip6.startsWith("::ffff:") ||
      /^f[cd][0-9a-f]{2}:/i.test(ip6) ||
      /^fe[89ab][0-9a-f]:/i.test(ip6)
    );
  }

  // IPv4 literal (WHATWG URL already normalizes decimal/octal/hex IPv4 to dotted-quad)
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // Link-local / Cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // Multicast / Reserved
  }

  return false;
}

export function isHostInAllowlist(hostname, allowedHostsRaw) {
  if (!allowedHostsRaw || !allowedHostsRaw.trim()) return true;
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  const allowed = allowedHostsRaw
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, ""))
    .filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function validateTargetUrl(rawUrl, allowedHostsRaw = "") {
  if (!rawUrl) return { ok: false, status: 400, message: "missing url" };

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, message: "invalid url" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, status: 403, message: "unsupported protocol" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 403, message: "forbidden url credentials" };
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    return { ok: false, status: 403, message: "forbidden port" };
  }
  if (isPrivateOrReservedHost(parsed.hostname)) {
    return { ok: false, status: 403, message: "forbidden host" };
  }
  if (!isHostInAllowlist(parsed.hostname, allowedHostsRaw)) {
    return { ok: false, status: 403, message: "host not in allowlist" };
  }
  if (!IMAGE_EXT_RE.test(parsed.pathname)) {
    return { ok: false, status: 403, message: "only image allowed" };
  }

  return { ok: true, url: parsed };
}

export function buildUpstreamHeaders(targetUrl) {
  const rule = REFERER_RULES.find((r) => r.match.test(targetUrl.hostname));
  const referer = rule ? rule.referer : `${targetUrl.origin}/`;

  return new Headers({
    "User-Agent": DEFAULT_UA,
    Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    Referer: referer,
  });
}

async function fetchWithSafeRedirects(initialUrl, method, allowedHostsRaw, fetchImpl = fetch) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(currentUrl.toString(), {
      method,
      headers: buildUpstreamHeaders(currentUrl),
      redirect: "manual",
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { response: res };
      await res.body?.cancel();
      if (hop === MAX_REDIRECTS) {
        return { error: new Response("too many redirects", { status: 502 }) };
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return { error: new Response("invalid redirect location", { status: 502 }) };
      }
      const check = validateTargetUrl(nextUrl.toString(), allowedHostsRaw);
      if (!check.ok) {
        return {
          error: new Response(`blocked redirect: ${check.message}`, { status: 403 }),
        };
      }
      currentUrl = check.url;
      continue;
    }

    return { response: res };
  }
}

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);

    if (reqUrl.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    // Path auth: /<TOKEN>/?url=... or /<TOKEN>?url=...
    if (!env.AUTH_TOKEN) {
      return new Response("AUTH_TOKEN not configured", { status: 500 });
    }
    const pathMatch = reqUrl.pathname.match(/^\/([^/]+)\/?$/);
    if (!pathMatch || !timingSafeEqual(pathMatch[1], env.AUTH_TOKEN)) {
      return new Response("forbidden", { status: 403 });
    }

    const rawTarget = extractTargetUrlParam(reqUrl);
    const validation = validateTargetUrl(rawTarget, env.ALLOWED_HOSTS || "");
    if (!validation.ok) {
      return new Response(validation.message, { status: validation.status });
    }
    const targetUrl = validation.url;

    const cacheTtl = Number.parseInt(env.CACHE_TTL || "", 10) || DEFAULT_CACHE_TTL;
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(
      `${reqUrl.origin}/__img_cache__?url=${encodeURIComponent(targetUrl.toString())}`,
      { method: "GET" }
    );

    // Edge cache lookup (note: caches.default only takes effect on a Custom Domain)
    if (cache) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set("X-Cache-Status", "HIT");
        const etag = hitHeaders.get("etag");
        if (etag && request.headers.get("if-none-match") === etag) {
          cached.body?.cancel().catch(() => {});
          return new Response(null, { status: 304, headers: hitHeaders });
        }
        if (request.method === "HEAD") {
          cached.body?.cancel().catch(() => {});
          return new Response(null, { status: cached.status, headers: hitHeaders });
        }
        return new Response(cached.body, {
          status: cached.status,
          headers: hitHeaders,
        });
      }
    }

    let upstream;
    try {
      const result = await fetchWithSafeRedirects(
        targetUrl,
        request.method,
        env.ALLOWED_HOSTS || ""
      );
      if (result.error) return result.error;
      upstream = result.response;
    } catch {
      return new Response("upstream fetch failed", {
        status: 502,
        headers: { "Cache-Control": "no-store" },
      });
    }

    // Do not cache upstream errors (including Cloudflare 403/503 challenges)
    if (upstream.status !== 200) {
      await upstream.body?.cancel();
      return new Response(
        request.method === "HEAD" ? null : `upstream returned ${upstream.status}`,
        {
          status: upstream.status,
          headers: {
            "Cache-Control": "no-store",
            "X-Cache-Status": "BYPASS",
            "X-Upstream-Status": String(upstream.status),
          },
        }
      );
    }

    // Reject non-image 200 responses (e.g., HTML error/challenge pages) and empty payloads
    const contentType = upstream.headers.get("content-type") || "";
    const contentLength = upstream.headers.get("content-length");
    if (!/^image\//i.test(contentType)) {
      await upstream.body?.cancel();
      return new Response("upstream did not return an image", {
        status: 502,
        headers: {
          "Cache-Control": "no-store",
          "X-Proxy-Error": "non-image-response",
          "X-Upstream-Content-Type": contentType || "missing",
        },
      });
    }
    if (contentLength !== null && Number(contentLength) < 16) {
      await upstream.body?.cancel();
      return new Response("upstream returned invalid empty image", {
        status: 502,
        headers: {
          "Cache-Control": "no-store",
          "X-Proxy-Error": "invalid-content-length",
        },
      });
    }

    const outHeaders = new Headers();
    for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) outHeaders.set(name, value);
    }
    outHeaders.set("Cache-Control", `public, max-age=${cacheTtl}`);
    outHeaders.set("X-Content-Type-Options", "nosniff");
    outHeaders.set(
      "Content-Security-Policy",
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline';"
    );
    outHeaders.set("Access-Control-Allow-Origin", "*");
    outHeaders.set("X-Cache-Status", "MISS");

    const response = new Response(
      request.method === "HEAD" ? null : upstream.body,
      { status: 200, headers: outHeaders }
    );

    if (cache && request.method === "GET") {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return response;
  },
};
