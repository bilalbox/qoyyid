import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { sha256Hex } from "../src/r2";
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
import { MISTRAL } from "./helpers/mistral";

const PDF = "%PDF-1.4 test";
const HASH = "0123456789abcdef".repeat(4);

function stubSubmission() {
	let uploads = 0;
	return stubFetch({
		[`POST ${MISTRAL}/files`]: () => Response.json({ id: `file-${++uploads}` }),
		[`POST ${MISTRAL}/batch/jobs`]: () => Response.json({ id: "batch-1" }),
	});
}

/** Parses the single-line JSONL batch input from its upload request. */
async function batchLine(upload: Request | undefined) {
	const form = (await upload?.formData()) as FormData;
	expect(form.get("purpose")).toBe("batch");
	return JSON.parse(await (form.get("file") as File).text());
}

async function send(env: Env, path: string, init: RequestInit) {
	const ctx = createTestContext();
	const res = await worker.fetch(
		new Request(`http://localhost${path}`, init),
		env,
		ctx,
	);
	await ctx.flush();
	return res;
}

function postPdf(env: Env, headers: HeadersInit) {
	const body = new FormData();
	body.append("file", new File([PDF], "lesson.pdf"));
	return send(env, "/jobs", { method: "POST", headers, body });
}

function jobs(env: Env) {
	return selectAll(env, "SELECT * FROM jobs");
}

function postAudio(env: Env, headers: HeadersInit, sha256: unknown) {
	return send(env, "/jobs/audio-upload", {
		method: "POST",
		headers,
		body: JSON.stringify({
			sha256,
			filename: "lesson.mp3",
			contentType: "audio/mpeg",
		}),
	});
}

async function uploadKeys(env: Env) {
	const { objects } = await env.BUCKET.list({ prefix: "uploads/" });
	return objects.map((object) => object.key);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("job routes", () => {
	it("creates a PDF job, stores the upload and submits an OCR batch", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		const requests = stubSubmission();
		const sha256 = await sha256Hex(new TextEncoder().encode(PDF).buffer);

		const res = await postPdf(env, auth);

		expect(res.status).toBe(201);
		const { job_id } = (await res.json()) as { job_id: string };
		expect(await jobs(env)).toEqual([
			expect.objectContaining({
				id: job_id,
				user_id: "user-1",
				sha256,
				file_key: `uploads/${sha256}.pdf`,
				status: "batch_submitted",
				title: "lesson",
				modality: "pdf",
				mistral_file_id: "file-1",
				mistral_batch_job_id: "batch-1",
			}),
		]);
		const stored = await env.BUCKET.get(`uploads/${sha256}.pdf`);
		expect(await stored?.text()).toBe(PDF);

		expect(requests).toHaveLength(3);
		const [pdfUpload, batchUpload, batchJob] = requests;
		const pdfForm = await pdfUpload?.formData();
		expect(pdfForm?.get("purpose")).toBe("ocr");
		const line = await batchLine(batchUpload);
		expect(line.custom_id).toBe(job_id);
		expect(line.body.document).toEqual({ type: "file", file_id: "file-1" });
		expect(await batchJob?.json()).toEqual({
			input_files: ["file-2"],
			model: "mistral-ocr-latest",
			endpoint: "/v1/ocr",
			timeout_hours: 24,
		});
	});

	it("marks the job failed when Mistral rejects the submission", async () => {
		const env = createTestEnv();
		vi.spyOn(console, "error").mockImplementation(() => {});
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		stubFetch({
			[`POST ${MISTRAL}/files`]: () => new Response("nope", { status: 500 }),
		});

		await postPdf(env, auth);

		expect(await jobs(env)).toEqual([
			expect.objectContaining({
				status: "failed",
				error: "Mistral API POST /files: HTTP 500: nope",
			}),
		]);
	});

	it("deduplicates the same file without resubmitting it", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		const requests = stubSubmission();

		const first = (await (await postPdf(env, auth)).json()) as object;
		const res = await postPdf(env, auth);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			...first,
			status: "batch_submitted",
			deduplicated: true,
		});
		expect(await jobs(env)).toHaveLength(1);
		expect(requests).toHaveLength(3);
	});

	it("rejects an upload with 402 when the page quota is used up", async () => {
		const env = createTestEnv();
		await seedUser(env, { quota_pages_limit: 5, quota_pages_used: 5 });
		const auth = await seedSession(env, "user-1");
		const requests = stubSubmission();

		const res = await postPdf(env, auth);

		expect(res.status).toBe(402);
		expect(await jobs(env)).toEqual([]);
		expect(await uploadKeys(env)).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("rejects audio until an admin grants minutes", async () => {
		const env = createTestEnv();
		await seedUser(env, { quota_minutes_limit: 0 });
		await seedUser(env, { id: "admin-1", is_admin: 1 });
		const auth = await seedSession(env, "user-1");
		const admin = await seedSession(env, "admin-1");

		const refused = await postAudio(env, auth, HASH);

		expect(refused.status).toBe(402);
		expect(await jobs(env)).toEqual([]);

		await send(env, "/admin/api/users/user-1/quota", {
			method: "POST",
			headers: admin,
			body: JSON.stringify({ quota_minutes_limit: 10 }),
		});
		const accepted = await postAudio(env, auth, HASH);

		expect(accepted.status).toBe(201);
		expect(await jobs(env)).toEqual([
			expect.objectContaining({ status: "uploading", modality: "audio" }),
		]);
	});

	it("signs an ogg upload and stores it under an .ogg key", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");

		const res = await send(env, "/jobs/audio-upload", {
			method: "POST",
			headers: auth,
			body: JSON.stringify({
				sha256: HASH,
				filename: "lesson.ogg",
				contentType: "audio/ogg",
			}),
		});

		expect(res.status).toBe(201);
		const { uploadUrl } = (await res.json()) as { uploadUrl: string };
		expect(new URL(uploadUrl).pathname).toContain(`uploads/user-1/${HASH}.ogg`);
		expect(await selectAll(env, "SELECT file_key FROM jobs")).toEqual([
			{ file_key: `uploads/user-1/${HASH}.ogg` },
		]);
	});

	it("returns 404 for another user's job", async () => {
		const env = createTestEnv();
		await seedUser(env);
		await seedUser(env, { id: "user-2" });
		await seedJob(env, { status: "done" });
		await env.BUCKET.put("jobs/job-1/document.json", "{}");
		const owner = await seedSession(env, "user-1");
		const other = await seedSession(env, "user-2");

		for (const path of ["/jobs/job-1", "/jobs/job-1/document"]) {
			expect((await send(env, path, { headers: other })).status).toBe(404);
			expect((await send(env, path, { headers: owner })).status).toBe(200);
		}
		const list = await send(env, "/jobs", { headers: other });
		expect(await list.json()).toEqual({ jobs: [] });
	});

	it("refuses to start an audio job before the object is uploaded", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		await seedJob(env, {
			modality: "audio",
			status: "uploading",
			file_key: "uploads/abc123.mp3",
			mistral_batch_job_id: null,
		});
		const requests = stubSubmission();

		const res = await send(env, "/jobs/job-1/start-audio", {
			method: "POST",
			headers: auth,
		});

		expect(res.status).toBe(409);
		expect(await jobs(env)).toEqual([
			expect.objectContaining({
				status: "uploading",
				mistral_batch_job_id: null,
			}),
		]);
		expect(requests).toEqual([]);
	});

	it("starts an uploaded audio job with a presigned file URL", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		await seedJob(env, {
			modality: "audio",
			status: "uploading",
			file_key: "uploads/abc123.mp3",
			mistral_batch_job_id: null,
		});
		await env.BUCKET.put("uploads/abc123.mp3", "audio");
		const requests = stubSubmission();

		await send(env, "/jobs/job-1/start-audio", {
			method: "POST",
			headers: auth,
		});

		expect(await jobs(env)).toEqual([
			expect.objectContaining({
				status: "batch_submitted",
				mistral_batch_job_id: "batch-1",
			}),
		]);
		const [batchUpload, batchJob] = requests;
		const line = await batchLine(batchUpload);
		expect(line.custom_id).toBe("job-1");
		expect(new URL(line.body.file_url).pathname).toContain(
			"uploads/abc123.mp3",
		);
		expect(await batchJob?.json()).toEqual(
			expect.objectContaining({ endpoint: "/v1/audio/transcriptions" }),
		);
	});

	it("gives an interrupted audio upload a new URL for the same job", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		// A row from before keys were scoped by user.
		await seedJob(env, {
			sha256: HASH,
			modality: "audio",
			status: "uploading",
			file_key: `uploads/${HASH}.mp3`,
			mistral_batch_job_id: null,
		});
		await env.DB.prepare(
			"UPDATE jobs SET updated_at = datetime('now', '-1 day')",
		).run();

		const res = await send(env, "/jobs/audio-upload", {
			method: "POST",
			headers: auth,
			body: JSON.stringify({
				sha256: HASH,
				filename: "lesson.mp3",
				contentType: "audio/mpeg",
			}),
		});

		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, string>;
		expect(body).toEqual({
			job_id: "job-1",
			sha256: HASH,
			uploadUrl: expect.stringContaining(`uploads/user-1/${HASH}.mp3`),
			status: "uploading",
		});
		expect(
			await selectAll(
				env,
				"SELECT id, file_key, updated_at > datetime('now', '-1 minute') AS bumped FROM jobs",
			),
		).toEqual([
			{ id: "job-1", file_key: `uploads/user-1/${HASH}.mp3`, bumped: 1 },
		]);
	});

	it("submits once when an audio job is started twice at once", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		await seedJob(env, {
			modality: "audio",
			status: "uploading",
			file_key: "uploads/abc123.mp3",
			mistral_batch_job_id: null,
		});
		await env.BUCKET.put("uploads/abc123.mp3", "audio");
		const requests = stubSubmission();
		const start = () =>
			send(env, "/jobs/job-1/start-audio", { method: "POST", headers: auth });

		const responses = await Promise.all([start(), start()]);

		expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
		expect(requests.filter((r) => r.url.endsWith("/batch/jobs"))).toHaveLength(
			1,
		);
		expect(await jobs(env)).toEqual([
			expect.objectContaining({ status: "batch_submitted" }),
		]);
	});

	it.each([
		["malformed", "z".repeat(64)],
		["uppercase", HASH.toUpperCase()],
		["short", HASH.slice(1)],
		["path-like", `../jobs/${HASH}`],
		["not a string", [HASH]],
	])("rejects a %s sha256 without creating a job", async (_name, sha256) => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");

		const res = await postAudio(env, auth, sha256);

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid sha256" });
		expect(await jobs(env)).toEqual([]);
	});

	it("gives two users with the same hash different keys", async () => {
		const env = createTestEnv();
		const urls: string[] = [];
		for (const id of ["user-1", "user-2"]) {
			await seedUser(env, { id });
			const res = await postAudio(env, await seedSession(env, id), HASH);
			urls.push(((await res.json()) as { uploadUrl: string }).uploadUrl);
		}

		expect(
			await selectAll(env, "SELECT file_key FROM jobs ORDER BY user_id"),
		).toEqual([
			{ file_key: `uploads/user-1/${HASH}.mp3` },
			{ file_key: `uploads/user-2/${HASH}.mp3` },
		]);
		expect(urls[0]).toContain(`uploads/user-1/${HASH}.mp3`);
		expect(urls[1]).toContain(`uploads/user-2/${HASH}.mp3`);
	});

	it("still serves a finished job stored under an old-format key", async () => {
		const env = createTestEnv();
		await seedUser(env);
		const auth = await seedSession(env, "user-1");
		await seedJob(env, {
			sha256: HASH,
			status: "done",
			modality: "audio",
			file_key: `uploads/${HASH}.mp3`,
		});
		await env.BUCKET.put("jobs/job-1/output.docx", "docx bytes");

		const res = await send(env, "/jobs/job-1/docx", { headers: auth });
		const again = await postAudio(env, auth, HASH);

		expect(await res.text()).toBe("docx bytes");
		expect(await again.json()).toEqual(
			expect.objectContaining({ job_id: "job-1", deduplicated: true }),
		);
		expect(await selectAll(env, "SELECT file_key FROM jobs")).toEqual([
			{ file_key: `uploads/${HASH}.mp3` },
		]);
	});
});

function postPdfNamed(env: Env, headers: HeadersInit, content: string) {
	const body = new FormData();
	body.append("file", new File([content], "lesson.pdf"));
	return send(env, "/jobs", { method: "POST", headers, body });
}

/** Seeds one job per entry, each with its own id and hash. */
async function seedJobs(env: Env, ...entries: Partial<JobRow>[]) {
	for (const [i, entry] of entries.entries()) {
		await seedJob(env, { id: `seed-${i}`, sha256: `seed-${i}`, ...entry });
	}
}

async function setupLimits(user: Partial<User> = {}) {
	const env = createTestEnv();
	await seedUser(env, user);
	const auth = await seedSession(env, "user-1");
	const requests = stubSubmission();
	return { env, auth, requests };
}

/**
 * Holds each dedup lookup until `count` have arrived, so that parallel creates
 * reach the limit checks together, as they can against real D1. Without this the
 * in-memory database lets each request finish before the next one gets there.
 */
function alignLookups(env: Env, count: number) {
	const prepare = env.DB.prepare.bind(env.DB);
	const { promise: allArrived, resolve } = Promise.withResolvers<void>();
	let arrived = 0;
	vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
		const statement = prepare(sql);
		if (!sql.includes("WHERE sha256 = ?")) return statement;
		const bind = (...args: unknown[]) => {
			const bound = statement.bind(...args);
			const first = async () => {
				if (++arrived === count) resolve();
				await allArrived;
				return bound.first();
			};
			return { first } as unknown as D1PreparedStatement;
		};
		return { bind } as unknown as D1PreparedStatement;
	});
}

const AUDIO_UPLOADING: Partial<JobRow> = {
	modality: "audio",
	status: "uploading",
	mistral_batch_job_id: null,
};

const CAP_REFUSAL = { error: "too many jobs in progress", max_in_progress: 3 };

describe("limits on jobs in progress", () => {
	it("refuses a fourth job with 429 and stores nothing", async () => {
		const { env, auth, requests } = await setupLimits();
		await seedJobs(env, {}, { status: "uploaded" }, { status: "merging" });

		const pdf = await postPdf(env, auth);
		const audio = await postAudio(env, auth, HASH);

		for (const res of [pdf, audio]) {
			expect(res.status).toBe(429);
			expect(await res.json()).toEqual(CAP_REFUSAL);
		}
		expect(await jobs(env)).toHaveLength(3);
		expect(await uploadKeys(env)).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("counts both modalities toward the cap", async () => {
		const { env, auth } = await setupLimits();
		await seedJobs(env, {}, AUDIO_UPLOADING);

		expect((await postPdf(env, auth)).status).toBe(201);
		expect((await postAudio(env, auth, HASH)).status).toBe(429);
	});

	it("lets only one of several parallel creates take the last slot", async () => {
		const { env, auth } = await setupLimits();
		await seedJobs(env, {}, {});
		alignLookups(env, 3);

		const responses = await Promise.all(
			["%PDF a", "%PDF b", "%PDF c"].map((content) =>
				postPdfNamed(env, auth, content),
			),
		);

		expect(responses.map((r) => r.status).sort()).toEqual([201, 429, 429]);
		expect(await jobs(env)).toHaveLength(3);
		expect(await uploadKeys(env)).toHaveLength(1);
	});

	it.each([
		[
			"pdf",
			{ quota_pages_limit: 5, quota_pages_used: 4 },
			{},
			{ error: "quota exceeded", quota_pages_limit: 5 },
		],
		[
			"audio",
			{ quota_minutes_limit: 5, quota_minutes_used: 4 },
			AUDIO_UPLOADING,
			{ error: "quota exceeded", quota_minutes_limit: 5 },
		],
	])(
		"holds the last %s unit for the job in progress",
		async (modality, quota, job, body) => {
			const { env, auth } = await setupLimits(quota);
			await seedJobs(env, job);

			const res =
				modality === "pdf"
					? await postPdf(env, auth)
					: await postAudio(env, auth, HASH);

			expect(res.status).toBe(402);
			expect(await res.json()).toEqual(body);
			expect(await jobs(env)).toHaveLength(1);
			expect(await uploadKeys(env)).toEqual([]);
		},
	);

	it("does not hold page quota for an audio job in progress", async () => {
		const { env, auth } = await setupLimits({
			quota_pages_limit: 5,
			quota_pages_used: 4,
		});
		await seedJobs(env, AUDIO_UPLOADING);

		expect((await postPdf(env, auth)).status).toBe(201);
	});

	it("frees the slot and the quota of finished and failed jobs", async () => {
		const { env, auth } = await setupLimits({ quota_pages_limit: 1 });
		await seedJobs(
			env,
			{ status: "done" },
			{ status: "done" },
			{ status: "failed" },
			{ status: "failed" },
		);

		expect((await postPdf(env, auth)).status).toBe(201);
	});

	it("ignores another user's jobs", async () => {
		const { env, auth } = await setupLimits({ quota_pages_limit: 1 });
		await seedUser(env, { id: "user-2" });
		await seedJobs(
			env,
			{ user_id: "user-2" },
			{ user_id: "user-2" },
			{ user_id: "user-2" },
		);

		expect((await postPdf(env, auth)).status).toBe(201);
	});

	it("still returns a dedup hit and resumes an audio upload at the cap", async () => {
		const { env, auth } = await setupLimits({
			quota_pages_limit: 0,
			quota_minutes_limit: 0,
		});
		const pdfHash = await sha256Hex(new TextEncoder().encode(PDF).buffer);
		await seedJobs(
			env,
			{ sha256: pdfHash },
			{ ...AUDIO_UPLOADING, sha256: HASH },
			{},
		);

		const pdf = await postPdf(env, auth);
		const audio = await postAudio(env, auth, HASH);

		expect(pdf.status).toBe(200);
		expect(await pdf.json()).toEqual(
			expect.objectContaining({ job_id: "seed-0", deduplicated: true }),
		);
		expect(audio.status).toBe(200);
		expect(await audio.json()).toEqual(
			expect.objectContaining({
				job_id: "seed-1",
				uploadUrl: expect.stringContaining(`uploads/user-1/${HASH}.mp3`),
			}),
		);
		expect(await jobs(env)).toHaveLength(3);
	});

	it("fails the job, freeing its slot, when the upload cannot be stored", async () => {
		const { env, auth, requests } = await setupLimits();
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(env.BUCKET, "put").mockRejectedValueOnce(new Error("R2 is down"));

		const res = await postPdf(env, auth);

		expect(res.status).toBe(500);
		expect(await jobs(env)).toEqual([
			expect.objectContaining({
				status: "failed",
				error: "could not store the uploaded file",
			}),
		]);
		expect(requests).toEqual([]);
	});
});
