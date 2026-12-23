<script lang="ts">
import { arabicError } from "#lib/errors";
import type { ReviewBlock, TextPart } from "#lib/review";
import type { BlockType } from "../../../../types";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
let job = $derived(data.job);
let review = $derived(data.review);
let title = $derived(job.title ?? job.sha256.slice(0, 12));

let content: HTMLElement | undefined = $state();
let current = -1;

function showNextDoubtful() {
	const marks = content?.querySelectorAll<HTMLElement>("[data-low]");
	if (!marks?.length) return;
	current = (current + 1) % marks.length;
	const mark = marks[current];
	if (!mark) return;
	mark.tabIndex = -1;
	mark.scrollIntoView({ block: "center" });
	mark.focus({ preventScroll: true });
}

const heading = "font-heading text-center text-surface-50";
const styles: Partial<Record<BlockType, string>> = {
	title: `${heading} text-2xl`,
	h1: `${heading} text-2xl`,
	heading: `${heading} text-2xl`,
	h2: `${heading} text-xl`,
	h3: `${heading} text-lg`,
	matn: "rounded-base bg-surface-900 px-4 py-3 text-xl font-medium text-surface-50",
	sharh: "text-base text-surface-200",
	hashiya: "ms-8 border-s border-surface-700 ps-3 text-sm text-surface-400",
	footnote: "text-sm text-surface-400",
};
const headingLevels: Partial<Record<BlockType, number>> = {
	title: 3,
	h1: 3,
	heading: 3,
	h2: 4,
	h3: 5,
};
const leadIns: Partial<Record<BlockType, string>> = {
	question: "س: ",
	answer: "ج: ",
};
</script>

<svelte:head><title>مراجعة: {title}</title></svelte:head>

{#snippet text(parts: TextPart[])}
  {#each parts as part, i (i)}{#if part.sup}<sup class="text-primary-300">{part.text}</sup>{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet view(block: ReviewBlock)}
  <div
    data-low={block.low ? "" : undefined}
    class={block.low ? "border-s-2 border-dashed border-warning-400 ps-3" : ""}
  >
    {#if block.low}
      <p class="mb-1 text-xs text-warning-400">
        <span aria-hidden="true">⚠</span> ثقة منخفضة
      </p>
    {/if}
    {#if block.rows}
      <div class="overflow-x-auto">
        <table class="w-full border-collapse text-sm text-surface-200">
          <tbody>
            {#each block.rows as cells, r (r)}
              <tr>
                {#each cells as cell, c (c)}
                  <td class="border border-surface-700 px-3 py-2">{@render text(cell)}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if headingLevels[block.type]}
      <svelte:element this={`h${headingLevels[block.type]}`} class={styles[block.type]}>
        {@render text(block.parts)}
      </svelte:element>
    {:else}
      <p class={["leading-loose", styles[block.type] ?? "text-surface-200"]}>
        {#if leadIns[block.type]}<strong class="text-primary-300">{leadIns[block.type]}</strong>{/if}
        {@render text(block.parts)}
      </p>
    {/if}
  </div>
{/snippet}

<div class="mx-auto max-w-2xl px-6 py-12">
  <p class="mb-8">
    <a href="/jobs/{job.id}" class="text-sm text-surface-500 hover:text-primary-300">&rarr; العودة إلى الطلب</a>
  </p>

  <h1 dir="auto" class="font-heading text-start text-2xl text-surface-50">{title}</h1>

  {#if !review}
    <p class="mt-8 text-sm text-surface-400">
      {job.status === "failed" ? "تعذّرت معالجة هذا الملف." : arabicError("not ready")}
    </p>
  {:else}
    {#if !review.hasScores}
      <p class="mt-4 text-sm text-surface-500">لا تتوفر درجات ثقة لهذا المستند</p>
    {/if}

    <div bind:this={content}>
      {#each review.pages as page, i (i)}
        <!-- Only pages past the first are sure to start below the fold. -->
        <section
          class={[
            "mt-10",
            i > 0 && "[contain-intrinsic-size:auto_60rem] [content-visibility:auto]",
          ]}
        >
          <h2 class="rubric-rule font-mono-data border-b pb-2 text-sm text-surface-500">
            صفحة {page.label}
          </h2>
          <div class="mt-4 space-y-4">
            {#each page.blocks as block, b (b)}
              {@render view(block)}
            {/each}
          </div>
          {#if page.footnotes.length}
            <div class="rubric-rule mt-6 space-y-2 border-t pt-3">
              {#each page.footnotes as block, f (f)}
                {@render view(block)}
              {/each}
            </div>
          {/if}
        </section>
      {/each}
    </div>

    {#if review.hasScores}
      <div class="sticky bottom-4 mt-8 flex items-center justify-between gap-4 rounded-container border border-surface-700 bg-surface-900 px-4 py-3">
        <span class="text-sm text-surface-300">
          مقاطع منخفضة الثقة: <span class="font-mono-data">{review.lowCount}</span>
        </span>
        {#if review.lowCount}
          <button type="button" class="btn-seal cursor-pointer" onclick={showNextDoubtful}>
            التالي
          </button>
        {/if}
      </div>
    {/if}
  {/if}
</div>
