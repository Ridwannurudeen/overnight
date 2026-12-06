import { parseBody, readJson, respond } from "~~/services/overnight/guard";
import { liveLane, progressBody, requireWorker } from "~~/services/overnight/live";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  respond(async () => {
    requireWorker(request);
    return liveLane().progress(parseBody(progressBody, await readJson(request)));
  });
