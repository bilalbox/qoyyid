import { vi } from "vitest";

type Route = (request: Request) => Response | Promise<Response>;

/**
 * Replaces global fetch. Routes are keyed "METHOD url"; anything else throws so
 * no test can reach the network. Returns the requests made, for assertions.
 */
export function stubFetch(routes: Record<string, Route>): Request[] {
	const requests: Request[] = [];
	vi.stubGlobal(
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const route = routes[`${request.method} ${request.url}`];
			if (!route) {
				throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
			}
			requests.push(request.clone() as Request);
			return route(request);
		},
	);
	return requests;
}
