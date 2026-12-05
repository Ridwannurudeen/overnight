import type { HcsTransport } from "./audit";

export function fakeHcs() {
  const rows: { sequence_number: number; consensus_timestamp: string; topic_id: string; message: string }[] = [];
  const confirmed = new Map<string, { topicId: string; sequence?: number }>();
  let n = 0,
    now = 1000,
    down = false,
    lose = false,
    hidden = false;
  const port: HcsTransport = {
    now: () => now,
    newId: () => "0.0.2@" + now + "." + String(++n).padStart(9, "0"),
    async lookup(id) {
      return hidden ? null : (confirmed.get(id) ?? null);
    },
    async send(id, topicId, bytes) {
      if (down) throw Error("HCS unavailable");
      const result = topicId ? { topicId, sequence: rows.length + 1 } : { topicId: "0.0.77" };
      if (topicId)
        rows.push({
          topic_id: topicId,
          sequence_number: rows.length + 1,
          consensus_timestamp: now + "." + String(rows.length + 1).padStart(9, "0"),
          message: Buffer.from(bytes!).toString("base64"),
        });
      confirmed.set(id, result);
      if (lose) {
        lose = false;
        throw Error("Acknowledgment lost");
      }
      return result;
    },
  };
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    const lt = Number(url.searchParams.get("sequencenumber")?.replace("lt:", "") ?? Infinity);
    const page = rows
      .filter(r => r.sequence_number < lt)
      .reverse()
      .slice(0, Number(url.searchParams.get("limit") ?? 25));
    return Response.json({ messages: page, links: { next: null } });
  };
  return {
    port,
    rows,
    fetcher,
    down: (v: boolean) => {
      down = v;
    },
    lose: () => {
      lose = true;
    },
    hide: (v: boolean) => {
      hidden = v;
    },
    advance: () => {
      now += 200;
    },
  };
}
