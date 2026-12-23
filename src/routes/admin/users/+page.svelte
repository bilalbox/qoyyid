<script lang="ts">
import { type AdminUser, setUserQuota } from "#lib/admin-api";
import { formatDateTime } from "#lib/time";
import { invalidateAll } from "$app/navigation";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

let users = $derived(data.users);
let quotaDrafts = $state<Record<string, string>>({});
let saving = $state<string | null>(null);
let saveError = $state<string | null>(null);

type QuotaField = "quota_pages_limit" | "quota_minutes_limit";

function draftFor(user: AdminUser, field: QuotaField): string {
	return quotaDrafts[`${user.id}:${field}`] ?? String(user[field]);
}

async function saveQuota(user: AdminUser, field: QuotaField) {
	const draft = draftFor(user, field);
	const limit = Number(draft);
	if (draft === "" || !Number.isSafeInteger(limit) || limit < 0) {
		saveError = `${user.email}: أدخل عدداً صحيحاً غير سالب`;
		return;
	}
	saving = `${user.id}:${field}`;
	saveError = null;
	try {
		await setUserQuota(user.id, { [field]: limit });
		await invalidateAll();
	} catch (err) {
		saveError = err instanceof Error ? err.message : String(err);
	} finally {
		saving = null;
	}
}
</script>

<svelte:head><title>المستخدمون — إدارة قيد</title></svelte:head>

{#if saveError}
  <p class="mb-4 text-sm text-error-400">{saveError}</p>
{/if}

{#snippet quotaForm(user: AdminUser, field: QuotaField, label: string)}
  <form class="flex items-center gap-2" onsubmit={(e) => (e.preventDefault(), saveQuota(user, field))}>
    <input
      type="number"
      min="0"
      step="1"
      aria-label="{label}: {user.email}"
      value={draftFor(user, field)}
      oninput={(e) => (quotaDrafts[`${user.id}:${field}`] = e.currentTarget.value)}
      class="input font-mono-data w-24 border-surface-700 bg-transparent px-2 py-1 text-sm"
    />
    <button
      type="submit"
      class="text-sm text-surface-400 underline underline-offset-2 hover:text-primary-300 disabled:opacity-50"
      disabled={saving === `${user.id}:${field}`}
    >
      {saving === `${user.id}:${field}` ? "جاري الحفظ…" : "حفظ"}
    </button>
  </form>
{/snippet}

<div class="overflow-x-auto">
  <table class="w-full text-start text-sm">
    <thead class="rubric-rule border-b text-xs text-surface-500">
      <tr>
        <th class="px-4 py-3 font-medium">البريد الإلكتروني</th>
        <th class="px-4 py-3 font-medium">الدور</th>
        <th class="px-4 py-3 font-medium">الاستخدام</th>
        <th class="px-4 py-3 font-medium">الطلبات</th>
        <th class="px-4 py-3 font-medium">تاريخ الانضمام</th>
        <th class="px-4 py-3 font-medium">حصة الصفحات</th>
        <th class="px-4 py-3 font-medium">حصة الدقائق</th>
      </tr>
    </thead>
    <tbody class="divide-y divide-surface-800">
      {#each users as user (user.id)}
        <tr>
          <td class="px-4 py-3 text-surface-100">{user.email}</td>
          <td class="px-4 py-3">
            {#if user.is_admin}
              <span class="text-xs text-primary-300">مسؤول</span>
            {:else}
              <span class="text-surface-600">—</span>
            {/if}
          </td>
          <td class="font-mono-data px-4 py-3 text-surface-300">
            <div>{user.quota_pages_used}/{user.quota_pages_limit} صفحة</div>
            <div>{user.quota_minutes_used}/{user.quota_minutes_limit} دقيقة</div>
          </td>
          <td class="font-mono-data px-4 py-3 text-surface-300">{user.job_count}</td>
          <td class="font-mono-data px-4 py-3 text-surface-500">{formatDateTime(user.created_at)}</td>
          <td class="px-4 py-3">
            {@render quotaForm(user, "quota_pages_limit", "حصة الصفحات")}
          </td>
          <td class="px-4 py-3">
            {@render quotaForm(user, "quota_minutes_limit", "حصة الدقائق")}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>
