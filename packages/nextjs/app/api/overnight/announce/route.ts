import { z } from "zod/v4";
import { parseBody, readJson, signed } from "~~/services/overnight/guard";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  signed(request, async () => {
    const data = parseBody(
      z.strictObject({
        lender: z.string().min(1).max(512),
        notice: z.string().refine(v => !!v.trim() && Buffer.byteLength(v, "utf8") <= 2000),
      }),
      await readJson(request),
    );
    return async context => {
      const { publishNotice } = await import("~~/services/overnight/operator");
      return publishNotice(context(), data.lender, data.notice);
    };
  });
