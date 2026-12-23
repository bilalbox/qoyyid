import { describe, expect, it } from "vitest";
import { resolveUploadType } from "../src/lib/file-type";

describe("resolveUploadType", () => {
	it.each([
		["a.pdf", "application/pdf", "application/pdf"],
		["a.mp3", "audio/mp3", "audio/mpeg"],
		["a.wav", "audio/x-wav", "audio/wav"],
		["a.m4a", "audio/mp4", "audio/x-m4a"],
		["a.flac", "audio/x-flac", "audio/flac"],
		["a.ogg", "application/ogg", "audio/ogg"],
		["a.ogg", "video/ogg", "audio/ogg"],
	])("maps %s reported as %s to %s", (name, type, expected) => {
		expect(resolveUploadType({ name, type })).toBe(expected);
	});

	it.each([
		["lesson.PDF", "application/pdf"],
		["lesson.ogg", "audio/ogg"],
		["درس.part.M4A", "audio/x-m4a"],
	])("falls back to the extension of %s", (name, expected) => {
		expect(resolveUploadType({ name, type: "" })).toBe(expected);
	});

	it.each([
		["notes.txt", "text/plain"],
		["clip.mp4", "video/mp4"],
		["ogg", ""],
		["unnamed", ""],
	])("rejects %s (%s)", (name, type) => {
		expect(resolveUploadType({ name, type })).toBeNull();
	});
});
