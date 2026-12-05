import { z } from "zod/v4";
import { ApiError, parseBody, readJson, signed } from "~~/services/overnight/guard";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  signed(request, async () => {
    const { requestId } = parseBody(
      z.strictObject({
        requestId: z
          .string()
          .regex(/^[1-9]\d{0,77}$/)
          .refine(v => BigInt(v) < 2n ** 256n),
      }),
      await readJson(request),
    );
    return async context => {
      const [{ runDeps }, { approveAndResume }, { MarketExecutionError }] = await Promise.all([
        import("~~/services/overnight/operator"),
        import("~~/services/overnight/run"),
        import("~~/services/overnight/ledger"),
      ]);
      const r = await approveAndResume(BigInt(requestId), runDeps(context())).catch((error: unknown) => {
        if (error instanceof MarketExecutionError && error.message === "PendingRequestUnsafe")
          throw new ApiError(409, "The current policy declined to proceed. The request remains pending.");
        if (error instanceof ApiError) throw error;
        throw new ApiError(502, "Approval and fill could not be confirmed. Check the pending request before retrying.");
      });
      return {
        transactionIds: r.transactionIds,
        failedTransactionIds: r.failedTransactionIds ?? [],
        requestId: r.pendingRequestId?.toString() ?? null,
      };
    };
  });
