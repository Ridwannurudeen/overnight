import { ApiError, requireAdmin, respond } from "~~/services/overnight/guard";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return respond(async () => {
    requireAdmin(request);
    throw new ApiError(409, "Initialize or resume this desk with the protected gate CLI.");
  });
}
