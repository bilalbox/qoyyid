import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDateTime, parseUtc, updatedAgo } from "../src/lib/time";

// Set before the import, because the date formatter fixes its zone when built.
vi.hoisted(() => {
	process.env.TZ = "Asia/Riyadh";
});

afterEach(() => {
	vi.useRealTimers();
});

describe("parseUtc", () => {
	it("reads a D1 timestamp as UTC, not local time", () => {
		// Guards the test itself: local time here is three hours ahead.
		expect(new Date("2026-12-24 05:00:00").getTimezoneOffset()).toBe(-180);

		expect(parseUtc("2026-12-24 05:00:00").toISOString()).toBe(
			"2026-12-24T05:00:00.000Z",
		);
	});

	it.each([
		["2026-12-24T05:00:00Z", "2026-12-24T05:00:00.000Z"],
		["2026-12-24T05:00:00.250+03:00", "2026-12-24T02:00:00.250Z"],
		["2026-12-24T05:00:00-0100", "2026-12-24T06:00:00.000Z"],
	])("keeps the zone of %s", (input, expected) => {
		expect(parseUtc(input).toISOString()).toBe(expected);
	});
});

describe("display", () => {
	it("counts elapsed time from the UTC instant", () => {
		vi.useFakeTimers({ now: new Date("2026-12-24T05:05:00Z") });
		const expected = new Intl.RelativeTimeFormat("ar", { numeric: "auto" });

		expect(updatedAgo("2026-12-24 05:00:00")).toBe(
			expected.format(-5, "minute"),
		);
	});

	it("shows the date in local time", () => {
		const expected = new Intl.DateTimeFormat("ar", {
			dateStyle: "medium",
			timeStyle: "short",
			timeZone: "Asia/Riyadh",
		});

		expect(formatDateTime("2026-12-24 22:30:00")).toBe(
			expected.format(new Date("2026-12-24T22:30:00Z")),
		);
	});
});
