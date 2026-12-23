<script lang="ts">
import type { Job } from "#lib/api";

let { job, hint = false }: { job: Pick<Job, "status">; hint?: boolean } =
	$props();

// Every other status, including one added later, is some stage of processing.
const labels: Record<string, string> = {
	uploading: "جارٍ الرفع",
	uploaded: "مرفوع",
	file_uploaded: "مرفوع",
	done: "مكتمل",
	failed: "فشل",
};

const label = $derived(labels[job.status] ?? "قيد المعالجة");
</script>

{#if job.status === "done"}
  <span class="text-sm text-success-400">{label}</span>
{:else if job.status === "failed"}
  <span class="text-sm text-error-400">{label}</span>
{:else}
  <span class="rubric-mark me-4 text-sm text-primary-300">{label}</span>
  {#if hint}
    <span class="text-xs text-surface-500">لا يوجد وقت محدد — قد يستغرق دقائق أو ساعات</span>
  {/if}
{/if}
