import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MistralBatchResultLine } from "../../src/mistral";

export const MISTRAL = "https://api.mistral.ai/v1";

function fixture(name: string) {
	const path = resolve(__dirname, "../../fixtures/mistral", name);
	return JSON.parse(readFileSync(path, "utf8"));
}

export function pdfResult(jobId: string): MistralBatchResultLine {
	return {
		custom_id: jobId,
		response: { body: fixture("ocr-blocks-page.json") },
	};
}

export function audioResult(
	jobId: string,
	seconds: number,
): MistralBatchResultLine {
	const body = fixture("audio-segments.json");
	return {
		custom_id: jobId,
		response: { body: { ...body, usage: { prompt_audio_seconds: seconds } } },
	};
}

export function jsonl(...lines: unknown[]): Response {
	return new Response(lines.map((line) => JSON.stringify(line)).join("\n"));
}
