<script lang="ts">
import { isTerminal, uploadJob } from "#lib/api";
import JobStatus from "#lib/components/JobStatus.svelte";
import { resolveUploadType } from "#lib/file-type";
import { updatedAgo } from "#lib/time";
import { invalidateAll } from "$app/navigation";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

let jobs = $derived(data.jobs);
let uploading = $state(false);
let uploadError = $state<string | null>(null);
let fileInput: HTMLInputElement | undefined = $state();
let selectedFile = $state<File | null>(null);
let dragging = $state(false);

$effect(() => {
	const pending = jobs.filter((j) => !isTerminal(j.status));
	if (pending.length === 0) return;

	const interval = setInterval(() => {
		invalidateAll();
	}, 5000);

	return () => clearInterval(interval);
});

async function onUpload(e: SubmitEvent) {
	e.preventDefault();
	const file = selectedFile;
	if (!file) return;
	uploading = true;
	uploadError = null;
	try {
		await uploadJob(file);
		await invalidateAll();
		if (fileInput) fileInput.value = "";
		selectedFile = null;
	} catch (err) {
		uploadError = err instanceof Error ? err.message : String(err);
	} finally {
		uploading = false;
	}
}

function selectFile(file: File | undefined) {
	uploadError = null;
	if (file && !resolveUploadType(file)) {
		uploadError = `نوع الملف غير مدعوم: ${file.name}`;
		if (fileInput) fileInput.value = "";
		selectedFile = null;
		return;
	}
	selectedFile = file ?? null;
}

function onDragOver(e: DragEvent) {
	if (uploading || !e.dataTransfer?.types.includes("Files")) return;
	e.preventDefault();
	dragging = true;
}

// Also fires when the pointer moves onto a child of the drop zone.
function onDragLeave(e: DragEvent & { currentTarget: HTMLElement }) {
	if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
		dragging = false;
	}
}

function onDrop(e: DragEvent) {
	e.preventDefault();
	dragging = false;
	const file = e.dataTransfer?.files[0];
	if (!uploading && file) selectFile(file);
}

// A file dropped anywhere else would make the browser open it, leaving the app.
function refuseStrayFile(e: DragEvent) {
	// The drop zone has already claimed this one.
	if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
	e.preventDefault();
	e.dataTransfer.dropEffect = "none";
}
</script>

<svelte:window ondragover={refuseStrayFile} ondrop={refuseStrayFile} />

<div class="mx-auto max-w-2xl space-y-12 px-6 py-12">
  <section>
    <h2 class="font-heading text-lg text-surface-200">رفع مخطوطة أو ملف صوتي</h2>
    <form onsubmit={onUpload} class="mt-4">
      <label
        class={[
          "flex cursor-pointer flex-col items-center gap-1 rounded-container border border-dashed px-6 py-12 text-center transition-colors hover:border-primary-500",
          dragging ? "border-primary-500 bg-surface-900" : "border-surface-700",
        ]}
        ondragover={onDragOver}
        ondragleave={onDragLeave}
        ondrop={onDrop}
      >
        <span class="text-surface-200">
          {selectedFile?.name ?? "أسقط ملف PDF أو ملف صوتي هنا، أو انقر للتصفح"}
        </span>
        <span class="text-sm text-surface-500">
          صفحات PDF الممسوحة ضوئياً (حتى 50 ميغابايت) أو ملفات صوتية (mp3, wav, m4a, flac, ogg).
        </span>
        <input
          type="file"
          accept="application/pdf,audio/mpeg,audio/wav,audio/x-m4a,audio/mp4,audio/flac,audio/ogg,.pdf,.mp3,.wav,.m4a,.flac,.ogg,.oga"
          class="sr-only"
          bind:this={fileInput}
          onchange={() => selectFile(fileInput?.files?.[0])}
        />
      </label>
      <div class="mt-4 flex justify-center">
        <button
          type="submit"
          class="btn-seal"
          disabled={uploading || !selectedFile}
        >
          {uploading ? "جاري الرفع…" : "رفع"}
        </button>
      </div>
    </form>
    {#if uploadError}
      <p class="mt-2 text-sm text-error-400">{uploadError}</p>
    {/if}
  </section>

  <section>
    <div class="rubric-rule mb-1 flex items-end justify-between border-b pb-3">
      <h2 class="font-heading text-lg text-surface-200">الرف الخاص بك</h2>
      <span class="font-mono-data text-xs text-surface-500">
        {jobs.length}
        {jobs.length === 1 ? "مخطوطة" : "مخطوطات"}
      </span>
    </div>

    {#if jobs.length === 0}
      <p class="py-8 text-center text-sm text-surface-500">
        الرف فارغ — ابدأ برفع مخطوطة في الأعلى.
      </p>
    {:else}
      <ul>
        {#each jobs as job (job.id)}
          <li class="group relative flex items-center justify-between gap-4 border-b border-surface-800 py-4">
            <div class="min-w-0">
              <a href="/jobs/{job.id}" class="static after:absolute after:inset-0">
                <p dir="auto" class="font-heading truncate text-start text-base text-surface-50">
                  {job.title ?? job.sha256.slice(0, 12)}
                </p>
              </a>
              <p class="font-mono-data mt-1 text-xs text-surface-500">
                {job.mistral_units_processed ?? job.source_units} وحدة · حُدث {updatedAgo(job.updated_at)}
              </p>
            </div>
            <div class="relative z-10 flex shrink-0 items-center gap-4">
              <JobStatus {job} />
              {#if job.status === "done"}
                <a
                  href="/jobs/{job.id}/docx"
                  class="text-sm text-surface-400 underline underline-offset-2 transition-colors hover:text-primary-300"
                  title="تحميل .docx"
                >
                  تحميل
                </a>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>
