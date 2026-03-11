import {
	cleanInlineText,
	cleanParagraph,
	parseBodyEntries,
	parseTitleBlocks,
	preprocessMarkdown,
	removeUndefined,
	stripContainerTags,
} from "./shared.mjs";

const SUCCESS_DEGREE_LABELS = ["Critical Success", "Success", "Failure", "Critical Failure"];

export function parseRichEntries(content, { page = undefined } = {}) {
	const entries = [];
	const parts = splitContentBlocks(content);
	let successDegree = null;

	const flushSuccessDegree = () => {
		if (!successDegree || !Object.keys(successDegree).length) {
			return;
		}
		entries.push({
			type: "successDegree",
			entries: successDegree,
		});
		successDegree = null;
	};

	for (const part of parts) {
		if (/^<table>/i.test(part)) {
			flushSuccessDegree();
			const table = parseHtmlTable(part, { page });
			if (table) {
				entries.push(table);
			}
			continue;
		}

		const affliction = parseAfflictionBlock(part);
		if (affliction) {
			flushSuccessDegree();
			entries.push(affliction);
			continue;
		}

		const successMatch = part.match(/^\*\*(Critical Success|Success|Failure|Critical Failure)\*\*\s*([\s\S]*)$/i);
		if (successMatch) {
			successDegree ??= {};
			successDegree[normalizeSuccessLabel(successMatch[1])] = parseParagraphValue(successMatch[2]);
			continue;
		}

		flushSuccessDegree();
		entries.push(...parseBodyEntries(part));
	}

	flushSuccessDegree();
	return entries;
}

export function parseHeightenedEntries(content) {
	const out = {};
	const plusX = {};
	const X = {};

	for (const match of preprocessMarkdown(content).matchAll(/\*\*Heightened \(([^)]+)\)\*\*\s*([\s\S]*?)(?=(?:\n\*\*Heightened \(|$))/gi)) {
		const label = cleanInlineText(match[1]);
		const entry = parseRichEntries(match[2]).flatMap((value) => Array.isArray(value) ? value : [value]);
		if (!entry.length) {
			continue;
		}

		const plusMatch = label.match(/^\+(\d+)$/);
		if (plusMatch) {
			plusX[plusMatch[1]] = entry;
			continue;
		}

		const rankMatch = label.match(/^(\d+)(?:st|nd|rd|th)$/i);
		if (rankMatch) {
			X[rankMatch[1]] = entry;
			continue;
		}

		out[label] = entry;
	}

	return removeUndefined({
		...out,
		plusX: Object.keys(plusX).length ? plusX : undefined,
		X: Object.keys(X).length ? X : undefined,
	});
}

export function splitContentBlocks(content) {
	return stripContainerTags(content)
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter(Boolean);
}

export function parseHtmlTable(content, { page = undefined } = {}) {
	const tableHtml = content.match(/<table>([\s\S]*?)<\/table>/i)?.[1];
	if (!tableHtml) {
		return null;
	}

	const rows = [...tableHtml.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)].map((rowMatch) => {
		return [...rowMatch[1].matchAll(/<t[dh]>([\s\S]*?)<\/t[dh]>/gi)].map((cellMatch) => {
			return cleanParagraph(cellMatch[1].replace(/<\/?[^>]+>/g, " "));
		});
	}).filter((row) => row.length);

	if (!rows.length) {
		return null;
	}

	return removeUndefined({
		type: "table",
		page,
		labelRowIdx: [0],
		rows,
	});
}

export function parseTitledSections(content, { page = undefined, minLevel = 2 } = {}) {
	return parseTitleBlocks(content)
		.filter((block) => block.level >= minLevel)
		.map((block) => ({
			type: `pf2-h${block.level}`,
			page,
			name: cleanInlineText(block.name),
			entries: parseRichEntries(block.body, { page }),
		}))
		.filter((block) => block.entries.length);
}

function parseAfflictionBlock(content) {
	const cleaned = preprocessMarkdown(content).trim();
	if (!/\*\*Stage\s+\d+\*\*/i.test(cleaned)) {
		return null;
	}

	const nameMatch = cleaned.match(/^\*\*([^*]+)\*\*\s*(?:\(([^)]+)\))?(?:;\s*)?(.*)$/i);
	if (!nameMatch) {
		return null;
	}

	const name = cleanInlineText(nameMatch[1]);
	const traits = nameMatch[2]
		? nameMatch[2].split(",").map((value) => cleanInlineText(value).toLowerCase()).filter(Boolean)
		: [];
	const tail = nameMatch[3];
	const noteParts = [];
	const levelMatch = tail.match(/\*\*Level\*\*\s*(\d+)/i);
	const dcMatch = tail.match(/\*\*DC\*\*\s*(\d+)/i);
	const saveMatch = tail.match(/\*\*Saving Throw\*\*\s*([A-Za-z]+)/i);
	const onsetMatch = tail.match(/\*\*Onset\*\*\s*([^;]+)/i);
	const maxDurationMatch = tail.match(/\*\*Maximum Duration\*\*\s*([^;]+)/i);

	let beforeStages = cleaned.split(/\*\*Stage\s+\d+\*\*/i)[0];
	beforeStages = beforeStages
		.replace(/^\*\*[^*]+\*\*\s*(?:\([^)]+\))?(?:;\s*)?/i, "")
		.replace(/\*\*Level\*\*\s*\d+\.?/gi, "")
		.replace(/\*\*DC\*\*\s*\d+\.?/gi, "")
		.replace(/\*\*Saving Throw\*\*\s*[A-Za-z]+\.?/gi, "")
		.replace(/\*\*Onset\*\*\s*[^;]+;?/gi, "")
		.replace(/\*\*Maximum Duration\*\*\s*[^;]+;?/gi, "")
		.trim();
	if (beforeStages) {
		noteParts.push(cleanParagraph(beforeStages));
	}

	const stages = [];
	for (const match of cleaned.matchAll(/\*\*Stage\s+(\d+)\*\*\s*([^;]+?)(?:\(([^)]+)\))?(?=(?:;\s*\*\*Stage\s+\d+\*\*|$))/gi)) {
		stages.push(removeUndefined({
			stage: Number(match[1]),
			entry: cleanParagraph(match[2]),
			duration: match[3] ? cleanParagraph(match[3]) : undefined,
		}));
	}

	return removeUndefined({
		type: "affliction",
		name,
		traits: traits.length ? traits : undefined,
		level: levelMatch ? Number(levelMatch[1]) : undefined,
		DC: dcMatch ? Number(dcMatch[1]) : undefined,
		savingThrow: saveMatch ? cleanInlineText(saveMatch[1]) : undefined,
		onset: onsetMatch ? cleanParagraph(onsetMatch[1]) : undefined,
		maxDuration: maxDurationMatch ? cleanParagraph(maxDurationMatch[1]) : undefined,
		note: noteParts.length ? noteParts.join(" ") : undefined,
		stages: stages.length ? stages : undefined,
	});
}

function normalizeSuccessLabel(value) {
	return SUCCESS_DEGREE_LABELS.find((label) => label.toLowerCase() === value.toLowerCase()) ?? cleanInlineText(value);
}

function parseParagraphValue(content) {
	const parsed = parseBodyEntries(content);
	if (!parsed.length) {
		return "";
	}
	return parsed.length === 1 ? parsed[0] : parsed;
}
