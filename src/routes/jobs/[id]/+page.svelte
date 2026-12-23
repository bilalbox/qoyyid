<script lang="ts">
import { deleteJob, isTerminal, retryJob } from "#lib/api";
import JobStatus from "#lib/components/JobStatus.svelte";
import { goto, invalidateAll } from "$app/navigation";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
let job = $derived(data.job);
let working = $state(false);
let actionError = $state<string | null>(null);
let confirmDialog: HTMLDialogElement | undefined = $state();

$effect(() => {
	if (isTerminal(job.status)) return;
	const interval = setInterval(() => {
		invalidateAll();
	}, 5000);
	return () => clearInterval(interval);
});

/** Runs one of the job's actions, showing its error and then where it stands. */
async function act(action: () => Promise<unknown>) {
	working = true;
	actionError = null;
	try {
		await action();
	} catch (err) {
		actionError = err instanceof Error ? err.message : String(err);
		// A refusal often means the job has changed since the page loaded.
		await invalidateAll();
	} finally {
		working = false;
	}
}

function retry() {
	return act(async () => {
		await retryJob(job.id);
		await invalidateAll();
	});
}

function remove() {
	return act(async () => {
		await deleteJob(job.id);
		await goto("/");
	});
}
</script>

<div class="mx-auto max-w-2xl px-6 py-12">
  <p class="mb-8">
    <a href="/" class="text-sm text-surface-500 hover:text-primary-300">&rarr; العودة إلى الرف</a>
  </p>

  <h1 dir="auto" class="font-heading text-start text-2xl text-surface-50">
    {job.title ?? job.sha256.slice(0, 12)}
  </h1>

  <div class="mt-8">
    <div class="flex items-center justify-between border-b border-surface-800 py-3">
      <span class="text-sm text-surface-500">الحالة</span>
      <JobStatus {job} hint />
    </div>
    <div class="flex items-center justify-between border-b border-surface-800 py-3">
      <span class="text-sm text-surface-500">الوحدات</span>
      <span class="font-mono-data text-sm text-surface-100">
        {job.mistral_units_processed ?? job.source_units}
      </span>
    </div>
    {#if job.error}
      <div class="flex items-center justify-between border-b border-surface-800 py-3">
        <span class="text-sm text-surface-500">الخطأ</span>
        <span class="text-sm text-error-400">
          تعذّرت معالجة هذا الملف. أعد المحاولة أو تواصل مع المسؤول.
        </span>
      </div>
    {/if}
  </div>

  {#if isTerminal(job.status)}
    <div class="mt-8 flex flex-wrap items-center gap-5">
      {#if job.status === "done"}
        <a href="/jobs/{job.id}/docx" class="btn-seal">تحميل .docx</a>
        <a
          href="/jobs/{job.id}/review"
          class="text-sm text-surface-300 underline underline-offset-2 transition-colors hover:text-primary-300"
        >
          مراجعة النص
        </a>
      {:else}
        <button type="button" class="btn-seal cursor-pointer" disabled={working} onclick={retry}>
          إعادة المحاولة
        </button>
      {/if}
      <button
        type="button"
        class="ms-auto cursor-pointer text-sm text-surface-500 underline underline-offset-2 transition-colors hover:text-error-400 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={working}
        onclick={() => confirmDialog?.showModal()}
      >
        حذف
      </button>
    </div>
  {/if}
  {#if actionError}
    <p role="alert" class="mt-4 text-sm text-error-400">{actionError}</p>
  {/if}

  <dialog
    bind:this={confirmDialog}
    aria-labelledby="delete-title"
    class="m-auto w-[min(24rem,calc(100%-3rem))] rounded-container border border-surface-700 bg-surface-900 p-6 text-surface-100 overscroll-contain backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-surface-950/80"
  >
    <h2 id="delete-title" class="font-heading text-lg">حذف الطلب؟</h2>
    <p class="mt-3 text-sm text-surface-300">
      الحذف نهائي ولا يمكن التراجع عنه، ولا يعيد ما استُهلك من حصتك.
    </p>
    <form method="dialog" class="mt-6 flex items-center justify-end gap-5">
      <!-- svelte-ignore a11y_autofocus (a destructive dialog starts on the safe choice) -->
      <button autofocus class="btn-seal cursor-pointer">إلغاء</button>
      <button class="cursor-pointer text-sm text-error-400 underline underline-offset-2" onclick={remove}>
        حذف نهائي
      </button>
    </form>
  </dialog>
</div>
