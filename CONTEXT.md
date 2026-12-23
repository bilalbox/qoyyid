# Qoyyid

Cloud OCR pipeline for classical Arabic manuscripts: PDFs go to Mistral's batch OCR API, the response is mapped into qoyyid's own Document schema, and a formatted .docx comes out the other end.

## Language

**Job** (Arabic UI: **طلب**):
One user-submitted file (PDF or Audio) moving through the pipeline (upload → Mistral batch submit/poll → merge → done/failed). Rows in the `jobs` table; artifacts live in R2 under `jobs/<id>/`.

**Mistral response** (aka raw response):
The single JSONL result line Mistral's batch API returns for one job's `custom_id` — `{ custom_id, response: { body: { pages } }, error }`, completely unprocessed. Stored verbatim at `jobs/<id>/mistral_response.json`, immediately after fetch and before mapping runs, so it survives even if mapping/docx-export subsequently throws. This is the only artifact that lets a job be reprocessed without re-submitting the PDF to Mistral (Mistral doesn't retain batch output indefinitely).
_Avoid_: raw OCR output, batch result (ambiguous between the single line and the full JSONL file)

**Document** (Arabic UI: **مستند**):
Qoyyid's own schema (`src/types.ts`) — pages of typed blocks (heading/body/footnote/etc.) — produced by mapping a Mistral response through `mapMistralPageToQoyyidPage` (for PDFs) or the audio equivalent, then normalized. Stored at `jobs/<id>/document.json`. Mirrors `qoyyid/core/document.py`. For audio, the entire transcript is mapped into this same schema as textual blocks to reuse docx generation.

**Reproduce** (Arabic UI: **إعادة إنشاء**):
Re-running a deterministic processing step against an already-stored artifact, without contacting Mistral again. Two independent actions: **reproduce document.json** (re-map from the stored Mistral response, then cascade into a docx rebuild) and **reproduce docx** (re-run only `documentToDocxBuffer` against the current stored document.json). Always overwrites the existing artifact in place — the Mistral response is the permanent source of truth, so nothing is lost by overwriting; see [ADR 0001](./docs/adr/0001-reproduce-overwrites-in-place.md).
_Avoid_: reprocess, regenerate, retry (retry implies re-contacting Mistral, which this never does)

**Retry** (Arabic UI: **إعادة المحاولة**):
The owner's action on a failed job. It contacts Mistral again with the stored upload. The exception is a job whose Mistral response is already stored: retrying it only reproduces, at no further Mistral cost.

**Delete** (Arabic UI: **حذف**):
The owner's permanent removal of a finished or failed job and its artifacts. The usage ledger and quota keep what the job cost, and a source upload that another job refers to is kept.

## UI Guidelines

The entire user-facing UI is hardcoded to Arabic and RTL (`dir="rtl" lang="ar"`). No English fallback or i18n logic is used. See the `ux-writing-arabic` guidelines for tone and formatting rules (direct verbs, concise, courteous).
