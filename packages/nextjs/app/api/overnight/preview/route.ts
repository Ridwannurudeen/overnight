import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod/v4";
import { assessAnnouncement } from "~~/services/overnight/assess";
import { ApiError, clientAddress, parseBody, previewGuard, readJson, respond } from "~~/services/overnight/guard";
import { dashboard } from "~~/services/overnight/public-runtime";

export const dynamic = "force-dynamic";
export function POST(request: Request) {
  return respond(async () => {
    const guard = previewGuard();
    guard.admit(clientAddress(request));
    const data = parseBody(
      z.strictObject({ lender: z.string().min(1).max(512), announcement: z.string().min(1).max(2000) }),
      await readJson(request),
    );
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new ApiError(503, "The announcement model is not configured.");
    return dashboard.preview(data.lender, data.announcement, guard, (text, now) =>
      assessAnnouncement(text, now, new Anthropic({ apiKey, maxRetries: 0, logLevel: "off" })),
    );
  });
}
