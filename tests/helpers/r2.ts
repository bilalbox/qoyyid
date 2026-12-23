interface PutOptions {
	httpMetadata?: { contentType?: string };
}

interface GetOptions {
	range?: { offset?: number; length?: number };
}

interface Stored {
	bytes: Uint8Array<ArrayBuffer>;
	httpMetadata: { contentType?: string };
}

function describeObject(key: string, stored: Stored) {
	return {
		key,
		size: stored.bytes.byteLength,
		httpMetadata: stored.httpMetadata,
	};
}

function objectBody(key: string, stored: Stored, options?: GetOptions) {
	const offset = options?.range?.offset ?? 0;
	const length = options?.range?.length ?? stored.bytes.byteLength - offset;
	const bytes = stored.bytes.slice(offset, offset + length);
	const text = () => new TextDecoder().decode(bytes);
	return {
		...describeObject(key, stored),
		body: new Response(bytes).body,
		arrayBuffer: async () => bytes.slice().buffer,
		text: async () => text(),
		json: async () => JSON.parse(text()),
	};
}

export function createTestBucket(): R2Bucket {
	const objects = new Map<string, Stored>();
	const bucket = {
		async get(key: string, options?: GetOptions) {
			const stored = objects.get(key);
			return stored ? objectBody(key, stored, options) : null;
		},
		async put(key: string, value: BodyInit, options?: PutOptions) {
			const bytes = new Uint8Array(await new Response(value).arrayBuffer());
			const stored = { bytes, httpMetadata: options?.httpMetadata ?? {} };
			objects.set(key, stored);
			return describeObject(key, stored);
		},
		async head(key: string) {
			const stored = objects.get(key);
			return stored ? describeObject(key, stored) : null;
		},
		async delete(keys: string | string[]) {
			for (const key of [keys].flat()) objects.delete(key);
		},
		async list(options?: { prefix?: string }) {
			const matches = [...objects]
				.filter(([key]) => key.startsWith(options?.prefix ?? ""))
				.map(([key, stored]) => describeObject(key, stored));
			return { objects: matches, truncated: false };
		},
	};
	return bucket as unknown as R2Bucket;
}
