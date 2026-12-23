import { getDocument, getJob } from "#lib/api";
import { buildReview } from "#lib/review";
import type { PageLoad } from "./$types";

export const ssr = false;

export const load: PageLoad = async ({ params }) => {
	const job = await getJob(params.id);
	const review =
		job.status === "done" ? buildReview(await getDocument(params.id)) : null;
	return { job, review };
};
