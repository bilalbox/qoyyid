import { describe, expect, it } from "vitest";
import {
	buildReview,
	isLowConfidence,
	LOW_CONFIDENCE,
	type Review,
	splitSuperscripts,
} from "../src/lib/review";
import { buildDocumentAndDocx } from "../src/merge";
import type { MistralBatchResultLine } from "../src/mistral";
import {
	SUPERSCRIPT_MARK_CLOSE as CLOSE,
	SUPERSCRIPT_MARK_OPEN as OPEN,
} from "../src/mistral-mapping";
import type { Block, Document } from "../src/types";
import { audioResult, pdfResult } from "./helpers/mistral";

async function build(
	modality: "pdf" | "audio",
	result: MistralBatchResultLine,
): Promise<{ doc: Document; review: Review }> {
	const { doc } = await buildDocumentAndDocx(
		{ file_key: "k", sha256: "s", title: "t", modality },
		"job-1",
		result,
	);
	return { doc, review: buildReview(doc) };
}

function shown(review: Review) {
	return review.pages.flatMap((page) => [...page.blocks, ...page.footnotes]);
}

function textOf(parts: { text: string }[]) {
	return parts.map((part) => part.text).join("");
}

function line(text: string) {
	return { text };
}

function onePage(blocks: Block[]): Review {
	return buildReview({ pages: [{ index: 0, blocks }] });
}

describe("review of the OCR fixture", () => {
	it("keeps reading order, with footnotes apart at the end of the page", async () => {
		const { doc, review } = await build("pdf", pdfResult("job-1"));
		const source = doc.pages?.[0]?.blocks ?? [];
		const expected = (footnote: boolean) =>
			source
				.filter((block) => (block.type === "footnote") === footnote)
				.map((block) =>
					block.lines
						.map((l) => l.text)
						.join(" ")
						.replaceAll(OPEN, "")
						.replaceAll(CLOSE, ""),
				);

		const [page] = review.pages;

		expect(page?.label).toBe("١٦٦");
		expect(page?.blocks.map((b) => textOf(b.parts))).toEqual(expected(false));
		expect(page?.footnotes.map((b) => textOf(b.parts))).toEqual(expected(true));
		expect(page?.footnotes.length).toBeGreaterThan(1);
	});

	it("turns inline references into superscripts and leaves no markers", async () => {
		const { review } = await build("pdf", pdfResult("job-1"));

		const superscripts = shown(review)
			.flatMap((block) => block.parts)
			.filter((part) => part.sup);

		expect(superscripts.map((part) => part.text)).toContain("(١)");
		const all = JSON.stringify(review);
		expect(all).not.toContain(OPEN);
		expect(all).not.toContain(CLOSE);
	});
});

describe("review of the audio fixture", () => {
	it("shows the turns in order and reports no scores", async () => {
		const { doc, review } = await build("audio", audioResult("job-1", 60));

		expect(shown(review).map((b) => textOf(b.parts))).toEqual(
			doc.pages?.[0]?.blocks.map((b) => b.lines.map((l) => l.text).join(" ")),
		);
		expect(review.pages[0]?.label).toBe("1");
		expect(review.hasScores).toBe(false);
		expect(review.lowCount).toBe(0);
	});
});

describe("buildReview", () => {
	it("sorts pages and blocks", () => {
		const review = buildReview({
			pages: [
				{ index: 1, blocks: [{ type: "body", lines: [line("third")] }] },
				{
					index: 0,
					blocks: [
						{ type: "body", reading_order: 1, lines: [line("second")] },
						{ type: "body", reading_order: 0, lines: [line("first")] },
					],
				},
			],
		});

		expect(shown(review).map((b) => textOf(b.parts))).toEqual([
			"first",
			"second",
			"third",
		]);
	});

	it("parses table rows", () => {
		const review = onePage([
			{
				type: "table",
				lines: [
					line("| أ | ب |"),
					line("|---|:---:|"),
					line(`| ج | د${OPEN}(١)${CLOSE} |`),
				],
			},
		]);

		expect(shown(review)[0]?.rows?.map((row) => row.map(textOf))).toEqual([
			["أ", "ب"],
			["ج", "د(١)"],
		]);
	});

	it("falls back to text for a table with no rows", () => {
		const review = onePage([{ type: "table", lines: [line("|---|")] }]);

		expect(shown(review)[0]?.rows).toBeNull();
		expect(textOf(shown(review)[0]?.parts ?? [])).toBe("|---|");
	});

	it("counts low-confidence blocks, footnotes included", () => {
		const review = onePage([
			{ type: "body", confidence: 0.5, lines: [line("a")] },
			{ type: "footnote", confidence: 0.2, lines: [line("b")] },
			{ type: "body", confidence: 0.99, lines: [line("c")] },
			{ type: "body", lines: [line("d")] },
		]);

		expect(review.hasScores).toBe(true);
		expect(review.lowCount).toBe(2);
		expect(shown(review).map((b) => b.low)).toEqual([true, false, false, true]);
	});

	it.each([
		["below", LOW_CONFIDENCE - 0.01, true],
		["at", LOW_CONFIDENCE, false],
		["above", LOW_CONFIDENCE + 0.01, false],
		["zero", 0, true],
		["missing", undefined, false],
	])("judges confidence %s the threshold", (_name, confidence, low) => {
		expect(isLowConfidence({ confidence })).toBe(low);
	});

	it("drops a marker that has no partner", () => {
		expect(splitSuperscripts(`a${OPEN}b`)).toEqual([
			{ text: "ab", sup: false },
		]);
	});
});
