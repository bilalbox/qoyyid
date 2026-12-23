const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** D1 timestamps are UTC without saying so, which Date would read as local. */
export function parseUtc(ts: string): Date {
	const iso = ts.replace(" ", "T");
	return new Date(HAS_ZONE.test(iso) ? iso : `${iso}Z`);
}

const relative = new Intl.RelativeTimeFormat("ar", { numeric: "auto" });

export function updatedAgo(ts: string): string {
	const diffMs = parseUtc(ts).getTime() - Date.now();
	const mins = Math.round(diffMs / 60000);
	if (Math.abs(mins) < 60) return relative.format(mins, "minute");
	const hours = Math.round(mins / 60);
	if (Math.abs(hours) < 24) return relative.format(hours, "hour");
	return relative.format(Math.round(hours / 24), "day");
}

const dateTime = new Intl.DateTimeFormat("ar", {
	dateStyle: "medium",
	timeStyle: "short",
});

export function formatDateTime(ts: string): string {
	return dateTime.format(parseUtc(ts));
}
