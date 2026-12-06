import { clientAddress, parseBody, readJson, respond } from "~~/services/overnight/guard";
import { liveLane, requestBody } from "~~/services/overnight/live";

export const dynamic = "force-dynamic";
export const POST = (request: Request) =>
  respond(async () => liveLane().request(clientAddress(request), parseBody(requestBody, await readJson(request))));
