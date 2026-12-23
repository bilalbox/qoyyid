import { afterEach, describe, expect, it, vi } from "vitest";
import { jobKeys } from "../src/http";
import worker from "../src/index";
import type { Env, JobRow } from "../src/types";
import {
	createTestContext,
	createTestEnv,
	seedJob,
	seedUser,
	selectAll,
} from "./helpers/env";
import { stubFetch } from "./helpers/fetch";
import { jsonl, MISTRAL, pdfResult } from "./helpers/mistral";

const PDF_KEY = "uploads/abc123.pdf";

/** Backdates a job, as if nothing had touched it for that long. */
async function age(env: Env, age: string, id = "job-1") {
	await env.DB.prepare(
		"UPDATE jobs SET updated_at = datetime('now', ?) WHERE id = ?",
	)
		.bind(`-${age}`, id)
		.run();
}

async function seedStale(
	job: Partial<JobRow>,
	staleFor: string,
	attempts: { submit?: number; merge?: number } = {},
) {
	const env = createTestEnv();
	await seedUser(env);
	await seedJob(env, job);
	await env.DB.prepare(
		"UPDATE jobs SET submit_attempts = ?, merge_attempts = ?",
	)
		.bind(attempts.submit ?? 0, attempts.merge ?? 0)
		.run();
	await age(env, staleFor);
	return env;
}

const UNSUBMITTED = { status: "uploaded", mistral_batch_job_id: null };

function stubResubmission() {
	let uploads = 0;
	return stubFetch({
		[`POST ${MISTRAL}/files`]: () => Response.json({ id: `file-${++uploads}` }),
		[`POST ${MISTRAL}/batch/jobs`]: () => Response.json({ id: "batch-new" }),
		[`GET ${MISTRAL}/batch/jobs/batch-new`]: batch("batch-new", "QUEUED"),
	});
}

function stubSuccess() {
	return stubFetch({
		[`GET ${MISTRAL}/batch/jobs/batch-1`]: batch("batch-1", "SUCCESS", {
			output_file: "out-1",
		}),
		[`GET ${MISTRAL}/files/out-1/content`]: () => jsonl(pdfResult("job-1")),
	});
}

function calls(requests: Request[], ending: string) {
	return requests.filter((r) => r.url.endsWith(ending)).length;
}

function jobRow(env: Env) {
	return selectAll(
		env,
		"SELECT status, error, mistral_batch_job_id, submit_attempts, merge_attempts FROM jobs",
	);
}

async function runCron(env: Env): Promise<void> {
	const ctx = createTestContext();
	await worker.scheduled({} as ScheduledEvent, env, ctx);
	await ctx.flush();
}

function batch(id: string, status: string, extra: object = {}) {
	return () => Response.json({ id, status, ...extra });
}

function jobs(env: Env) {
	return selectAll(env, "SELECT id, status, error FROM jobs ORDER BY id");
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("scheduled batch polling", () => {
	it("marks FAILED and CANCELLED batches as failed jobs", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env, { id: "a", mistral_batch_job_id: "batch-a" });
		await seedJob(env, { id: "b", mistral_batch_job_id: "batch-b" });
		stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-a`]: batch("batch-a", "FAILED"),
			[`GET ${MISTRAL}/batch/jobs/batch-b`]: batch("batch-b", "CANCELLED"),
		});

		await runCron(env);

		expect(await jobs(env)).toEqual([
			{ id: "a", status: "failed", error: "Mistral batch job failed" },
			{ id: "b", status: "failed", error: "Mistral batch job cancelled" },
		]);
	});

	it("moves a RUNNING batch to batch_running and only polls pending jobs", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env, { id: "a", mistral_batch_job_id: "batch-a" });
		await seedJob(env, {
			id: "finished",
			status: "done",
			mistral_batch_job_id: "batch-done",
		});
		const requests = stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-a`]: batch("batch-a", "RUNNING"),
		});

		await runCron(env);

		expect(requests).toHaveLength(1);
		expect(await jobs(env)).toEqual([
			{ id: "a", status: "batch_running", error: null },
			{ id: "finished", status: "done", error: null },
		]);
	});

	it("finalizes a SUCCESS batch", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env, { status: "batch_running" });
		stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-1`]: batch("batch-1", "SUCCESS", {
				output_file: "out-1",
			}),
			[`GET ${MISTRAL}/files/out-1/content`]: () => jsonl(pdfResult("job-1")),
		});

		await runCron(env);

		expect(await jobs(env)).toEqual([
			{ id: "job-1", status: "done", error: null },
		]);
		expect(await env.BUCKET.head(jobKeys("job-1").docx)).not.toBeNull();
		expect(await selectAll(env, "SELECT quota_pages_used FROM users")).toEqual([
			{ quota_pages_used: 1 },
		]);
	});

	it("keeps processing other jobs when one poll fails", async () => {
		const env = createTestEnv();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await seedUser(env);
		await seedJob(env, { id: "a", mistral_batch_job_id: "batch-a" });
		await seedJob(env, { id: "b", mistral_batch_job_id: "batch-b" });
		stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-a`]: () =>
				new Response("unavailable", { status: 503 }),
			[`GET ${MISTRAL}/batch/jobs/batch-b`]: batch("batch-b", "FAILED"),
		});

		await runCron(env);

		// A transient poll error leaves the job pending for the next run.
		expect(await jobs(env)).toEqual([
			{ id: "a", status: "batch_submitted", error: null },
			{ id: "b", status: "failed", error: "Mistral batch job failed" },
		]);
		expect(log).toHaveBeenCalledWith(
			"poll failed for job a",
			expect.any(Error),
		);
	});
});

describe("batch statuses", () => {
	it("fails a job whose batch timed out", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env);
		stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-1`]: batch(
				"batch-1",
				"TIMEOUT_EXCEEDED",
			),
		});

		await runCron(env);

		expect(await jobs(env)).toEqual([
			{
				id: "job-1",
				status: "failed",
				error: "Mistral batch job timeout_exceeded",
			},
		]);
	});

	it.each(["QUEUED", "CANCELLATION_REQUESTED"])(
		"keeps waiting on %s",
		async (status) => {
			const env = createTestEnv();
			await seedUser(env);
			await seedJob(env);
			stubFetch({
				[`GET ${MISTRAL}/batch/jobs/batch-1`]: batch("batch-1", status),
			});

			await runCron(env);

			expect(await jobs(env)).toEqual([
				{ id: "job-1", status: "batch_submitted", error: null },
			]);
		},
	);

	it("does not pull a job out of merging on a stale RUNNING poll", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env);
		stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-1`]: async () => {
				// Another run claims the merge while this poll is in flight.
				await env.DB.prepare("UPDATE jobs SET status = 'merging'").run();
				return Response.json({ id: "batch-1", status: "RUNNING" });
			},
		});

		await runCron(env);

		expect(await jobs(env)).toEqual([
			{ id: "job-1", status: "merging", error: null },
		]);
	});
});

describe("stale job sweep", () => {
	it("fails an upload that was never completed", async () => {
		const env = await seedStale(
			{ status: "uploading", mistral_batch_job_id: null },
			"3 hours",
		);
		stubFetch({});

		await runCron(env);

		expect(await jobs(env)).toEqual([
			{ id: "job-1", status: "failed", error: "upload was never completed" },
		]);
	});

	it.each([
		["uploading", "1 hour"],
		["uploaded", "10 minutes"],
		["file_uploaded", "10 minutes"],
		["merging", "15 minutes"],
	])("leaves a fresh %s job alone", async (status, staleFor) => {
		const env = await seedStale(
			{ status, mistral_batch_job_id: null },
			staleFor,
		);
		const requests = stubFetch({});

		await runCron(env);

		expect(requests).toEqual([]);
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({
				status,
				submit_attempts: 0,
				merge_attempts: 0,
			}),
		]);
	});

	// Also how a PDF job uploaded before signed URLs, without a file id, recovers.
	it("resubmits a stale PDF by signed URL, without reading it", async () => {
		const env = await seedStale(UNSUBMITTED, "20 minutes");
		await env.BUCKET.put(PDF_KEY, "%PDF stored");
		const requests = stubResubmission();
		const read = vi.spyOn(env.BUCKET, "get");

		await runCron(env);

		expect(read).not.toHaveBeenCalled();
		const form = await requests[0]?.formData();
		expect(form?.get("purpose")).toBe("batch");
		const line = JSON.parse(
			(await (form?.get("file") as File | undefined)?.text()) as string,
		);
		expect(line.body.document.type).toBe("document_url");
		expect(new URL(line.body.document.document_url).pathname).toContain(
			PDF_KEY,
		);
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({
				status: "batch_submitted",
				mistral_batch_job_id: "batch-new",
				submit_attempts: 1,
			}),
		]);
	});

	it("reuses the Mistral file of a stale file_uploaded job", async () => {
		const env = await seedStale(
			{
				status: "file_uploaded",
				mistral_file_id: "file-old",
				mistral_batch_job_id: null,
			},
			"20 minutes",
		);
		const requests = stubResubmission();

		await runCron(env);

		expect(calls(requests, "/files")).toBe(1);
		const form = await requests[0]?.formData();
		expect(form?.get("purpose")).toBe("batch");
		const line = await (form?.get("file") as File | undefined)?.text();
		expect(line).toContain('"file_id":"file-old"');
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({ status: "batch_submitted" }),
		]);
	});

	it("resubmits a stale audio job", async () => {
		const env = await seedStale(
			{ ...UNSUBMITTED, modality: "audio", file_key: "uploads/abc123.mp3" },
			"20 minutes",
		);
		await env.BUCKET.put("uploads/abc123.mp3", "audio");
		const requests = stubResubmission();

		await runCron(env);

		expect(await requests[1]?.json()).toEqual(
			expect.objectContaining({ endpoint: "/v1/audio/transcriptions" }),
		);
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({ status: "batch_submitted" }),
		]);
	});

	it("fails a stale job whose upload is gone", async () => {
		const env = await seedStale(UNSUBMITTED, "20 minutes");
		const requests = stubResubmission();

		await runCron(env);

		expect(requests).toEqual([]);
		expect(await jobs(env)).toEqual([
			{ id: "job-1", status: "failed", error: "uploaded file is missing" },
		]);
	});

	it("gives up on a submission after three retries", async () => {
		const env = await seedStale(UNSUBMITTED, "20 minutes");
		vi.spyOn(console, "error").mockImplementation(() => {});
		await env.BUCKET.put(PDF_KEY, "%PDF");
		const requests = stubFetch({
			[`POST ${MISTRAL}/files`]: () => new Response("down", { status: 503 }),
		});

		for (let run = 0; run < 6; run++) {
			await runCron(env);
			await age(env, "20 minutes");
		}

		expect(requests).toHaveLength(3);
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({
				status: "failed",
				error: "could not submit to Mistral after 3 retries",
				submit_attempts: 3,
			}),
		]);
	});

	it("finalizes a stale merge in the same run", async () => {
		const env = await seedStale({ status: "merging" }, "30 minutes", {
			merge: 1,
		});
		stubSuccess();

		await runCron(env);

		expect(await jobRow(env)).toEqual([
			expect.objectContaining({ status: "done", merge_attempts: 2 }),
		]);
	});

	it("fails a merge that was interrupted three times", async () => {
		const env = await seedStale({ status: "merging" }, "30 minutes", {
			merge: 3,
		});
		const requests = stubFetch({});

		await runCron(env);

		expect(requests).toEqual([]);
		expect(await jobs(env)).toEqual([
			{
				id: "job-1",
				status: "failed",
				error: "processing was interrupted 3 times",
			},
		]);
	});
});

describe("overlapping cron runs", () => {
	it("resubmit a stale job once", async () => {
		const env = await seedStale(UNSUBMITTED, "20 minutes");
		await env.BUCKET.put(PDF_KEY, "%PDF");
		const requests = stubResubmission();

		await Promise.all([runCron(env), runCron(env)]);

		expect(calls(requests, "/batch/jobs")).toBe(1);
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({ submit_attempts: 1 }),
		]);
	});

	it("finalize a successful batch once", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env);
		const requests = stubSuccess();

		await Promise.all([runCron(env), runCron(env)]);

		expect(calls(requests, "/content")).toBe(1);
		expect(await selectAll(env, "SELECT quantity FROM usage_events")).toEqual([
			{ quantity: 1 },
		]);
		expect(await jobRow(env)).toEqual([
			expect.objectContaining({ status: "done", merge_attempts: 1 }),
		]);
	});
});

describe("signed URLs quoted back by Mistral", () => {
	const URL_QUOTED =
		"https://account.r2.cloudflarestorage.com/a.pdf?X-Amz-Date=1\\u0026X-Amz-Signature=deadbeef";

	it.each([
		[
			"a per-request error",
			{ error_file: "err-1" },
			{
				[`GET ${MISTRAL}/files/err-1/content`]: () =>
					new Response(
						`{"custom_id":"job-1","response":{"status_code":400,"body":"cannot fetch \\"${URL_QUOTED}\\""}}`,
					),
			},
		],
		[
			"the batch summary",
			{ errors: [{ message: `cannot fetch ${URL_QUOTED}`, count: 1 }] },
			{},
		],
	])("are redacted from %s", async (_name, extra, routes) => {
		const env = createTestEnv();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await seedUser(env);
		await seedJob(env);
		stubFetch({
			[`GET ${MISTRAL}/batch/jobs/batch-1`]: batch("batch-1", "SUCCESS", extra),
			...routes,
		});

		await runCron(env);

		const [job] = (await jobs(env)) as { status: string; error: string }[];
		expect(job?.status).toBe("failed");
		expect(job?.error).toContain("cannot fetch");
		expect(job?.error).toContain("[signed url]");
		const logged = log.mock.calls.map((call) => call.map(String).join(" "));
		for (const text of [job?.error, ...logged]) {
			expect(text).not.toMatch(/X-Amz|deadbeef|cloudflarestorage/);
		}
	});
});
