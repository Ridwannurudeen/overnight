import { respond } from "~~/services/overnight/guard";
import { dashboard } from "~~/services/overnight/public-runtime";

export const dynamic = "force-dynamic";
export const GET = () => respond(() => dashboard.state());
