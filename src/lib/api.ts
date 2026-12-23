import { sha256Hex } from "../hash";
import { MAX_PDF_BYTES } from "../http";
import type { Document } from "../types";
import { arabicError } from "./errors";
import { resolveUploadType } from "./file-type";

export interface Job {
	id: string;
	sha256: string;
	status: string;
	title: string | null;
	source_units: number;
	mistral_units_processed: number | null;
	error: string | null;
	created_at: string;
	updated_at: string;
}

const TERMINAL_STATUSES = new Set(["done", "failed"]);

export function isTerminal(status: string): boolean {
	return TERMINAL_STATUSES.has(status);
}

// A dropped connection would otherwise surface as the browser's English message.
async function send(path: string, init?: RequestInit): Promise<Response> {
	try {
		return await fetch(path, init);
	} catch {
		throw new Error(arabicError("network error"));
	}
}

export async function apiFetch(
	path: string,
	init?: RequestInit,
): Promise<Response> {
	const res = await send(path, init);
	if (res.status === 401) {
		window.location.href = "/login";
		throw new Error(arabicError("unauthorized"));
	}
	return res;
}

export async function listJobs(): Promise<Job[]> {
	const res = await apiFetch("/jobs");
	await throwOnError(res);
	const data = (await res.json()) as { jobs: Job[] };
	return data.jobs;
}

export async function getJob(id: string): Promise<Job> {
	const res = await apiFetch(`/jobs/${id}`);
	await throwOnError(res);
	return res.json() as Promise<Job>;
}

export async function retryJob(id: string): Promise<void> {
	await throwOnError(await apiFetch(`/jobs/${id}/retry`, { method: "POST" }));
}

export async function deleteJob(id: string): Promise<void> {
	await throwOnError(await apiFetch(`/jobs/${id}`, { method: "DELETE" }));
}

export async function getDocument(id: string): Promise<Document> {
	const res = await apiFetch(`/jobs/${id}/document`);
	await throwOnError(res);
	return res.json() as Promise<Document>;
}

export async function throwOnError(res: Response): Promise<void> {
	if (res.ok) return;
	const body = (await res.json().catch(() => ({}))) as { error?: string };
	throw new Error(arabicError(body.error ?? ""));
}

export async function uploadJob(file: File): Promise<{ job_id: string }> {
	const type = resolveUploadType(file);
	if (!type) throw new Error(`نوع الملف غير مدعوم: ${file.name}`);
	const isPdf = type === "application/pdf";
	// Before hashing, which reads the whole file into memory.
	if (isPdf && file.size > MAX_PDF_BYTES) {
		throw new Error(arabicError("file too large"));
	}
	const kind = isPdf ? "pdf" : "audio";

	const sha256 = await sha256Hex(await file.arrayBuffer());
	const res = await apiFetch(`/jobs/${kind}-upload`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			sha256,
			filename: file.name,
			...(isPdf ? { size: file.size } : { contentType: type }),
		}),
	});
	await throwOnError(res);
	const data = (await res.json()) as {
		job_id: string;
		uploadUrl?: string;
		deduplicated?: boolean;
	};

	if (!data.deduplicated && data.uploadUrl) {
		const putRes = await send(data.uploadUrl, {
			method: "PUT",
			headers: { "Content-Type": type },
			body: file,
		});
		if (!putRes.ok) throw new Error("تعذّر رفع الملف. حاول مرة أخرى.");

		const startRes = await apiFetch(`/jobs/${data.job_id}/start-${kind}`, {
			method: "POST",
		});
		await throwOnError(startRes);
	}
	return { job_id: data.job_id };
}
