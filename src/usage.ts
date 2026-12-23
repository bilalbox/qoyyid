/**
 * Charges a job's usage at most once, however many times it is finalized or
 * reproduced. Run in the same DB.batch as the update that marks the job done.
 * The increment comes first: both statements test for the usage_events row
 * that the second one inserts.
 */
export function chargeStatements(
	db: D1Database,
	jobId: string,
	modality: "pdf" | "audio",
	units: number,
): D1PreparedStatement[] {
	const kind = modality === "audio" ? "asr_minutes" : "ocr_pages";
	const column =
		modality === "audio" ? "quota_minutes_used" : "quota_pages_used";
	const uncharged =
		"NOT EXISTS (SELECT 1 FROM usage_events WHERE job_id = ? AND kind = ?)";

	return [
		db
			.prepare(
				`UPDATE users SET ${column} = ${column} + ? WHERE id = (SELECT user_id FROM jobs WHERE id = ?) AND ${uncharged}`,
			)
			.bind(units, jobId, jobId, kind),
		db
			.prepare(
				`INSERT INTO usage_events (id, user_id, job_id, kind, quantity) SELECT lower(hex(randomblob(16))), user_id, ?, ?, ? FROM jobs WHERE id = ? AND ${uncharged}`,
			)
			.bind(jobId, kind, units, jobId, jobId, kind),
	];
}
