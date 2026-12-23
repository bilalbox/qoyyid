import { afterEach, describe, expect, it, vi } from "vitest";
import { jobKeys } from "../src/http";
import worker from "../src/index";
import { finalizeJob } from "../src/merge";
import { putJson } from "../src/r2";
import type { Env, JobRow } from "../src/types";
import {
	createTestEnv,
	seedJob,
	seedSession,
	seedUser,
	selectAll,
} from "./helpers/env";
import { stubFetch } from "./helpers/fetch";
import { audioResult, jsonl, MISTRAL, pdfResult } from "./helpers/mistral";

async function setup(job: Partial<JobRow> = {}) {
	const env = createTestEnv();
	await seedUser(env);
	await seedUser(env, { id: "admin-1", is_admin: 1 });
	await seedJob(env, { status: "failed", error: "mapping bug", ...job });
	return {
		env,
		admin: await seedSession(env, "admin-1"),
		owner: await seedSession(env, "user-1"),
	};
}

function reproduce(env: Env, headers: HeadersInit) {
	return worker.fetch(
		new Request("http://localhost/admin/api/jobs/job-1/reproduce-document", {
			method: "POST",
			headers,
		}),
		env,
	);
}

async function state(env: Env) {
	return {
		jobs: await selectAll(env, "SELECT status, error FROM jobs"),
		usage: await selectAll(env, "SELECT kind, quantity FROM usage_events"),
		quota: await selectAll(
			env,
			"SELECT quota_pages_used, quota_minutes_used FROM users WHERE id = 'user-1'",
		),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("admin reproduce-document", () => {
	it("repairs an uncharged failed job and charges it exactly once", async () => {
		const { env, admin } = await setup();
		await putJson(
			env.BUCKET,
			jobKeys("job-1").mistralResponse,
			pdfResult("job-1"),
		);
		// Reproduce must never contact Mistral.
		const requests = stubFetch({});
		const charged = {
			jobs: [{ status: "done", error: null }],
			usage: [{ kind: "ocr_pages", quantity: 1 }],
			quota: [{ quota_pages_used: 1, quota_minutes_used: 0 }],
		};

		expect((await reproduce(env, admin)).status).toBe(200);
		expect(await state(env)).toEqual(charged);
		expect(await env.BUCKET.head(jobKeys("job-1").document)).not.toBeNull();
		expect(await env.BUCKET.head(jobKeys("job-1").docx)).not.toBeNull();

		expect((await reproduce(env, admin)).status).toBe(200);
		expect(await state(env)).toEqual(charged);
		expect(requests).toEqual([]);
	});

	it("does not charge again for a job that finalize already charged", async () => {
		const { env, admin } = await setup({ status: "batch_submitted" });
		stubFetch({
			[`GET ${MISTRAL}/files/out-1/content`]: () => jsonl(pdfResult("job-1")),
		});

		await finalizeJob(env, "job-1", {
			id: "batch-1",
			status: "SUCCESS",
			output_file: "out-1",
		});
		await reproduce(env, admin);

		expect(await state(env)).toEqual({
			jobs: [{ status: "done", error: null }],
			usage: [{ kind: "ocr_pages", quantity: 1 }],
			quota: [{ quota_pages_used: 1, quota_minutes_used: 0 }],
		});
	});

	it("charges a reproduced audio job in minutes", async () => {
		const { env, admin } = await setup({ modality: "audio" });
		await putJson(
			env.BUCKET,
			jobKeys("job-1").mistralResponse,
			audioResult("job-1", 61),
		);

		await reproduce(env, admin);

		expect(await state(env)).toEqual({
			jobs: [{ status: "done", error: null }],
			usage: [{ kind: "asr_minutes", quantity: 2 }],
			quota: [{ quota_pages_used: 0, quota_minutes_used: 2 }],
		});
	});

	it("returns 409 and changes nothing without a stored response", async () => {
		const { env, admin } = await setup();

		expect((await reproduce(env, admin)).status).toBe(409);

		expect(await state(env)).toEqual({
			jobs: [{ status: "failed", error: "mapping bug" }],
			usage: [],
			quota: [{ quota_pages_used: 0, quota_minutes_used: 0 }],
		});
	});

	it("forbids non-admins and changes nothing", async () => {
		const { env, owner } = await setup();
		await putJson(
			env.BUCKET,
			jobKeys("job-1").mistralResponse,
			pdfResult("job-1"),
		);

		expect((await reproduce(env, owner)).status).toBe(403);

		expect(await state(env)).toEqual({
			jobs: [{ status: "failed", error: "mapping bug" }],
			usage: [],
			quota: [{ quota_pages_used: 0, quota_minutes_used: 0 }],
		});
		expect(await env.BUCKET.head(jobKeys("job-1").document)).toBeNull();
	});
});
