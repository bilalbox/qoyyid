import { afterEach, describe, expect, it, vi } from "vitest";
import { jobKeys } from "../src/http";
import worker from "../src/index";
import type { Env } from "../src/types";
import {
	createTestContext,
	createTestEnv,
	seedJob,
	seedUser,
	selectAll,
} from "./helpers/env";
import { stubFetch } from "./helpers/fetch";
import { jsonl, MISTRAL, pdfResult } from "./helpers/mistral";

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
