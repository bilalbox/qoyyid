import { type SubmittableJob, submitJob } from "./jobs";
import { finalizeJob, MAX_ATTEMPTS, markJobFailed } from "./merge";
import { pollBatchStatus } from "./mistral";
import { exists } from "./r2";
import type { Env } from "./types";

interface PendingJob {
	id: string;
	mistral_batch_job_id: string;
	status: string;
}

const DEAD_BATCH_STATUSES = new Set([
	"FAILED",
	"CANCELLED",
	"TIMEOUT_EXCEEDED",
]);

// The browser upload URL lasts 1 hour.
const STALE_UPLOAD =
	"status = 'uploading' AND updated_at < datetime('now', '-2 hours')";
// The request's waitUntil work is cancelled 30 seconds after the response.
const STALE_SUBMISSION =
	"status IN ('uploaded', 'file_uploaded') AND mistral_batch_job_id IS NULL AND updated_at < datetime('now', '-15 minutes')";
// Cron runs last at most 15 minutes, so no live run still holds such a job.
const STALE_MERGE =
	"status = 'merging' AND updated_at < datetime('now', '-20 minutes')";

// True when this run won the transition; a job that has moved on is left alone.
async function claim(
	env: Env,
	sql: string,
	...params: string[]
): Promise<boolean> {
	const { meta } = await env.DB.prepare(sql)
		.bind(...params)
		.run();
	return meta.changes === 1;
}

async function failIf(
	env: Env,
	jobId: string,
	condition: string,
	error: string,
): Promise<void> {
	const failed = await claim(
		env,
		`UPDATE jobs SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ? AND ${condition}`,
		error,
		jobId,
	);
	// Repeats the write, but is what notifies the user.
	if (failed) await markJobFailed(env, jobId, error);
}

async function sweepUpload(env: Env, job: SubmittableJob): Promise<void> {
	await failIf(env, job.id, STALE_UPLOAD, "upload was never completed");
}

async function sweepSubmission(env: Env, job: SubmittableJob): Promise<void> {
	await failIf(
		env,
		job.id,
		`${STALE_SUBMISSION} AND submit_attempts >= ${MAX_ATTEMPTS}`,
		`could not submit to Mistral after ${MAX_ATTEMPTS} retries`,
	);
	const claimed = await claim(
		env,
		`UPDATE jobs SET submit_attempts = submit_attempts + 1, updated_at = datetime('now') WHERE id = ? AND ${STALE_SUBMISSION} AND submit_attempts < ${MAX_ATTEMPTS}`,
		job.id,
	);
	if (!claimed) return;

	// Without a Mistral file id, the submission still needs the object in R2.
	if (!job.mistral_file_id && !(await exists(env.BUCKET, job.file_key))) {
		await markJobFailed(env, job.id, "uploaded file is missing");
		return;
	}
	// A throw here leaves the job stale again, for a later run to retry.
	await submitJob(env, job);
}

async function sweepMerge(env: Env, job: SubmittableJob): Promise<void> {
	await failIf(
		env,
		job.id,
		`${STALE_MERGE} AND merge_attempts >= ${MAX_ATTEMPTS}`,
		`processing was interrupted ${MAX_ATTEMPTS} times`,
	);
	await claim(
		env,
		`UPDATE jobs SET status = 'batch_running', updated_at = datetime('now') WHERE id = ? AND ${STALE_MERGE} AND merge_attempts < ${MAX_ATTEMPTS}`,
		job.id,
	);
}

const SWEEPS: Record<string, typeof sweepUpload> = {
	uploading: sweepUpload,
	uploaded: sweepSubmission,
	file_uploaded: sweepSubmission,
	merging: sweepMerge,
};

/** Moves jobs abandoned by a browser or a killed Worker on to a visible state. */
async function sweepStaleJobs(env: Env): Promise<void> {
	const { results } = await env.DB.prepare(
		"SELECT id, status, modality, file_key, mistral_file_id FROM jobs WHERE status IN ('uploading', 'uploaded', 'file_uploaded', 'merging')",
	).all<SubmittableJob & { status: string }>();

	await Promise.allSettled(
		results.map(async (job) => {
			try {
				await SWEEPS[job.status]?.(env, job);
			} catch (e) {
				console.error(`sweep failed for job ${job.id}`, e);
			}
		}),
	);
}

/**
 * Polls Mistral for jobs in batch_submitted/batch_running status and
 * advances their lifecycle. Runs on a Cloudflare Cron Trigger (wrangler.toml
 * [triggers]) rather than being driven by client polling, since Mistral's
 * batch API has no push/webhook notification and the client only reads job
 * status, never drives server-side transitions.
 */
async function pollOne(env: Env, job: PendingJob): Promise<void> {
	try {
		const batchStatus = await pollBatchStatus(env, job.mistral_batch_job_id);
		if (batchStatus.status === "SUCCESS") {
			await finalizeJob(env, job.id, batchStatus);
		} else if (DEAD_BATCH_STATUSES.has(batchStatus.status)) {
			await markJobFailed(
				env,
				job.id,
				`Mistral batch job ${batchStatus.status.toLowerCase()}`,
			);
		} else if (
			batchStatus.status === "RUNNING" &&
			job.status !== "batch_running"
		) {
			await env.DB.prepare(
				`UPDATE jobs SET status = 'batch_running', updated_at = datetime('now') WHERE id = ? AND status = 'batch_submitted'`,
			)
				.bind(job.id)
				.run();
		}
	} catch (e) {
		console.error(`poll failed for job ${job.id}`, e);
	}
}

export async function pollPendingBatches(env: Env): Promise<void> {
	// First, so a merge handed back by the sweep is polled in this same run.
	await sweepStaleJobs(env);

	const { results } = await env.DB.prepare(
		"SELECT id, mistral_batch_job_id, status FROM jobs WHERE status IN ('batch_submitted', 'batch_running') AND mistral_batch_job_id IS NOT NULL",
	).all<PendingJob>();

	// Independent jobs — poll and finalize them in parallel rather than one
	// Mistral round-trip at a time (matters as pending-job count grows, given
	// Cloudflare scheduled handlers have a wall-clock execution budget).
	await Promise.allSettled(results.map((job) => pollOne(env, job)));
}
