import { type NextRequest, NextResponse } from "next/server";
import { fromLoopback } from "~~/services/overnight/loopback";

// Every mutating API route signs with the operator key. A page open in any other tab can
// POST to this server: the same-origin policy hides the response, not the side effect. So
// refuse anything that is not this app talking to itself.
//
// Reads are left open — none of them sign, and leaving them reachable keeps `curl` useful
// against a running desk.
const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

// The owner's live worker runs on this host and calls only /api/live/worker/* over loopback, with a
// bearer token and no browser headers. Those routes check loopback and the token again themselves.
async function loopbackWorker(request: NextRequest) {
  const expected = process.env.OVERNIGHT_LIVE_WORKER_TOKEN?.trim();
  const supplied = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!request.nextUrl.pathname.startsWith("/api/live/worker/") || !fromLoopback(request.headers)) return false;
  if (!expected || expected.length < 32 || !supplied) return false;
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(supplied), digest(expected)]);
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

export async function middleware(request: NextRequest) {
  if (READ_ONLY.has(request.method)) return NextResponse.next();

  const site = request.headers.get("sec-fetch-site");
  if (site === "same-origin") return NextResponse.next();
  if (await loopbackWorker(request)) return NextResponse.next();

  // A browser too old to send Sec-Fetch-Site still sends Origin on a cross-origin write.
  if (site === null) {
    const host = request.headers.get("host");
    const origin = request.headers.get("origin");
    if (host !== null && origin === `${request.nextUrl.protocol}//${host}`) return NextResponse.next();
  }

  return NextResponse.json({ error: "Refused: this route accepts same-origin requests only." }, { status: 403 });
}

export const config = { matcher: "/api/:path*" };
