import type { Env, JobRow } from "../../src/types";
import type { User } from "../../src/users";
import { createTestDb } from "./d1";
import { createTestBucket } from "./r2";

export function createTestEnv(): Env {
	return {
		DB: createTestDb(),
		BUCKET: createTestBucket(),
		ASSETS: {
			fetch: async () => new Response("<!DOCTYPE html>"),
		} as unknown as Fetcher,
		MISTRAL_API_KEY: "test-mistral-key",
		GOOGLE_CLIENT_ID: "test-google-id",
		GOOGLE_CLIENT_SECRET: "test-google-secret",
		ADMIN_EMAILS: "admin@example.com",
		TURNSTILE_SECRET_KEY: "test-turnstile-secret",
		FCM_SERVICE_ACCOUNT_JSON: "{}",
		CLOUDFLARE_ACCOUNT_ID: "test-account",
		R2_ACCESS_KEY_ID: "test-r2-id",
		R2_SECRET_ACCESS_KEY: "test-r2-secret",
		R2_BUCKET_NAME: "test-bucket",
	};
}

async function insert(
	env: Env,
	table: string,
	row: Record<string, unknown>,
): Promise<void> {
	const columns = Object.keys(row);
	await env.DB.prepare(
		`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
	)
		.bind(...Object.values(row))
		.run();
}

export async function seedUser(
	env: Env,
	overrides: Partial<User> = {},
): Promise<User> {
	const user: User = {
		id: "user-1",
		google_id: `google-${overrides.id ?? "user-1"}`,
		email: `${overrides.id ?? "user-1"}@example.com`,
		is_admin: 0,
		quota_pages_limit: 100,
		quota_pages_used: 0,
		quota_minutes_limit: 100,
		quota_minutes_used: 0,
		...overrides,
	};
	await insert(env, "users", { ...user });
	return user;
}

/** Returns the headers that authenticate a request as `userId`. */
export async function seedSession(
	env: Env,
	userId: string,
): Promise<{ Authorization: string }> {
	const id = `session-${userId}`;
	await insert(env, "sessions", {
		id,
		user_id: userId,
		expires_at: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 29,
	});
	return { Authorization: `Bearer ${id}` };
}

export async function seedJob(
	env: Env,
	overrides: Partial<JobRow> = {},
): Promise<JobRow> {
	const job: JobRow = {
		id: "job-1",
		user_id: "user-1",
		sha256: "abc123",
		file_key: "uploads/abc123.pdf",
		status: "batch_submitted",
		title: "Test document",
		modality: "pdf",
		source_units: 0,
		mistral_file_id: null,
		mistral_batch_job_id: "batch-1",
		mistral_units_processed: null,
		error: null,
		...overrides,
	};
	await insert(env, "jobs", { ...job });
	return job;
}

export function createTestContext(): ExecutionContext & {
	flush(): Promise<void>;
} {
	const pending: Promise<unknown>[] = [];
	const ctx = {
		waitUntil(promise: Promise<unknown>) {
			pending.push(promise);
		},
		passThroughOnException() {},
		async flush() {
			await Promise.all(pending.splice(0));
		},
	};
	return ctx as unknown as ExecutionContext & { flush(): Promise<void> };
}

export async function selectAll<T = Record<string, unknown>>(
	env: Env,
	sql: string,
): Promise<T[]> {
	const { results } = await env.DB.prepare(sql).all<T>();
	return results;
}
