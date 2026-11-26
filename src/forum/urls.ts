/** Canonical paths. Old PunBB/FluxBB URLs redirect here (web/legacy.ts). */
export const forumPath = (f: { id: number; slug: string }) => `/forum/${f.id}/${f.slug}`;
export const topicPath = (t: { id: number; slug: string }, page = 1) => `/topic/${t.id}/${t.slug}${page > 1 ? `?page=${page}` : ""}`;
export const postPath = (id: number) => `/post/${id}`;
export const userPath = (u: { id: number }) => `/user/${u.id}`;
