import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import { createTestEnv, selectAll } from "./helpers/env";
import { stubFetch } from "./helpers/fetch";

function stubGoogle(email: string) {
	return stubFetch({
		"POST https://oauth2.googleapis.com/token": () =>
			Response.json({ access_token: "access-1", token_type: "Bearer" }),
		"GET https://openidconnect.googleapis.com/v1/userinfo": () =>
			Response.json({ sub: "google-sub-1", email }),
	});
}

function callback(env: Env, state = "state-1") {
	return worker.fetch(
		new Request(
			`http://localhost/auth/google/callback?code=code-1&state=${state}`,
			{
				headers: {
					Cookie: "google_oauth_state=state-1; google_code_verifier=verifier-1",
				},
			},
		),
		env,
	);
}

async function invite(env: Env, email: string) {
	await env.DB.prepare("INSERT INTO invites (email) VALUES (?)")
		.bind(email)
		.run();
}

async function accounts(env: Env) {
	return {
		users: await selectAll(env, "SELECT id FROM users"),
		sessions: await selectAll(env, "SELECT id FROM sessions"),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("GET /auth/google/callback", () => {
	it("redirects to invite_required without an invite", async () => {
		const env = createTestEnv();
		stubGoogle("new@example.com");

		const res = await callback(env);

		expect(res.headers.get("Location")).toBe("/login?error=invite_required");
		expect(await accounts(env)).toEqual({ users: [], sessions: [] });
	});

	it("creates a user and session and consumes the invite", async () => {
		const env = createTestEnv();
		await invite(env, "new@example.com");
		const requests = stubGoogle("new@example.com");

		const res = await callback(env);

		expect(res.headers.get("Location")).toBe("/");
		const users = await selectAll<{ id: string }>(
			env,
			"SELECT id, google_id, email, is_admin FROM users",
		);
		expect(users).toEqual([
			{
				id: expect.any(String),
				google_id: "google-sub-1",
				email: "new@example.com",
				is_admin: 0,
			},
		]);
		const userId = users[0]?.id;
		const sessions = await selectAll<{ id: string; user_id: string }>(
			env,
			"SELECT id, user_id FROM sessions",
		);
		expect(sessions).toEqual([{ id: expect.any(String), user_id: userId }]);
		expect(res.headers.get("Set-Cookie")).toContain(
			`SESSION_ID=${sessions[0]?.id}`,
		);
		expect(
			await selectAll(
				env,
				"SELECT used_by, used_at IS NOT NULL AS used FROM invites",
			),
		).toEqual([{ used_by: userId, used: 1 }]);

		const [tokenRequest, userinfoRequest] = requests;
		const form = new URLSearchParams(await tokenRequest?.text());
		expect(form.get("code")).toBe("code-1");
		expect(form.get("code_verifier")).toBe("verifier-1");
		expect(userinfoRequest?.headers.get("Authorization")).toBe(
			"Bearer access-1",
		);
	});

	it("does not match an invite whose email differs only in case", async () => {
		const env = createTestEnv();
		await invite(env, "new@example.com");
		stubGoogle("New@Example.com");

		const res = await callback(env);

		// Known issue: invites are stored lowercased (POST /admin/api/invites) but
		// the callback compares Google's email as-is, so this invitee is refused.
		expect(res.headers.get("Location")).toBe("/login?error=invite_required");
		expect(await accounts(env)).toEqual({ users: [], sessions: [] });
	});

	it("returns 400 on a state mismatch without contacting Google", async () => {
		const env = createTestEnv();
		await invite(env, "new@example.com");
		const requests = stubGoogle("new@example.com");

		const res = await callback(env, "forged");

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid oauth state" });
		expect(requests).toEqual([]);
		expect(await accounts(env)).toEqual({ users: [], sessions: [] });
	});
});
