// Browsers disagree on file.type (and often leave it empty), so uploads are
// normalised to the MIME types the server signs and stores.
const byMimeType: Record<string, string> = {
	"application/pdf": "application/pdf",
	"audio/mpeg": "audio/mpeg",
	"audio/mp3": "audio/mpeg",
	"audio/wav": "audio/wav",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/vnd.wave": "audio/wav",
	"audio/x-m4a": "audio/x-m4a",
	"audio/m4a": "audio/x-m4a",
	"audio/mp4": "audio/x-m4a",
	"audio/flac": "audio/flac",
	"audio/x-flac": "audio/flac",
	"audio/ogg": "audio/ogg",
	"audio/x-ogg": "audio/ogg",
	"application/ogg": "audio/ogg",
	"video/ogg": "audio/ogg",
};

const byExtension: Record<string, string> = {
	pdf: "application/pdf",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/x-m4a",
	flac: "audio/flac",
	ogg: "audio/ogg",
	oga: "audio/ogg",
};

export function resolveUploadType(file: {
	name: string;
	type: string;
}): string | null {
	const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? "";
	return byMimeType[file.type.toLowerCase()] ?? byExtension[extension] ?? null;
}
