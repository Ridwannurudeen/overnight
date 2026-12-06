import { parseBody, readJson, respond } from "~~/services/overnight/guard";
import { claimBody, liveLane, requireWorker } from "~~/services/overnight/live";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  respond(async () => {
    requireWorker(request);
    parseBody(claimBody, await readJson(request));
    return liveLane().claim();
  });
