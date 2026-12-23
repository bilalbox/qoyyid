<script lang="ts">
import { getJob } from "#lib/api";
import { page } from "$app/state";

const GENERIC = "تعذّر تحميل الصفحة. حاول مرة أخرى.";

/**
 * SvelteKit hides what a load function threw, so for a job's pages this asks
 * for the job again: that failure is already worded in Arabic.
 */
async function jobReason(id: string): Promise<string> {
	try {
		await getJob(id);
		return GENERIC;
	} catch (e) {
		const message = e instanceof Error ? e.message : "";
		return /\p{Script=Arabic}/u.test(message) ? message : GENERIC;
	}
}

async function reason(): Promise<string> {
	if (page.status === 404) return "الصفحة غير موجودة.";
	return page.params.id ? jobReason(page.params.id) : GENERIC;
}
</script>

<div class="mx-auto max-w-2xl px-6 py-12 text-center">
  {#await reason() then message}
    <p role="alert" class="text-surface-200">{message}</p>
  {/await}
  <p class="mt-6">
    <a href="/" class="text-sm text-surface-500 hover:text-primary-300">&rarr; العودة إلى الرف</a>
  </p>
</div>
