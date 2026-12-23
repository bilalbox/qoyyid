import { apiFetch, throwOnError } from "./api";

export interface AdminUser {
	id: string;
	email: string;
	is_admin: boolean;
	quota_pages_limit: number;
	quota_pages_used: number;
	quota_minutes_limit: number;
	quota_minutes_used: number;
	created_at: string;
	job_count: number;
}

export interface AdminInvite {
	email: string;
	created_at: string;
	used_at: string | null;
}

export interface AdminJob {
	id: string;
	title: string | null;
	user_email: string;
	status: string;
	error: string | null;
	created_at: string;
	available: {
		pdf: boolean;
		response: boolean;
		document: boolean;
		docx: boolean;
	};
}

async function unwrap<T>(res: Response): Promise<T> {
	await throwOnError(res);
	return res.json() as Promise<T>;
}

export async function listUsers(): Promise<AdminUser[]> {
	const { users } = await unwrap<{ users: AdminUser[] }>(
		await apiFetch("/admin/api/users"),
	);
	return users;
}

export async function setUserQuota(
	id: string,
	quota: Partial<Pick<AdminUser, "quota_pages_limit" | "quota_minutes_limit">>,
): Promise<void> {
	await unwrap(
		await apiFetch(`/admin/api/users/${id}/quota`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(quota),
		}),
	);
}

export async function listInvites(): Promise<AdminInvite[]> {
	const { invites } = await unwrap<{ invites: AdminInvite[] }>(
		await apiFetch("/admin/api/invites"),
	);
	return invites;
}

export async function createInvite(email: string): Promise<void> {
	await unwrap(
		await apiFetch("/admin/api/invites", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email }),
		}),
	);
}

export interface AdminJobPage {
	jobs: AdminJob[];
	page: number;
	has_more: boolean;
}

export async function listAdminJobs(page: string): Promise<AdminJobPage> {
	return unwrap<AdminJobPage>(
		await apiFetch(`/admin/api/jobs?${new URLSearchParams({ page })}`),
	);
}

export async function reproduceDocument(id: string): Promise<void> {
	await unwrap(
		await apiFetch(`/admin/api/jobs/${id}/reproduce-document`, {
			method: "POST",
		}),
	);
}

export async function reproduceDocx(id: string): Promise<void> {
	await unwrap(
		await apiFetch(`/admin/api/jobs/${id}/reproduce-docx`, { method: "POST" }),
	);
}
