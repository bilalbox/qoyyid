import { type Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { admin } from "./admin";
import { auth } from "./auth";
import { pollPendingBatches } from "./cron";
import { json } from "./http";
import {
	handleCreateAudioUpload,
	handleCreatePdfUpload,
	handleDeleteJob,
	handleGetDocument,
	handleGetDocx,
	handleGetJob,
	handleListJobs,
	handleRetryJob,
	handleStartJob,
} from "./jobs";
import type { Env } from "./types";
import type { Session, User } from "./users";
import { validateSessionToken } from "./users";

type Variables = { user: User; session: Session };

// No CORS needed: wrangler.toml serves the SvelteKit SPA build (./public) and
// this Hono API from the same Worker/origin via [assets] run_worker_first,
// matching the pattern used by /home/bilal/mycode/parse.
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// A browser navigation should land on a page, not on a JSON error body.
function isPageLoad(c: Context): boolean {
	return (
		c.req.method === "GET" &&
		!c.req.path.startsWith("/admin/api/") &&
		(c.req.header("accept") ?? "").includes("text/html")
	);
}

function unauthorized(c: Context): Response {
	return isPageLoad(c)
		? c.redirect("/login")
		: json({ error: "unauthorized" }, 401);
}

const requireAuth = createMiddleware<{ Bindings: Env; Variables: Variables }>(
	async (c, next) => {
		const sessionId =
			getCookie(c, "SESSION_ID") ||
			c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
		if (!sessionId) return unauthorized(c);
		const result = await validateSessionToken(c.env.DB, sessionId);
		if (!result) return unauthorized(c);
		c.set("user", result.user);
		c.set("session", result.session);
		return next();
	},
);

const requireAdmin = createMiddleware<{ Bindings: Env; Variables: Variables }>(
	async (c, next) => {
		const user = c.get("user");
		if (!user?.is_admin) {
			return isPageLoad(c)
				? c.redirect("/")
				: json({ error: "forbidden" }, 403);
		}
		return next();
	},
);

app.get("/health", (_c) => json({ ok: true }));

app.route("/", auth);

app.use("/jobs/*", requireAuth);
app.use("/me", requireAuth);
app.use("/me/*", requireAuth);
app.use("/admin/*", requireAuth, requireAdmin);
app.route("/", admin);

app.get("/me", (c) => {
	const {
		id,
		email,
		is_admin,
		quota_pages_limit,
		quota_pages_used,
		quota_minutes_limit,
		quota_minutes_used,
	} = c.get("user");
	return json({
		id,
		email,
		is_admin: Boolean(is_admin),
		quota_pages_limit,
		quota_pages_used,
		quota_minutes_limit,
		quota_minutes_used,
	});
});

app.post("/me/fcm-token", async (c) => {
	const { token } = await c.req
		.json<{ token?: string }>()
		.catch(() => ({ token: undefined }));
	if (!token) return json({ error: "missing token" }, 400);

	// Token is globally unique in FCM; re-registering under a new user (shared
	// device, different Google account) should move it rather than conflict.
	await c.env.DB.prepare(
		`INSERT INTO fcm_tokens (token, user_id) VALUES (?, ?)
     ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id`,
	)
		.bind(token, c.get("user").id)
		.run();

	return json({ success: true });
});

app.delete("/me/fcm-token", async (c) => {
	const { token } = await c.req
		.json<{ token?: string }>()
		.catch(() => ({ token: undefined }));
	if (!token) return json({ error: "missing token" }, 400);
	await c.env.DB.prepare(
		"DELETE FROM fcm_tokens WHERE token = ? AND user_id = ?",
	)
		.bind(token, c.get("user").id)
		.run();
	return json({ success: true });
});

app.post("/jobs/pdf-upload", (c) =>
	handleCreatePdfUpload(c.req.raw, c.env, c.get("user")),
);
app.post("/jobs/audio-upload", (c) =>
	handleCreateAudioUpload(c.req.raw, c.env, c.get("user")),
);
app.post("/jobs/:id/start-pdf", (c) =>
	handleStartJob(
		c.env,
		c.executionCtx,
		c.get("user"),
		c.req.param("id"),
		"pdf",
	),
);
app.post("/jobs/:id/start-audio", (c) =>
	handleStartJob(
		c.env,
		c.executionCtx,
		c.get("user"),
		c.req.param("id"),
		"audio",
	),
);
app.get("/jobs", (c) => handleListJobs(c.env, c.get("user")));
// /jobs/:id is also the SvelteKit job-detail page's URL, and run_worker_first
// routes that path here before the asset binding ever sees it. Browser
// navigations (e.g. clicking an FCM notification, which opens this URL via
// clients.openWindow) ask for text/html; the SPA's own client-side fetch for
// job data asks for JSON. Without this check every navigation here got the
// raw JSON response instead of the HTML job page.
app.get("/jobs/:id", (c) => {
	if (isPageLoad(c)) return c.env.ASSETS.fetch(c.req.raw);
	return handleGetJob(c.env, c.get("user"), c.req.param("id"));
});
app.post("/jobs/:id/retry", (c) =>
	handleRetryJob(c.env, c.executionCtx, c.get("user"), c.req.param("id")),
);
app.delete("/jobs/:id", (c) =>
	handleDeleteJob(c.env, c.get("user"), c.req.param("id")),
);
app.get("/jobs/:id/review", (c) =>
	isPageLoad(c)
		? c.env.ASSETS.fetch(c.req.raw)
		: json({ error: "not found" }, 404),
);
app.get("/jobs/:id/docx", (c) =>
	handleGetDocx(c.env, c.get("user"), c.req.param("id")),
);
app.get("/jobs/:id/document", (c) =>
	handleGetDocument(c.env, c.get("user"), c.req.param("id")),
);

// /admin/* is in run_worker_first (see wrangler.jsonc), so this worker — not
// the platform's SPA fallback — owns 404s under that prefix. Unmatched GETs
// there are SvelteKit admin pages (/admin/users, /admin/invites, /admin/jobs);
// hand them to the asset binding so its own single-page-application fallback
// serves index.html and the client router takes over. JSON API misses under
// /admin/api/* still 404 as JSON.
app.notFound((c) => {
	const url = new URL(c.req.url);
	if (
		c.req.method === "GET" &&
		url.pathname.startsWith("/admin/") &&
		!url.pathname.startsWith("/admin/api/")
	) {
		return c.env.ASSETS.fetch(c.req.raw);
	}
	return json({ error: "not found" }, 404);
});
app.onError((err, _c) => {
	console.error(err);
	return json({ error: "internal error" }, 500);
});

export default {
	fetch: app.fetch,
	async scheduled(
		_event: ScheduledEvent,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		ctx.waitUntil(pollPendingBatches(env));
	},
};
