import type { Context } from "hono";
import type { Child } from "hono/jsx";
import type { User } from "../forum/types.js";
import type { T } from "../lib/i18n.js";
import type { Labels } from "../forum/l10n.js";

export type AppEnv = {
  Variables: {
    user: User | null;
    csrf: string;
    t: T;
    locale: string;
    /** board texts (forum names, title, …) in the request language */
    lx: Labels;
    render: (title: string, body: Child, opts?: { status?: number; noindex?: boolean; layout?: "app" | "plain"; description?: string; canonical?: string }) => Response | Promise<Response>;
    ip: string;
  };
};
export type C = Context<AppEnv>;
