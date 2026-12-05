import { z } from "zod/v4";
import { parseBody, readJson, signed } from "~~/services/overnight/guard";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  signed(request, async () => {
    const { actor } = parseBody(z.strictObject({ actor: z.enum(["agent", "bot"]) }), await readJson(request));
    return async context => {
      const [{ runDeps }, { tick }] = await Promise.all([
        import("~~/services/overnight/operator"),
        import("~~/services/overnight/run"),
      ]);
      const r = await tick(actor, runDeps(context()));
      return {
        status: r.status,
        action: r.decision.action.type,
        reason: r.decision.reason,
        transactionIds: r.transactionIds,
        failedTransactionIds: r.failedTransactionIds ?? [],
        requestId: r.pendingRequestId?.toString() ?? null,
      };
    };
  });
