import { documentToDocxBuffer } from "./docx-export";
import { notifyUser } from "./fcm";
import { jobKeys } from "./http";
import {
	fetchBatchErrors,
	fetchBatchResult,
	type MistralBatchJobStatus,
	type MistralBatchResultLine,
} from "./mistral";
import {
	classifyMatnSharh,
	mapMistralAudioToQoyyidPage,
	mapMistralPageToQoyyidPage,
	stripRunningHeaders,
} from "./mistral-mapping";
import { normalizeDocument } from "./normalize";
import { putBytes, putJson } from "./r2";
import type { Document, Env, Page } from "./types";
import { chargeStatements } from "./usage";

/** Tries allowed for each recoverable stage before a job is failed for good. */
export const MAX_ATTEMPTS = 3;

interface JobForMerge {
	id: string;
	user_id: string;
	sha256: string;
	file_key: string;
	title: string | null;
	mistral_batch_job_id: string | null;
	modality: "pdf" | "audio";
	merge_attempts: number;
}

export interface JobForBuild {
	file_key: string;
	sha256: string;
	title: string | null;
	modality: "pdf" | "audio";
}

/**
 * Maps a stored/fetched Mistral batch result line into qoyyid's Document
 * schema and builds the matching .docx. Pure (no R2/DB writes) so both the
 * original finalizeJob path and the admin "reproduce document.json" action
 * can share it and stay in sync.
 */
export async function buildDocumentAndDocx(
	job: JobForBuild,
	jobId: string,
	resultLine: MistralBatchResultLine,
): Promise<{ doc: Document; docx: Uint8Array; unitsProcessed: number }> {
	let pages: Page[] = [];
	let unitsProcessed = 0;

	if (job.modality === "audio") {
		const body = resultLine.response?.body;
		if (!body?.text && !body?.segments?.length) {
			throw new Error(`no audio transcript for job ${jobId} in batch output`);
		}
		const mapped = mapMistralAudioToQoyyidPage(body);
		pages = [mapped.page];
		// asr_minutes usage is billed on wall-clock audio duration, from Mistral's
		// own usage.prompt_audio_seconds — never trust client-supplied duration.
		// Round up to the nearest minute, minimum 1, matching per-minute billing.
		const seconds = resultLine.response?.body?.usage?.prompt_audio_seconds;
		unitsProcessed = seconds ? Math.max(1, Math.ceil(seconds / 60)) : 1;
	} else {
		const mistralPages = resultLine.response?.body?.pages;
		if (!mistralPages || mistralPages.length === 0) {
			throw new Error(`no OCR result for job ${jobId} in batch output`);
		}

		const mapped = mistralPages.map(mapMistralPageToQoyyidPage);
		stripRunningHeaders(mapped);
		classifyMatnSharh(mapped);
		pages = mapped.map((m) => m.page);
		unitsProcessed = pages.length;
	}

	const doc: Document = {
		source: { input: job.file_key, sha256: job.sha256, modality: job.modality },
		metadata: {
			title: job.title,
			page_count: pages.length,
			languages: ["ar"],
			engines_used:
				job.modality === "audio"
					? ["voxtral-mini-latest", "cloud-orchestrator"]
					: ["mistral-ocr-latest", "cloud-orchestrator"],
		},
		pages,
	};

	normalizeDocument(doc);
	const docx = await documentToDocxBuffer(doc);
	return { doc, docx, unitsProcessed };
}

/**
 * Rebuilds a job's artifacts from its stored Mistral response and marks it
 * done, charging it only if it never was.
 */
export async function rebuildJob(
	env: Env,
	job: JobForBuild,
	jobId: string,
	resultLine: MistralBatchResultLine,
): Promise<void> {
	const { doc, docx, unitsProcessed } = await buildDocumentAndDocx(
		job,
		jobId,
		resultLine,
	);
	const keys = jobKeys(jobId);
	await putJson(env.BUCKET, keys.document, doc);
	await putBytes(
		env.BUCKET,
		keys.docx,
		docx,
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	);

	await env.DB.batch([
		env.DB.prepare(
			`UPDATE jobs SET status = 'done', error = NULL, mistral_units_processed = ?, updated_at = datetime('now') WHERE id = ?`,
		).bind(unitsProcessed, jobId),
		...chargeStatements(env.DB, jobId, job.modality, unitsProcessed),
	]);
}

/**
 * A batch job can report status SUCCESS while still having no output_file —
 * Mistral routes a per-request failure (e.g. an upstream timeout) to
 * error_file instead. Builds the most specific message it can: the actual
 * per-request error if error_file has a line for this job, else the batch's
 * own error summary, else the bare fallback. Never throws itself — this runs
 * inside finalizeJob's catch-all, and a failure here shouldn't clobber the
 * real error with a secondary one.
 */
async function describeMissingOutput(
	env: Env,
	jobId: string,
	batchStatus: MistralBatchJobStatus,
): Promise<string> {
	const fallback = `batch job ${batchStatus.id} has no output_file`;
	if (batchStatus.error_file) {
		try {
			const errors = await fetchBatchErrors(env, batchStatus.error_file);
			const line = errors.find((e) => e.custom_id === jobId);
			if (line) {
				const status = line.response?.status_code;
				const body = line.response?.body ?? JSON.stringify(line.error);
				return `Mistral batch job ${batchStatus.id} failed for this job: HTTP ${status}: ${body}`;
			}
		} catch {
			// fall through to the summary/fallback below
		}
	}
	const summary = batchStatus.errors
		?.map((e) => `${e.message} (x${e.count})`)
		.join("; ");
	return summary ? `${fallback}: ${summary}` : fallback;
}

/**
 * A failed download is usually transient, so while attempts remain the job goes
 * back to the pollable state and this returns null for the next cron to retry.
 */
async function downloadResults(
	env: Env,
	job: JobForMerge,
	outputFileId: string,
): Promise<MistralBatchResultLine[] | null> {
	try {
		return await fetchBatchResult(env, outputFileId);
	} catch (e) {
		if (job.merge_attempts >= MAX_ATTEMPTS) throw e;
		console.error(`download failed for job ${job.id}, will retry`, e);
		await env.DB.prepare(
			"UPDATE jobs SET status = 'batch_running', updated_at = datetime('now') WHERE id = ? AND status = 'merging'",
		)
			.bind(job.id)
			.run();
		return null;
	}
}

/**
 * Fetches the completed Mistral batch result, maps it to qoyyid's Document
 * schema, builds the .docx, stores both in R2, and logs quota usage from
 * Mistral's own reported page count (never from client input — see plan §5
 * "quota enforcement invariant").
 */
export async function finalizeJob(
	env: Env,
	jobId: string,
	batchStatus: MistralBatchJobStatus,
): Promise<void> {
	// Idempotency guard: Cloudflare Cron Triggers aren't guaranteed non-overlapping,
	// and this function does slow work (fetch + parse + docx build + R2 writes) that
	// can outlast the 5-minute cron interval. Without this, two overlapping
	// invocations racing on the same job would both reach the usage_events/quota
	// writes below and double-charge the user's quota for one document.
	const claimed = await env.DB.prepare(
		"UPDATE jobs SET status = 'merging', merge_attempts = merge_attempts + 1, updated_at = datetime('now') WHERE id = ? AND status IN ('batch_submitted', 'batch_running')",
	)
		.bind(jobId)
		.run();
	if (claimed.meta.changes === 0) return;

	const row = await env.DB.prepare(
		"SELECT id, user_id, sha256, file_key, title, mistral_batch_job_id, modality, merge_attempts FROM jobs WHERE id = ?",
	)
		.bind(jobId)
		.first<JobForMerge>();
	if (!row) return;

	// Everything past this point can fail (network, parsing, R2) — never leave the
	// job stuck in 'merging' with no path back to a pollable/terminal status.
	try {
		if (!batchStatus.output_file) {
			throw new Error(await describeMissingOutput(env, jobId, batchStatus));
		}
		const results = await downloadResults(env, row, batchStatus.output_file);
		if (!results) return;
		const resultLine = results.find((r) => r.custom_id === jobId);
		if (!resultLine) {
			throw new Error(`no OCR result for job ${jobId} in batch output`);
		}

		// Persisted before mapping/docx-export run, so a bug in either of those
		// still leaves an admin something to reproduce from (see /admin/jobs) —
		// this is the sole source of truth for reprocessing, since Mistral
		// doesn't retain batch output indefinitely.
		const keys = jobKeys(jobId);
		await putJson(env.BUCKET, keys.mistralResponse, resultLine);

		await rebuildJob(env, row, jobId, resultLine);

		await notifyUser(env, row.user_id, {
			title: "المستند جاهز",
			body: row.title
				? `اكتملت معالجة «${row.title}».`
				: "اكتملت معالجة مستندك.",
			data: { jobId },
		});
	} catch (e) {
		await markJobFailed(env, jobId, e instanceof Error ? e.message : String(e));
		throw e;
	}
}

export async function markJobFailed(
	env: Env,
	jobId: string,
	error: string,
): Promise<void> {
	const row = await env.DB.prepare(
		`UPDATE jobs SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ? AND status != 'done' RETURNING user_id, title`,
	)
		.bind(error, jobId)
		.first<{ user_id: string; title: string | null }>();

	if (row) {
		await notifyUser(env, row.user_id, {
			title: "تعذّرت معالجة المستند",
			body: row.title
				? `تعذّرت معالجة «${row.title}».`
				: "تعذّرت معالجة أحد مستنداتك.",
			data: { jobId },
		});
	}
}
