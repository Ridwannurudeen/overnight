import { parseBody, readJson, respond } from "~~/services/overnight/guard";
import { finishBody, liveLane, requireWorker } from "~~/services/overnight/live";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  respond(async () => {
    requireWorker(request);
    return liveLane().finish(parseBody(finishBody, await readJson(request)));
  });
