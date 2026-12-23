import { listAdminJobs } from "#lib/admin-api";
import type { PageLoad } from "./$types";

export const ssr = false;

export const load: PageLoad = async ({ url }) => {
	return listAdminJobs(url.searchParams.get("page") ?? "1");
};
