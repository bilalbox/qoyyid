import { jobKeys, json, uploadFileKey, userUploadKey } from "./http";
import { markJobFailed } from "./merge";
import {
	submitBatchAudioJob,
	submitBatchOcrJob,
	uploadFileToMistral,
} from "./mistral";
import { generatePresignedPutUrl } from "./presign";
import { exists, getJson, sha256Hex } from "./r2";
import type { Env } from "./types";
import type { User } from "./users";

function newJobId(): string {
	return crypto.randomUUID();
}

function titleFromFilename(filename: string): string {
	return filename.replace(/\.[^.]+$/, "").trim() || filename;
}

async function findExistingJob(
	env: Env,
	sha256: string,
	userId: string,
	modality: "pdf" | "audio",
): Promise<{ id: string; status: string } | null> {
	return env.DB.prepare(
		"SELECT id, status FROM jobs WHERE sha256 = ? AND user_id = ? AND modality = ? ORDER BY created_at DESC LIMIT 1",
	)
		.bind(sha256, userId, modality)
		.first<{ id: string; status: string }>();
}

// Quota is only checked once we know this isn't a free dedup hit — a user
// whose quota is exhausted can still re-fetch a document they already paid for.
function quotaExceeded(user: User, modality: "pdf" | "audio"): boolean {
	if (modality === "audio") {
		return user.quota_minutes_used >= user.quota_minutes_limit;
	}
	return user.quota_pages_used >= user.quota_pages_limit;
}

export async function handleCreateJob(
	request: Request,
	env: Env,
	ctx: { waitUntil(promise: Promise<unknown>): void },
	user: User,
): Promise<Response> {
	const contentType = request.headers.get("Content-Type") || "";
	if (!contentType.includes("multipart/form-data")) {
		return json({ error: "expected multipart/form-data with file field" }, 400);
	}

	const form = await request.formData();
	const file = form.get("file");
	if (!file || typeof file === "string") {
		return json({ error: "missing file field" }, 400);
	}

	const fileField = file as File;
	const bytes = await fileField.arrayBuffer();
	if (!bytes.byteLength) {
		return json({ error: "empty file" }, 400);
	}

	const sha256 = await sha256Hex(bytes);
	const fileKey = uploadFileKey(sha256);
	const existing = await findExistingJob(env, sha256, user.id, "pdf");

	if (existing && existing.status !== "failed") {
		return json(
			{
				job_id: existing.id,
				sha256,
				status: existing.status,
				deduplicated: true,
			},
			200,
		);
	}

	if (quotaExceeded(user, "pdf")) {
		return json(
			{ error: "quota exceeded", quota_pages_limit: user.quota_pages_limit },
			402,
		);
	}

	await env.BUCKET.put(fileKey, bytes, {
		httpMetadata: { contentType: "application/pdf" },
	});

	const jobId = newJobId();
	const title = titleFromFilename(fileField.name || sha256.slice(0, 12));
	await env.DB.prepare(
		`INSERT INTO jobs (id, user_id, sha256, file_key, status, title, modality, source_units) VALUES (?, ?, ?, ?, 'uploaded', ?, 'pdf', 0)`,
	)
		.bind(jobId, user.id, sha256, fileKey, title)
		.run();

	ctx.waitUntil(
		submitOrFail(
			env,
			{ id: jobId, modality: "pdf", file_key: fileKey, mistral_file_id: null },
			{ bytes, filename: fileField.name || "document.pdf" },
		),
	);

	return json({ job_id: jobId, sha256, status: "uploaded" }, 201);
}

export interface SubmittableJob {
	id: string;
	modality: "pdf" | "audio";
	file_key: string;
	mistral_file_id: string | null;
}

interface PdfSource {
	bytes: ArrayBuffer;
	filename: string;
}

async function readStoredPdf(env: Env, fileKey: string): Promise<PdfSource> {
	const object = await env.BUCKET.get(fileKey);
	if (!object) throw new Error("uploaded file is missing");
	return { bytes: await object.arrayBuffer(), filename: "document.pdf" };
}

async function uploadPdf(
	env: Env,
	job: SubmittableJob,
	source?: PdfSource,
): Promise<string> {
	const { bytes, filename } =
		source ?? (await readStoredPdf(env, job.file_key));
	const fileId = await uploadFileToMistral(env, bytes, filename, "ocr");
	await env.DB.prepare(
		`UPDATE jobs SET status = 'file_uploaded', mistral_file_id = ?, updated_at = datetime('now') WHERE id = ?`,
	)
		.bind(fileId, job.id)
		.run();
	return fileId;
}

/**
 * Submits a job's batch to Mistral, for both the request path and the cron's
 * resubmission. `source` spares the request path a second read from R2.
 */
export async function submitJob(
	env: Env,
	job: SubmittableJob,
	source?: PdfSource,
): Promise<void> {
	// Audio batches reference the uploaded file via a presigned GET URL embedded
	// in the batch JSONL, rather than uploading the file bytes to Mistral first.
	const batchJobId =
		job.modality === "audio"
			? await submitBatchAudioJob(env, job.id, job.file_key)
			: await submitBatchOcrJob(
					env,
					job.id,
					job.mistral_file_id ?? (await uploadPdf(env, job, source)),
				);
	await env.DB.prepare(
		`UPDATE jobs SET status = 'batch_submitted', mistral_batch_job_id = ?, updated_at = datetime('now') WHERE id = ?`,
	)
		.bind(batchJobId, job.id)
		.run();
}

async function submitOrFail(
	env: Env,
	job: SubmittableJob,
	source?: PdfSource,
): Promise<void> {
	try {
		await submitJob(env, job, source);
	} catch (e) {
		console.error("submit to mistral failed", e);
		await markJobFailed(
			env,
			job.id,
			e instanceof Error ? e.message : String(e),
		);
	}
}

export async function handleListJobs(env: Env, user: User): Promise<Response> {
	const { results } = await env.DB.prepare(
		"SELECT id, sha256, status, title, source_units, mistral_units_processed, error, created_at, updated_at FROM jobs WHERE user_id = ? ORDER BY created_at DESC",
	)
		.bind(user.id)
		.all();
	return json({ jobs: results });
}

export async function handleGetJob(
	env: Env,
	user: User,
	jobId: string,
): Promise<Response> {
	const row = await env.DB.prepare(
		"SELECT id, sha256, status, title, source_units, mistral_units_processed, error, created_at, updated_at FROM jobs WHERE id = ? AND user_id = ?",
	)
		.bind(jobId, user.id)
		.first();

	if (!row) return json({ error: "not found" }, 404);
	return json(row);
}

export async function handleGetDocx(
	env: Env,
	user: User,
	jobId: string,
): Promise<Response> {
	const row = await env.DB.prepare(
		"SELECT status FROM jobs WHERE id = ? AND user_id = ?",
	)
		.bind(jobId, user.id)
		.first<{ status: string }>();
	if (!row) return json({ error: "not found" }, 404);
	if (row.status !== "done") {
		return json({ error: "not ready", status: row.status }, 409);
	}
	const obj = await env.BUCKET.get(jobKeys(jobId).docx);
	if (!obj) return json({ error: "docx missing" }, 404);
	return new Response(obj.body, {
		headers: {
			"Content-Type":
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			"Content-Disposition": `attachment; filename="${jobId}.docx"`,
		},
	});
}

export async function handleGetDocument(
	env: Env,
	user: User,
	jobId: string,
): Promise<Response> {
	const row = await env.DB.prepare(
		"SELECT status FROM jobs WHERE id = ? AND user_id = ?",
	)
		.bind(jobId, user.id)
		.first<{ status: string }>();
	if (!row) return json({ error: "not found" }, 404);
	if (row.status !== "done") {
		return json({ error: "not ready", status: row.status }, 409);
	}
	const doc = await getJson(env.BUCKET, jobKeys(jobId).document);
	if (!doc) return json({ error: "document missing" }, 404);
	return json(doc);
}

/**
 * A fresh upload URL for a job whose browser upload never finished. Bumping
 * updated_at keeps the cron sweep from expiring it mid-upload. Returns null if
 * the job has since moved on.
 */
async function resumeAudioUpload(
	env: Env,
	jobId: string,
	fileKey: string,
	contentType: string,
): Promise<string | null> {
	const bumped = await env.DB.prepare(
		"UPDATE jobs SET file_key = ?, updated_at = datetime('now') WHERE id = ? AND status = 'uploading'",
	)
		.bind(fileKey, jobId)
		.run();
	if (bumped.meta.changes !== 1) return null;
	return generatePresignedPutUrl(env, fileKey, contentType);
}

export async function handleCreateAudioUpload(
	request: Request,
	env: Env,
	user: User,
): Promise<Response> {
	const body = await request
		.json<{ sha256?: string; filename?: string; contentType?: string }>()
		.catch(
			() =>
				({}) as { sha256?: string; filename?: string; contentType?: string },
		);
	const { sha256, filename, contentType } = body;

	if (!sha256 || !filename || !contentType) {
		return json({ error: "missing sha256, filename, or contentType" }, 400);
	}
	// It becomes part of a storage key, and the URL signed for it allows writes.
	if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
		return json({ error: "invalid sha256" }, 400);
	}

	const extensionByContentType: Record<string, string> = {
		"audio/mpeg": "mp3",
		"audio/wav": "wav",
		"audio/x-m4a": "m4a",
		"audio/mp4": "m4a",
		"audio/flac": "flac",
		"audio/ogg": "ogg",
	};
	const extension = extensionByContentType[contentType];
	if (!extension) {
		return json({ error: `unsupported content type: ${contentType}` }, 400);
	}

	const fileKey = userUploadKey(user.id, sha256, extension);
	const existing = await findExistingJob(env, sha256, user.id, "audio");

	if (existing?.status === "uploading") {
		const resumed = await resumeAudioUpload(
			env,
			existing.id,
			fileKey,
			contentType,
		);
		if (resumed) {
			return json({
				job_id: existing.id,
				sha256,
				uploadUrl: resumed,
				status: "uploading",
			});
		}
	}

	if (existing && existing.status !== "failed") {
		return json(
			{
				job_id: existing.id,
				sha256,
				status: existing.status,
				deduplicated: true,
			},
			200,
		);
	}

	if (quotaExceeded(user, "audio")) {
		return json(
			{
				error: "quota exceeded",
				quota_minutes_limit: user.quota_minutes_limit,
			},
			402,
		);
	}

	const jobId = newJobId();
	const title = titleFromFilename(filename);
	await env.DB.prepare(
		`INSERT INTO jobs (id, user_id, sha256, file_key, status, title, modality, source_units) VALUES (?, ?, ?, ?, 'uploading', ?, 'audio', 0)`,
	)
		.bind(jobId, user.id, sha256, fileKey, title)
		.run();

	const uploadUrl = await generatePresignedPutUrl(env, fileKey, contentType);
	return json({ job_id: jobId, sha256, uploadUrl, status: "uploading" }, 201);
}

export async function handleStartAudioJob(
	env: Env,
	ctx: { waitUntil(promise: Promise<unknown>): void },
	user: User,
	jobId: string,
): Promise<Response> {
	const job = await env.DB.prepare(
		"SELECT id, status, file_key FROM jobs WHERE id = ? AND user_id = ? AND modality = 'audio'",
	)
		.bind(jobId, user.id)
		.first<{ id: string; status: string; file_key: string }>();

	if (!job) return json({ error: "job not found" }, 404);
	if (job.status !== "uploading")
		return json({ error: `invalid status: ${job.status}` }, 400);

	if (!(await exists(env.BUCKET, job.file_key))) {
		return json(
			{
				error:
					"upload not found — PUT to the presigned URL before starting the job",
			},
			409,
		);
	}

	// Conditional, so that of two concurrent starts only one submits.
	const started = await env.DB.prepare(
		"UPDATE jobs SET status = 'uploaded', updated_at = datetime('now') WHERE id = ? AND status = 'uploading'",
	)
		.bind(jobId)
		.run();
	if (started.meta.changes !== 1)
		return json({ error: "invalid status: uploaded" }, 400);

	ctx.waitUntil(
		submitOrFail(env, {
			id: jobId,
			modality: "audio",
			file_key: job.file_key,
			mistral_file_id: null,
		}),
	);

	return json({ success: true, status: "uploaded" });
}
