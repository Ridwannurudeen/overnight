// Shared by the Edge middleware and the Node worker routes, so it must not import Node modules.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

// nginx sets X-Real-IP and overwrites X-Forwarded-For and Host on the public vhost. Next itself fills
// X-Forwarded-For with the socket address when it is absent, so only a loopback value is accepted.
export function fromLoopback(headers: Headers) {
  const forwarded = headers.get("x-forwarded-for"),
    host = headers.get("host") ?? "";
  if (headers.has("x-real-ip") || headers.has("forwarded")) return false;
  if (forwarded !== null && !LOOPBACK.has(forwarded.trim().toLowerCase())) return false;
  const name = (/^\[([^\]]+)\](?::\d{1,5})?$/.exec(host) ?? /^([^:[\]]+)(?::\d{1,5})?$/.exec(host))?.[1];
  return !!name && LOOPBACK.has(name.toLowerCase());
}
