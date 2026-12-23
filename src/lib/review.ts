import {
	parseTableRows,
	SUPERSCRIPT_MARK_CLOSE,
	SUPERSCRIPT_MARK_OPEN,
} from "../mistral-mapping";
import type { Block, BlockType, Document, Page } from "../types";

/** A starting guess, to be adjusted once real scores have been seen. */
export const LOW_CONFIDENCE = 0.85;

export interface TextPart {
	text: string;
	sup: boolean;
}

export interface ReviewBlock {
	type: BlockType;
	low: boolean;
	parts: TextPart[];
	/** Set for a table whose rows parsed; `parts` is then not shown. */
	rows: TextPart[][][] | null;
}

export interface ReviewPage {
	/** The printed page number, else the page's position. */
	label: string;
	blocks: ReviewBlock[];
	footnotes: ReviewBlock[];
}

export interface Review {
	pages: ReviewPage[];
	lowCount: number;
	/** False for audio and older jobs, where nothing flagged means nothing. */
	hasScores: boolean;
}

export function isLowConfidence({
	confidence,
}: Pick<Block, "confidence">): boolean {
	return typeof confidence === "number" && confidence < LOW_CONFIDENCE;
}

const SUPERSCRIPT = new RegExp(
	`${SUPERSCRIPT_MARK_OPEN}([^${SUPERSCRIPT_MARK_CLOSE}]*)${SUPERSCRIPT_MARK_CLOSE}`,
);
const STRAY_MARKS = new RegExp(
	`[${SUPERSCRIPT_MARK_OPEN}${SUPERSCRIPT_MARK_CLOSE}]`,
	"g",
);

export function splitSuperscripts(text: string): TextPart[] {
	// Splitting on a capturing group alternates plain text and captures.
	return text
		.split(SUPERSCRIPT)
		.map((part, i) => ({
			text: part.replace(STRAY_MARKS, ""),
			sup: i % 2 === 1,
		}))
		.filter((part) => part.text);
}

function reviewBlock(block: Block): ReviewBlock {
	const rows = block.type === "table" ? parseTableRows(block.lines) : [];
	const separator = block.type === "table" ? "\n" : " ";
	return {
		type: block.type,
		low: isLowConfidence(block),
		parts: splitSuperscripts(
			block.lines.map((line) => line.text).join(separator),
		),
		rows: rows.length
			? rows.map((cells) => cells.map(splitSuperscripts))
			: null,
	};
}

function reviewPage(page: Page): ReviewPage {
	const blocks = [...page.blocks]
		.sort((a, b) => (a.reading_order ?? 0) - (b.reading_order ?? 0))
		.map(reviewBlock)
		.filter((block) => block.parts.length);
	return {
		label: page.label ?? String(page.index + 1),
		blocks: blocks.filter((block) => block.type !== "footnote"),
		footnotes: blocks.filter((block) => block.type === "footnote"),
	};
}

export function buildReview(doc: Document): Review {
	const source = [...(doc.pages ?? [])].sort((a, b) => a.index - b.index);
	const pages = source.map(reviewPage);
	return {
		pages,
		lowCount: pages
			.flatMap((page) => [...page.blocks, ...page.footnotes])
			.filter((block) => block.low).length,
		hasScores: source.some((page) =>
			page.blocks.some((block) => typeof block.confidence === "number"),
		),
	};
}
