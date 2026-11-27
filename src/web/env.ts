import type { Context } from "hono";
import type { Child } from "hono/jsx";
import type { User } from "../forum/types.js";
import type { T } from "../lib/i18n.js";

export type AppEnv = {
  Variables: {
    user: User | null;
    csrf: string;
    t: T;
    locale: string;
    render: (title: string, body: Child, opts?: { status?: number; noindex?: boolean; layout?: "app" | "plain" }) => Response | Promise<Response>;
    ip: string;
  };
};
export type C = Context<AppEnv>;
