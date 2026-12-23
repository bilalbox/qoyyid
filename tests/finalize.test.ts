import { afterEach, describe, expect, it, vi } from "vitest";
import { jobKeys } from "../src/http";
import { finalizeJob, markJobFailed } from "../src/merge";
import { getJson } from "../src/r2";
import type { Document, Env } from "../src/types";
import { createTestEnv, seedJob, seedUser, selectAll } from "./helpers/env";
import { stubFetch } from "./helpers/fetch";
import { audioResult, jsonl, MISTRAL, pdfResult } from "./helpers/mistral";

const SUCCESS = { id: "batch-1", status: "SUCCESS", output_file: "out-1" };

function jobState(env: Env) {
	return selectAll(
		env,
		"SELECT status, error, mistral_units_processed FROM jobs",
	);
}

function usage(env: Env) {
	return selectAll(
		env,
		"SELECT user_id, job_id, kind, quantity FROM usage_events",
	);
}

function quotas(env: Env) {
	return selectAll(
		env,
		"SELECT quota_pages_used, quota_minutes_used FROM users",
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("finalizeJob", () => {
	it("stores the PDF artifacts, marks the job done and charges pages", async () => {
		const env = createTestEnv();
		await seedUser(env, { quota_pages_used: 4 });
		await seedJob(env);
		stubFetch({
			[`GET ${MISTRAL}/files/out-1/content`]: () => jsonl(pdfResult("job-1")),
		});

		await finalizeJob(env, "job-1", SUCCESS);

		expect(await jobState(env)).toEqual([
			{ status: "done", error: null, mistral_units_processed: 1 },
		]);
		expect(await usage(env)).toEqual([
			{ user_id: "user-1", job_id: "job-1", kind: "ocr_pages", quantity: 1 },
		]);
		expect(await quotas(env)).toEqual([
			{ quota_pages_used: 5, quota_minutes_used: 0 },
		]);

		const keys = jobKeys("job-1");
		expect(await getJson(env.BUCKET, keys.mistralResponse)).toEqual(
			pdfResult("job-1"),
		);
		const doc = await getJson<Document>(env.BUCKET, keys.document);
		expect(doc?.source).toEqual({
			input: "uploads/abc123.pdf",
			sha256: "abc123",
			modality: "pdf",
		});
		expect(doc?.pages).toHaveLength(1);
		const docx = await env.BUCKET.get(keys.docx);
		const bytes = new Uint8Array((await docx?.arrayBuffer()) as ArrayBuffer);
		expect([...bytes.slice(0, 2)]).toEqual([0x50, 0x4b]);
	});

	it("charges audio jobs in minutes, rounded up", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env, { modality: "audio", file_key: "uploads/abc123.mp3" });
		stubFetch({
			[`GET ${MISTRAL}/files/out-1/content`]: () =>
				jsonl(audioResult("job-1", 125)),
		});

		await finalizeJob(env, "job-1", SUCCESS);

		expect(await usage(env)).toEqual([
			{ user_id: "user-1", job_id: "job-1", kind: "asr_minutes", quantity: 3 },
		]);
		expect(await quotas(env)).toEqual([
			{ quota_pages_used: 0, quota_minutes_used: 3 },
		]);
	});

	it("charges once when called twice", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env);
		const requests = stubFetch({
			[`GET ${MISTRAL}/files/out-1/content`]: () => jsonl(pdfResult("job-1")),
		});

		await finalizeJob(env, "job-1", SUCCESS);
		await finalizeJob(env, "job-1", SUCCESS);

		expect(requests).toHaveLength(1);
		expect(await usage(env)).toHaveLength(1);
		expect(await quotas(env)).toEqual([
			{ quota_pages_used: 1, quota_minutes_used: 0 },
		]);
	});

	it("fails the job with the error-file detail when there is no output_file", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env);
		stubFetch({
			[`GET ${MISTRAL}/files/err-1/content`]: () =>
				jsonl({
					custom_id: "job-1",
					response: { status_code: 504, body: "upstream timeout" },
				}),
		});

		const message =
			"Mistral batch job batch-1 failed for this job: HTTP 504: upstream timeout";
		await expect(
			finalizeJob(env, "job-1", {
				id: "batch-1",
				status: "SUCCESS",
				error_file: "err-1",
			}),
		).rejects.toThrow(message);

		expect(await jobState(env)).toEqual([
			{ status: "failed", error: message, mistral_units_processed: null },
		]);
		expect(await usage(env)).toEqual([]);
		expect((await env.BUCKET.list({ prefix: "jobs/" })).objects).toEqual([]);
	});

	it("retries a failed download, then fails on the third attempt", async () => {
		const env = createTestEnv();
		vi.spyOn(console, "error").mockImplementation(() => {});
		await seedUser(env);
		await seedJob(env);
		stubFetch({
			[`GET ${MISTRAL}/files/out-1/content`]: () =>
				new Response("down", { status: 503 }),
		});

		for (const _attempt of [1, 2]) {
			await finalizeJob(env, "job-1", SUCCESS);
			expect(await jobState(env)).toEqual([
				expect.objectContaining({ status: "batch_running", error: null }),
			]);
		}
		await expect(finalizeJob(env, "job-1", SUCCESS)).rejects.toThrow(
			"HTTP 503",
		);

		expect(await jobState(env)).toEqual([
			expect.objectContaining({ status: "failed" }),
		]);
		expect(await usage(env)).toEqual([]);
	});

	it("does not finalize a job that already failed", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env, { status: "failed", error: "earlier" });
		const requests = stubFetch({});

		await finalizeJob(env, "job-1", SUCCESS);

		expect(requests).toEqual([]);
		expect(await jobState(env)).toEqual([
			expect.objectContaining({ status: "failed", error: "earlier" }),
		]);
	});

	it("never overwrites a done job with a failure", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedJob(env, { status: "done" });

		await markJobFailed(env, "job-1", "late error");

		expect(await jobState(env)).toEqual([
			expect.objectContaining({ status: "done", error: null }),
		]);
	});
});
