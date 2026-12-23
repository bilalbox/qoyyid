export function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}

export function jobKeys(jobId: string) {
	const base = `jobs/${jobId}`;
	return {
		meta: `${base}/meta.json`,
		mistralResponse: `${base}/mistral_response.json`,
		document: `${base}/document.json`,
		docx: `${base}/output.docx`,
	};
}

export function uploadFileKey(
	sha256: string,
	extension: string = "pdf",
): string {
	return `uploads/${sha256}.${extension}`;
}

/**
 * For keys built from a client-supplied hash: scoping by user keeps one user
 * from writing, or starting a job on, another's object.
 */
export function userUploadKey(
	userId: string,
	sha256: string,
	extension: string,
): string {
	return `uploads/${userId}/${sha256}.${extension}`;
}
