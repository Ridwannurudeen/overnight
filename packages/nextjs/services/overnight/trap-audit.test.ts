import { createAudit } from "./audit";
import { digest, evidenceJson } from "./audit-wire";
import { fakeHcs } from "./fakeAudit";
import assert from "node:assert/strict";
import { test } from "node:test";

test("terminal HCS proof rereads acknowledged physical messages without draining or resending", async () => {
  const hcs = fakeHcs();
  let strictReads = 0;
  const audit = createAudit({
    transport: {
      ...hcs.port,
      lookup: async (...args) => {
        if (args[4]) strictReads++;
        return hcs.port.lookup(...args);
      },
    },
    fetcher: hcs.fetcher,
  });
  const evidence = { runId: "proof-run" };
  await audit.write(
    {
      v: 1,
      at: "2026-12-06T00:00:00.000Z",
      actor: "agent",
      event: "execution",
      action: "proof",
      reason: "verified",
      verdicts: [],
      inputs: { cash: "100", due: "0", price8: "1000", freeBills: "1", loanId: null },
      tx: [],
      sha256: digest(evidenceJson(evidence)),
    },
    evidence,
    "proof-run/terminal",
  );
  await audit.verifyReadback("proof-run");
  assert.equal(strictReads, 2);
  const sent = hcs.rows.length;
  hcs.hide(true);
  await assert.rejects(audit.verifyReadback("proof-run"), /physical|readback|receipt/);
  assert.equal(hcs.rows.length, sent);
  assert(audit.evidence("proof-run").every(row => row.status === "success"));
});
