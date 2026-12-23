# Cloud orchestrator deployment

## Local dev

Local development uses its own R2 bucket, `qoyyid-assets-dev`, and a local D1
database. Uploads go from the browser straight to R2, so the Worker has to read the
same real bucket, and it must never be the production one. One-time setup:

1. Create the bucket `qoyyid-assets-dev` in the Cloudflare dashboard.
2. Give it this CORS rule (R2 > bucket > Settings > CORS policy):

```json
[
	{
		"AllowedOrigins": ["http://localhost:8787"],
		"AllowedMethods": ["PUT"],
		"AllowedHeaders": ["content-type"]
	}
]
```

3. Give the R2 API token whose keys are in `.env` Object Read & Write access to it.
4. Run `pnpm exec wrangler login`, which the remote bucket binding needs.

Then:

```bash
pnpm install
cp .env.example .env   # MISTRAL_API_KEY, GOOGLE_CLIENT_ID/SECRET, ADMIN_EMAILS, R2 keys, …
pnpm db:migrate:local
pnpm dev               # wrangler dev --env dev
```

`wrangler dev` reads secrets from `.env` (or `-e/--env-file`) automatically. The
`dev` environment in `wrangler.jsonc` has no custom domain and no cron trigger, so
jobs are not polled on a schedule locally.

Google OAuth requires `http://localhost:8787/auth/google/callback` registered as an
authorized redirect URI on the Google OAuth client used for `GOOGLE_CLIENT_ID`.

Mistral has no documented sandbox/mock mode — local testing hits the real API and
costs real (small) money. Budget a handful of test pages.

## One-time setup

1. Create remote R2 bucket `qoyyid-assets` and D1 database `qoyyid-jobs` in the Cloudflare
   dashboard (`database_id` is set in `wrangler.jsonc`).
2. Apply migrations remotely:

```bash
pnpm db:migrate:remote
```

3. Set production secrets from the same `.env` file, in one shot (do **not** commit
   `.env` — applies additively, safe to re-run, never deletes existing secrets):

```bash
pnpm exec wrangler deploy --secrets-file=.env
```

Or set them one at a time instead:

```bash
pnpm exec wrangler secret put MISTRAL_API_KEY
pnpm exec wrangler secret put GOOGLE_CLIENT_ID
pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET
pnpm exec wrangler secret put ADMIN_EMAILS   # comma-separated list of admin emails
pnpm exec wrangler secret put CLOUDFLARE_ACCOUNT_ID  # account that owns the bucket
pnpm exec wrangler secret put R2_ACCESS_KEY_ID       # R2 API token, for presigned URLs
pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY   # secret of the same token
pnpm exec wrangler secret put TURNSTILE_SECRET_KEY
pnpm exec wrangler secret put FCM_SERVICE_ACCOUNT_JSON
```

4. Deploy (if you didn't already via `--secrets-file` above):

```bash
pnpm deploy
```

Worker URL: `https://qoyyid.23p.dev` (custom domain route, see `wrangler.jsonc`).

5. Set the CORS rule on the `qoyyid-assets` bucket (dashboard > R2 > bucket >
   Settings > CORS policy). The browser uploads files straight to R2, so without
   it uploads fail. Remove `http://localhost:8787` if an earlier setup added it:

```json
[
	{
		"AllowedOrigins": ["https://qoyyid.23p.dev"],
		"AllowedMethods": ["PUT"],
		"AllowedHeaders": ["content-type"]
	}
]
```

## Uploads

- PDFs are limited to 50 MB, checked again on the stored object before the job is
  submitted.
- New users have page and minute quotas of 0. An admin must grant them (Admin >
  Users) before a user can upload.

## Admin bootstrap

The first login from an email listed in `ADMIN_EMAILS` is automatically granted
`is_admin = 1` and bypasses the invite requirement — no manually pre-seeded `invites`
row is needed for the first admin account.
