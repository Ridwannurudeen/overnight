import { respond } from "~~/services/overnight/guard";
import { liveLane } from "~~/services/overnight/live";

export const dynamic = "force-dynamic";
export const GET = () => respond(async () => liveLane().challenge());
