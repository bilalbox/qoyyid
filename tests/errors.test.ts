import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { arabicError } from "../src/lib/errors";
import { createTestEnv } from "./helpers/env";

const fallback = arabicError("an error nobody has mapped");

/**
 * The `error: "…"` and `error: `…` literals of a server file. A template is cut
 * at its first placeholder, which is the part arabicError matches on.
 */
function serverErrors(file: string): string[] {
	const source = readFileSync(resolve(__dirname, "../src", file), "utf8");
	const literals = source.matchAll(
		/\berror:\s*(?:"([^"]*)"|`((?:(?!\$\{)[^`])*))/g,
	);
	return [...literals].map((match) => match[1] ?? match[2] ?? "");
}

/** Arabic, with no Latin words other than product and format names. */
function expectArabic(message: string) {
	expect(message).toMatch(/\p{Script=Arabic}/u);
	expect(message.replaceAll(/Mistral|PDF/g, "")).not.toMatch(/[a-z]/i);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("arabicError", () => {
	it.each(["jobs.ts", "admin.ts"])("maps every error of src/%s", (file) => {
		const errors = serverErrors(file);
		// A regex that silently stopped matching would pass the loop below.
		expect(errors.length).toBeGreaterThan(5);

		for (const error of errors) {
			const message = arabicError(error);
			expect(message, error).not.toBe(fallback);
			expectArabic(message);
		}
	});

	it("maps a key followed by a server-filled detail", () => {
		for (const error of [
			"unsupported content type: audio/aac",
			"invalid status: done",
			"reproduce failed: boom",
		]) {
			const message = arabicError(error);
			expect(message).not.toBe(fallback);
			expectArabic(message);
		}
	});

	it.each(["", "internal error", "toString", "D1_ERROR: no such table"])(
		"falls back for %j",
		(error) => {
			expect(arabicError(error)).toBe(fallback);
			expectArabic(fallback);
		},
	);
});

describe("unhandled server errors", () => {
	it("are logged but kept out of the response", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const env = createTestEnv();
		const failure = new Error("secret internal detail");
		vi.spyOn(env.DB, "prepare").mockImplementation(() => {
			throw failure;
		});

		const res = await worker.fetch(
			new Request("http://localhost/me", {
				headers: { Authorization: "Bearer any" },
			}),
			env,
		);

		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal error" });
		expect(log).toHaveBeenCalledWith(failure);
	});
});
