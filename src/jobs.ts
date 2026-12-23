import { jobKeys, json, MAX_PDF_BYTES, userUploadKey } from "./http";
import {
	type JobForBuild,
	MAX_ATTEMPTS,
	markJobFailed,
	rebuildJob,
} from "./merge";
import {
	type MistralBatchResultLine,
	submitBatchAudioJob,
	submitBatchOcrJob,
} from "./mistral";
import { generatePresignedPutUrl } from "./presign";
import { getJson } from "./r2";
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

const MAX_JOBS_IN_PROGRESS = 3;

// Both sit inside the guarded insert, where `users` is the row being checked.
const IN_PROGRESS =
	"jobs.user_id = users.id AND jobs.status NOT IN ('done', 'failed')";
const QUOTA_COLUMNS = {
	pdf: { used: "quota_pages_used", limit: "quota_pages_limit" },
	audio: { used: "quota_minutes_used", limit: "quota_minutes_limit" },
} as const;

/**
 * True while the user is under both the cap on jobs in progress and the quota,
 * where each job in progress counts as at least one page or minute, its real
 * size being unknown until Mistral reports it. Binds: the cap, the modality.
 */
function withinLimits(modality: "pdf" | "audio"): string {
	const { used, limit } = QUOTA_COLUMNS[modality];
	return `(SELECT COUNT(*) FROM jobs WHERE ${IN_PROGRESS}) < ?
       AND users.${used} + (SELECT COUNT(*) FROM jobs WHERE ${IN_PROGRESS} AND jobs.modality = ?) < users.${limit}`;
}

/** Says which of the conditions of withinLimits refused the user. */
async function limitRefusal(
	env: Env,
	user: User,
	modality: "pdf" | "audio",
): Promise<Response> {
	const running = await env.DB.prepare(
		"SELECT COUNT(*) AS count FROM jobs WHERE user_id = ? AND status NOT IN ('done', 'failed')",
	)
		.bind(user.id)
		.first<{ count: number }>();
	if ((running?.count ?? 0) >= MAX_JOBS_IN_PROGRESS) {
		return json(
			{
				error: "too many jobs in progress",
				max_in_progress: MAX_JOBS_IN_PROGRESS,
			},
			429,
		);
	}
	const { limit } = QUOTA_COLUMNS[modality];
	return json({ error: "quota exceeded", [limit]: user[limit] }, 402);
}

interface NewJob {
	id: string;
	sha256: string;
	fileKey: string;
	title: string;
	modality: "pdf" | "audio";
}

/**
 * Inserts the job if the user is within limits. Returns null once inserted,
 * otherwise the refusal. Only call this once the upload is known not to be a
 * free dedup hit — a user whose quota is exhausted can still re-fetch a document
 * they already paid for.
 */
async function insertJobWithinLimits(
	env: Env,
	user: User,
	job: NewJob,
): Promise<Response | null> {
	// One statement, so that parallel requests cannot all pass the checks.
	const inserted = await env.DB.prepare(
		`INSERT INTO jobs (id, user_id, sha256, file_key, status, title, modality, source_units)
     SELECT ?, users.id, ?, ?, 'uploading', ?, ?, 0 FROM users
     WHERE users.id = ?
       AND ${withinLimits(job.modality)}`,
	)
		.bind(
			job.id,
			job.sha256,
			job.fileKey,
			job.title,
			job.modality,
			user.id,
			MAX_JOBS_IN_PROGRESS,
			job.modality,
		)
		.run();
	if (inserted.meta.changes === 1) return null;
	return limitRefusal(env, user, job.modality);
}

export interface SubmittableJob {
	id: string;
	modality: "pdf" | "audio";
	file_key: string;
	mistral_file_id: string | null;
}

/**
 * Submits a job's batch to Mistral, for both the request path and the cron's
 * resubmission.
 */
export async function submitJob(env: Env, job: SubmittableJob): Promise<void> {
	const batchJobId =
		job.modality === "audio"
			? await submitBatchAudioJob(env, job.id, job.file_key)
			: await submitBatchOcrJob(env, job.id, job);
	await env.DB.prepare(
		`UPDATE jobs SET status = 'batch_submitted', mistral_batch_job_id = ?, updated_at = datetime('now') WHERE id = ?`,
	)
		.bind(batchJobId, job.id)
		.run();
}

async function submitOrFail(env: Env, job: SubmittableJob): Promise<void> {
	try {
		await submitJob(env, job);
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
async function resumeUpload(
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

interface Upload {
	sha256: string;
	filename: string;
	fileKey: string;
	contentType: string;
	modality: "pdf" | "audio";
}

/** Answers with a URL for the browser to upload to, unless one is not needed. */
async function createUpload(
	env: Env,
	user: User,
	{ sha256, filename, fileKey, contentType, modality }: Upload,
): Promise<Response> {
	const existing = await findExistingJob(env, sha256, user.id, modality);

	if (existing?.status === "uploading") {
		const resumed = await resumeUpload(env, existing.id, fileKey, contentType);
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

	const jobId = newJobId();
	const refusal = await insertJobWithinLimits(env, user, {
		id: jobId,
		sha256,
		fileKey,
		title: titleFromFilename(filename),
		modality,
	});
	if (refusal) return refusal;

	const uploadUrl = await generatePresignedPutUrl(env, fileKey, contentType);
	return json({ job_id: jobId, sha256, uploadUrl, status: "uploading" }, 201);
}

async function readBody<T>(request: Request): Promise<Partial<T>> {
	const body = await request.json<T>().catch(() => null);
	return body ?? {};
}

// The hash becomes part of a storage key, and its signed URL allows writes.
function isSha256(value: unknown): boolean {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export async function handleCreateAudioUpload(
	request: Request,
	env: Env,
	user: User,
): Promise<Response> {
	const { sha256, filename, contentType } = await readBody<{
		sha256: string;
		filename: string;
		contentType: string;
	}>(request);

	if (!sha256 || !filename || !contentType) {
		return json({ error: "missing sha256, filename, or contentType" }, 400);
	}
	if (!isSha256(sha256)) return json({ error: "invalid sha256" }, 400);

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

	return createUpload(env, user, {
		sha256,
		filename,
		contentType,
		fileKey: userUploadKey(user.id, sha256, extension),
		modality: "audio",
	});
}

export async function handleCreatePdfUpload(
	request: Request,
	env: Env,
	user: User,
): Promise<Response> {
	const { sha256, filename, size } = await readBody<{
		sha256: string;
		filename: string;
		size: number;
	}>(request);

	if (!sha256 || !filename) {
		return json({ error: "missing sha256 or filename" }, 400);
	}
	if (!isSha256(sha256)) return json({ error: "invalid sha256" }, 400);
	// Only an early refusal: the stored object is what counts, at start.
	if (typeof size !== "number" || !(size <= MAX_PDF_BYTES)) {
		return json({ error: "file too large" }, 413);
	}

	return createUpload(env, user, {
		sha256,
		filename,
		contentType: "application/pdf",
		fileKey: userUploadKey(user.id, sha256, "pdf"),
		modality: "pdf",
	});
}

/** Judged on the stored object: nothing the client said about it is trusted. */
async function findPdfFault(
	env: Env,
	fileKey: string,
	size: number,
): Promise<{ error: string; status: 413 | 415 } | null> {
	if (size > MAX_PDF_BYTES) return { error: "file too large", status: 413 };
	// R2 rejects a range on an empty object.
	if (size > 0) {
		const start = await env.BUCKET.get(fileKey, {
			range: { offset: 0, length: 1024 },
		});
		if ((await start?.text())?.includes("%PDF-")) return null;
	}
	return { error: "not a pdf", status: 415 };
}

/** Fails the job, freeing its slot, and discards what was uploaded for it. */
async function rejectUpload(
	env: Env,
	jobId: string,
	fileKey: string,
	error: string,
): Promise<void> {
	// Conditional, so that a job another request has started is left alone. No
	// push notification: the uploader gets the refusal as the response.
	const failed = await env.DB.prepare(
		"UPDATE jobs SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ? AND status = 'uploading'",
	)
		.bind(error, jobId)
		.run();
	if (failed.meta.changes === 1) await env.BUCKET.delete(fileKey);
}

export async function handleStartJob(
	env: Env,
	ctx: { waitUntil(promise: Promise<unknown>): void },
	user: User,
	jobId: string,
	modality: "pdf" | "audio",
): Promise<Response> {
	const job = await env.DB.prepare(
		"SELECT id, status, file_key FROM jobs WHERE id = ? AND user_id = ? AND modality = ?",
	)
		.bind(jobId, user.id, modality)
		.first<{ id: string; status: string; file_key: string }>();

	if (!job) return json({ error: "job not found" }, 404);
	if (job.status !== "uploading")
		return json({ error: `invalid status: ${job.status}` }, 400);

	const object = await env.BUCKET.head(job.file_key);
	if (!object) {
		return json(
			{
				error:
					"upload not found — PUT to the presigned URL before starting the job",
			},
			409,
		);
	}

	if (modality === "pdf") {
		const fault = await findPdfFault(env, job.file_key, object.size);
		if (fault) {
			await rejectUpload(env, jobId, job.file_key, fault.error);
			return json({ error: fault.error }, fault.status);
		}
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
			modality,
			file_key: job.file_key,
			mistral_file_id: null,
		}),
	);

	return json({ success: true, status: "uploaded" });
}

interface OwnJob extends JobForBuild {
	status: string;
}

function findOwnJob(
	env: Env,
	userId: string,
	jobId: string,
): Promise<OwnJob | null> {
	return env.DB.prepare(
		"SELECT status, sha256, file_key, title, modality FROM jobs WHERE id = ? AND user_id = ?",
	)
		.bind(jobId, userId)
		.first<OwnJob>();
}

/** For a conditional write that changed nothing: another request got there. */
function movedOn(job: OwnJob | null): Response {
	if (!job) return json({ error: "not found" }, 404);
	return json({ error: `invalid status: ${job.status}` }, 409);
}

async function retryFromResponse(
	env: Env,
	user: User,
	jobId: string,
	job: OwnJob,
	resultLine: MistralBatchResultLine,
): Promise<Response> {
	// With no attempts left, the cron sweep returns a rebuild that was cut off
	// to 'failed' instead of polling Mistral for it.
	const claimed = await env.DB.prepare(
		"UPDATE jobs SET status = 'merging', merge_attempts = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND status = 'failed'",
	)
		.bind(MAX_ATTEMPTS, jobId, user.id)
		.run();
	if (claimed.meta.changes !== 1) {
		return movedOn(await findOwnJob(env, user.id, jobId));
	}

	try {
		await rebuildJob(env, job, jobId, resultLine);
	} catch (e) {
		console.error(`rebuild failed for job ${jobId}`, e);
		// The earlier error is kept: it is why the job failed.
		await env.DB.prepare(
			"UPDATE jobs SET status = 'failed', updated_at = datetime('now') WHERE id = ? AND status = 'merging'",
		)
			.bind(jobId)
			.run();
		return json({ error: "rebuild failed" }, 500);
	}
	return json({ success: true, status: "done" });
}

/** Why the stored upload cannot be sent to Mistral, if it cannot. */
async function findSourceFault(
	env: Env,
	{ file_key, modality }: OwnJob,
): Promise<{ error: string; status: 409 | 413 | 415 } | null> {
	const object = await env.BUCKET.head(file_key);
	if (!object) return { error: "source file missing", status: 409 };
	// A job that expired before it was started was never checked.
	return modality === "pdf" ? findPdfFault(env, file_key, object.size) : null;
}

async function retrySubmission(
	env: Env,
	ctx: { waitUntil(promise: Promise<unknown>): void },
	user: User,
	jobId: string,
	job: OwnJob,
): Promise<Response> {
	const { file_key, modality } = job;
	const fault = await findSourceFault(env, job);
	if (fault) {
		// A delete may have just taken the upload, along with the job.
		const current = await findOwnJob(env, user.id, jobId);
		return current
			? json({ error: fault.error }, fault.status)
			: movedOn(current);
	}

	// One statement, as at creation. The job does not count as in progress
	// until this claims it.
	const claimed = await env.DB.prepare(
		`UPDATE jobs SET status = 'uploaded', error = NULL, mistral_batch_job_id = NULL,
       mistral_file_id = NULL, submit_attempts = 0, merge_attempts = 0, updated_at = datetime('now')
     WHERE id = ? AND user_id = ? AND status = 'failed'
       AND EXISTS (SELECT 1 FROM users WHERE users.id = jobs.user_id
       AND ${withinLimits(modality)})`,
	)
		.bind(jobId, user.id, MAX_JOBS_IN_PROGRESS, modality)
		.run();
	if (claimed.meta.changes !== 1) {
		const current = await findOwnJob(env, user.id, jobId);
		return current?.status === "failed"
			? limitRefusal(env, user, modality)
			: movedOn(current);
	}

	ctx.waitUntil(
		submitOrFail(env, {
			id: jobId,
			modality,
			file_key,
			mistral_file_id: null,
		}),
	);
	return json({ success: true, status: "uploaded" });
}

/**
 * Tries a failed job again: from its stored Mistral response when there is one,
 * otherwise by sending the stored upload to Mistral once more.
 */
export async function handleRetryJob(
	env: Env,
	ctx: { waitUntil(promise: Promise<unknown>): void },
	user: User,
	jobId: string,
): Promise<Response> {
	const job = await findOwnJob(env, user.id, jobId);
	if (job?.status !== "failed") return movedOn(job);

	const resultLine = await getJson<MistralBatchResultLine>(
		env.BUCKET,
		jobKeys(jobId).mistralResponse,
	);
	return resultLine
		? retryFromResponse(env, user, jobId, job, resultLine)
		: retrySubmission(env, ctx, user, jobId, job);
}

/** Only called once the job's row is gone, so a failure here just leaves litter. */
async function deleteArtifacts(
	env: Env,
	jobId: string,
	fileKey: string,
): Promise<void> {
	try {
		// Older uploads are keyed by hash alone and shared between users.
		const shared = await env.DB.prepare(
			"SELECT 1 FROM jobs WHERE file_key = ? LIMIT 1",
		)
			.bind(fileKey)
			.first();
		const keys: string[] = Object.values(jobKeys(jobId));
		if (!shared) keys.push(fileKey);
		await env.BUCKET.delete(keys);
	} catch (e) {
		console.error(`could not delete the files of job ${jobId}`, e);
	}
}

/** Removes a finished job. What it cost stays in the ledger and the quota. */
export async function handleDeleteJob(
	env: Env,
	user: User,
	jobId: string,
): Promise<Response> {
	const job = await findOwnJob(env, user.id, jobId);
	if (!job) return json({ error: "not found" }, 404);

	// Both repeat the check, so that a job a retry has just claimed is left whole.
	const deletable = "id = ? AND user_id = ? AND status IN ('done', 'failed')";
	const [, deleted] = await env.DB.batch([
		env.DB.prepare(
			`UPDATE usage_events SET job_id = NULL WHERE job_id IN (SELECT id FROM jobs WHERE ${deletable})`,
		).bind(jobId, user.id),
		env.DB.prepare(`DELETE FROM jobs WHERE ${deletable}`).bind(jobId, user.id),
	]);
	if (deleted?.meta.changes !== 1) {
		return (await findOwnJob(env, user.id, jobId))
			? json({ error: "job in progress" }, 409)
			: json({ error: "not found" }, 404);
	}

	await deleteArtifacts(env, jobId, job.file_key);
	return json({ success: true });
}
