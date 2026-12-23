import { afterEach, describe, expect, it, vi } from "vitest";
import { jobKeys } from "../src/http";
import worker from "../src/index";
import type { Env, JobRow } from "../src/types";
import type { User } from "../src/users";
import {
	createTestContext,
	createTestEnv,
	seedJob,
	seedSession,
	seedUser,
	selectAll,
} from "./helpers/env";
import { stubFetch } from "./helpers/fetch";
import { MISTRAL, pdfResult } from "./helpers/mistral";

const SOURCE = "uploads/abc123.pdf";
const PDF = "%PDF-1.7 test";

async function setup(
	job: Partial<JobRow> = {},
	user: Partial<User> = {},
	{ source = PDF as string | null } = {},
) {
	const env = createTestEnv();
	await seedUser(env, user);
	const auth = await seedSession(env, "user-1");
	await seedJob(env, { status: "failed", error: "boom", ...job });
	if (source !== null) await env.BUCKET.put(job.file_key ?? SOURCE, source);
	return { env, auth };
}

async function otherUser(env: Env) {
	await seedUser(env, { id: "user-2" });
	return seedSession(env, "user-2");
}

async function send(env: Env, method: string, path: string, auth: HeadersInit) {
	const ctx = createTestContext();
	const res = await worker.fetch(
		new Request(`http://localhost${path}`, { method, headers: auth }),
		env,
		ctx,
	);
	await ctx.flush();
	return { status: res.status, body: await res.json() };
}

function retry(env: Env, auth: HeadersInit, id = "job-1") {
	return send(env, "POST", `/jobs/${id}/retry`, auth);
}

function remove(env: Env, auth: HeadersInit, id = "job-1") {
	return send(env, "DELETE", `/jobs/${id}`, auth);
}

function stubSubmission() {
	return stubFetch({
		[`POST ${MISTRAL}/files`]: () => Response.json({ id: "input-1" }),
		[`POST ${MISTRAL}/batch/jobs`]: () => Response.json({ id: "batch-new" }),
	});
}

function submissions(requests: Request[]) {
	return requests.filter((r) => r.url.endsWith("/batch/jobs")).length;
}

function jobRows(env: Env) {
	return selectAll(
		env,
		"SELECT id, status, error, mistral_batch_job_id, mistral_file_id, submit_attempts, merge_attempts FROM jobs ORDER BY id",
	);
}

function usage(env: Env) {
	return selectAll(env, "SELECT job_id, kind, quantity FROM usage_events");
}

function quotaUsed(env: Env) {
	return selectAll(
		env,
		"SELECT quota_pages_used AS pages, quota_minutes_used AS minutes FROM users WHERE id = 'user-1'",
	);
}

async function keys(env: Env) {
	const { objects } = await env.BUCKET.list();
	return objects.map((object) => object.key).sort();
}

async function storeResponse(env: Env, result: unknown = pdfResult("job-1")) {
	await env.BUCKET.put(
		jobKeys("job-1").mistralResponse,
		JSON.stringify(result),
	);
}

/** Every per-job artifact, plus the usage a finished job leaves behind. */
async function seedFinished(env: Env, id = "job-1") {
	for (const key of Object.values(jobKeys(id))) {
		await env.BUCKET.put(key, "{}");
	}
	await env.DB.prepare(
		"INSERT INTO usage_events (id, user_id, job_id, kind, quantity) VALUES (?, 'user-1', ?, 'ocr_pages', 4)",
	)
		.bind(`usage-${id}`, id)
		.run();
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("retry from a stored Mistral response", () => {
	it("rebuilds without contacting Mistral or checking quota", async () => {
		const { env, auth } = await setup({}, { quota_pages_limit: 0 });
		await storeResponse(env);
		const requests = stubFetch({});

		const res = await retry(env, auth);

		expect(res).toEqual({
			status: 200,
			body: { success: true, status: "done" },
		});
		expect(requests).toEqual([]);
		expect(await jobRows(env)).toEqual([
			expect.objectContaining({ status: "done", error: null }),
		]);
		expect(await env.BUCKET.head(jobKeys("job-1").document)).not.toBeNull();
		expect(await env.BUCKET.head(jobKeys("job-1").docx)).not.toBeNull();
		expect(await usage(env)).toEqual([
			{ job_id: "job-1", kind: "ocr_pages", quantity: 1 },
		]);
		expect(await quotaUsed(env)).toEqual([{ pages: 1, minutes: 0 }]);
	});

	it("does not charge a job a second time", async () => {
		const { env, auth } = await setup({}, { quota_pages_used: 4 });
		await seedFinished(env);
		await storeResponse(env);

		await retry(env, auth);

		expect(await usage(env)).toEqual([
			{ job_id: "job-1", kind: "ocr_pages", quantity: 4 },
		]);
		expect(await quotaUsed(env)).toEqual([{ pages: 4, minutes: 0 }]);
	});

	it("leaves the job failed, with its error, when the rebuild fails", async () => {
		const { env, auth } = await setup();
		await storeResponse(env, { custom_id: "job-1" });
		vi.spyOn(console, "error").mockImplementation(() => {});

		const res = await retry(env, auth);

		expect(res).toEqual({ status: 500, body: { error: "rebuild failed" } });
		expect(await jobRows(env)).toEqual([
			expect.objectContaining({ status: "failed", error: "boom" }),
		]);
		expect(await usage(env)).toEqual([]);
	});

	it("rebuilds once for two parallel retries", async () => {
		const { env, auth } = await setup();
		await storeResponse(env);
		const put = vi.spyOn(env.BUCKET, "put");

		const results = await Promise.all([retry(env, auth), retry(env, auth)]);

		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(put).toHaveBeenCalledTimes(2);
		expect(await usage(env)).toHaveLength(1);
	});

	it.each([
		["with", "batch-1"],
		["without", null],
	])(
		"is returned to failed by the cron if cut off, %s a batch id",
		async (_name, batchId) => {
			const { env, auth } = await setup({ mistral_batch_job_id: batchId });
			await storeResponse(env);
			const requests = stubFetch({});
			// A Worker killed mid-rebuild: the write never returns.
			const put = vi
				.spyOn(env.BUCKET, "put")
				.mockReturnValue(new Promise(() => {}));
			void retry(env, auth);
			await vi.waitFor(() => expect(put).toHaveBeenCalled());

			expect((await remove(env, auth)).status).toBe(409);
			await env.DB.prepare(
				"UPDATE jobs SET updated_at = datetime('now', '-1 hour')",
			).run();
			const ctx = createTestContext();
			await worker.scheduled({} as ScheduledEvent, env, ctx);
			await ctx.flush();

			expect(await jobRows(env)).toEqual([
				expect.objectContaining({ status: "failed" }),
			]);
			expect(requests).toEqual([]);
		},
	);
});

describe("retry by resubmission", () => {
	it("submits the stored upload again from a clean state", async () => {
		const { env, auth } = await setup({ mistral_file_id: "old-file" });
		await env.DB.prepare(
			"UPDATE jobs SET submit_attempts = 3, merge_attempts = 3",
		).run();
		const requests = stubSubmission();

		const res = await retry(env, auth);

		expect(res).toEqual({
			status: 200,
			body: { success: true, status: "uploaded" },
		});
		expect(await jobRows(env)).toEqual([
			{
				id: "job-1",
				status: "batch_submitted",
				error: null,
				mistral_batch_job_id: "batch-new",
				mistral_file_id: null,
				submit_attempts: 0,
				merge_attempts: 0,
			},
		]);
		const form = (await requests[0]?.formData()) as FormData;
		const line = JSON.parse(await (form.get("file") as File).text());
		expect(line.body.document).toEqual({
			type: "document_url",
			document_url: expect.stringContaining(SOURCE),
		});
	});

	it("refuses when the upload is gone", async () => {
		const { env, auth } = await setup({}, {}, { source: null });
		const requests = stubFetch({});

		const res = await retry(env, auth);

		expect(res).toEqual({
			status: 409,
			body: { error: "source file missing" },
		});
		expect(requests).toEqual([]);
		expect(await jobRows(env)).toEqual([
			expect.objectContaining({ status: "failed", error: "boom" }),
		]);
	});

	it("refuses a stored upload that was never a PDF", async () => {
		const { env, auth } = await setup({}, {}, { source: "<html></html>" });
		const requests = stubFetch({});

		const res = await retry(env, auth);

		expect(res).toEqual({ status: 415, body: { error: "not a pdf" } });
		expect(requests).toEqual([]);
	});

	it("refuses a user at the cap on jobs in progress", async () => {
		const { env, auth } = await setup();
		for (const id of ["a", "b", "c"]) {
			await seedJob(env, { id, status: "batch_running" });
		}
		const requests = stubFetch({});

		const res = await retry(env, auth);

		expect(res).toEqual({
			status: 429,
			body: { error: "too many jobs in progress", max_in_progress: 3 },
		});
		expect(requests).toEqual([]);
		expect(await jobRows(env)).toContainEqual(
			expect.objectContaining({ id: "job-1", status: "failed" }),
		);
	});

	it("refuses a user with no quota left", async () => {
		const { env, auth } = await setup({}, { quota_pages_limit: 0 });
		const requests = stubFetch({});

		const res = await retry(env, auth);

		expect(res).toEqual({
			status: 402,
			body: { error: "quota exceeded", quota_pages_limit: 0 },
		});
		expect(requests).toEqual([]);
		expect(await jobRows(env)).toEqual([
			expect.objectContaining({ status: "failed", error: "boom" }),
		]);
	});

	it("submits once for two parallel retries", async () => {
		const { env, auth } = await setup();
		const requests = stubSubmission();

		const results = await Promise.all([retry(env, auth), retry(env, auth)]);

		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(submissions(requests)).toBe(1);
	});

	it.each(["done", "batch_running", "uploading"])(
		"refuses a %s job",
		async (status) => {
			const { env, auth } = await setup({ status });
			const requests = stubFetch({});

			const res = await retry(env, auth);

			expect(res).toEqual({
				status: 409,
				body: { error: `invalid status: ${status}` },
			});
			expect(requests).toEqual([]);
			expect(await jobRows(env)).toEqual([expect.objectContaining({ status })]);
		},
	);

	it("hides another user's job", async () => {
		const { env } = await setup();
		const intruder = await otherUser(env);
		const requests = stubFetch({});

		const res = await retry(env, intruder);

		expect(res).toEqual({ status: 404, body: { error: "not found" } });
		expect(requests).toEqual([]);
		expect(await jobRows(env)).toEqual([
			expect.objectContaining({ status: "failed" }),
		]);
	});
});

describe("delete", () => {
	it.each(["done", "failed"])(
		"removes a %s job and its files, keeping what it cost",
		async (status) => {
			const { env, auth } = await setup({ status }, { quota_pages_used: 4 });
			await seedFinished(env);

			const res = await remove(env, auth);

			expect(res).toEqual({ status: 200, body: { success: true } });
			expect(await jobRows(env)).toEqual([]);
			expect(await keys(env)).toEqual([]);
			expect(await usage(env)).toEqual([
				{ job_id: null, kind: "ocr_pages", quantity: 4 },
			]);
			expect(await quotaUsed(env)).toEqual([{ pages: 4, minutes: 0 }]);
		},
	);

	it("keeps a shared upload until the last job using it goes", async () => {
		const { env, auth } = await setup();
		const other = await otherUser(env);
		await seedJob(env, { id: "job-2", user_id: "user-2", status: "done" });

		await remove(env, auth);
		expect(await keys(env)).toEqual([SOURCE]);

		await remove(env, other, "job-2");
		expect(await keys(env)).toEqual([]);
	});

	it.each(["uploading", "uploaded", "batch_submitted", "merging"])(
		"refuses a %s job",
		async (status) => {
			const { env, auth } = await setup({ status });
			await seedFinished(env);

			const res = await remove(env, auth);

			expect(res).toEqual({
				status: 409,
				body: { error: "job in progress" },
			});
			expect(await jobRows(env)).toHaveLength(1);
			expect(await keys(env)).toHaveLength(5);
			expect(await usage(env)).toEqual([
				expect.objectContaining({ job_id: "job-1" }),
			]);
		},
	);

	it("hides another user's job and deletes nothing", async () => {
		const { env } = await setup({ status: "done" });
		await seedFinished(env);
		const intruder = await otherUser(env);

		const res = await remove(env, intruder);

		expect(res).toEqual({ status: 404, body: { error: "not found" } });
		expect(await jobRows(env)).toHaveLength(1);
		expect(await keys(env)).toHaveLength(5);
		expect(await usage(env)).toEqual([
			expect.objectContaining({ job_id: "job-1" }),
		]);
	});

	it("succeeds when storage fails after the job is gone", async () => {
		const { env, auth } = await setup();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(env.BUCKET, "delete").mockRejectedValue(new Error("R2 down"));

		const res = await remove(env, auth);

		expect(res.status).toBe(200);
		expect(await jobRows(env)).toEqual([]);
		expect(log).toHaveBeenCalled();
	});

	it("touches no file when the database refuses", async () => {
		const { env, auth } = await setup();
		await seedFinished(env);
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(env.DB, "batch").mockRejectedValue(new Error("D1 down"));

		const res = await remove(env, auth);

		expect(res.status).toBe(500);
		expect(await keys(env)).toHaveLength(5);
	});

	it.each(["retry first", "delete first"])(
		"is consistent when racing a retry, %s",
		async (order) => {
			const { env, auth } = await setup();
			const requests = stubSubmission();
			const calls = [() => retry(env, auth), () => remove(env, auth)];
			if (order === "delete first") calls.reverse();

			const results = await Promise.all(calls.map((call) => call()));

			const rows = await jobRows(env);
			const statuses = results.map((r) => r.status).sort();
			if (rows.length === 0) {
				expect(statuses).toEqual([200, 404]);
				expect(submissions(requests)).toBe(0);
				expect(await keys(env)).toEqual([]);
			} else {
				expect(statuses).toEqual([200, 409]);
				expect(submissions(requests)).toBe(1);
				expect(await keys(env)).toEqual([SOURCE]);
			}
		},
	);
});
