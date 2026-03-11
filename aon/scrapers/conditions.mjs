import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	loadSourceRegistry,
	parsePositiveInteger,
	parseSourceInfo,
	preprocessMarkdown,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
	fetchAllDocuments,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const CONDITIONS_QUERY = "category:condition AND url:/\\/Conditions.aspx\\?ID=.*/";
const LOCAL_CONDITIONS_PATH = path.resolve("data", "conditions.json");

export async function runConditionExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: CONDITIONS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const parsedConditions = [];
	for (const document of documents.filter((entry) => entry.type === "Condition" && entry.category === "condition")) {
		try {
			parsedConditions.push(parseConditionDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const conditions = mergeByPreferredSource(parsedConditions, loadPreferredSourceMap(LOCAL_CONDITIONS_PATH, "condition"));

	writeJsonFile(path.join(outDir, "conditions.json"), {
		condition: conditions.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeMetaFile({
		outDir,
		contentType: "conditions",
		total,
		exportedEntries: conditions.length,
		exportedSources: new Set(conditions.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${conditions.length} live AoN condition entries to ${path.join(outDir, "conditions.json")}`);
}

function parseConditionDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const entries = parseRichEntries(extractConditionBody(markdown));

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		remaster: document.remaster_id ? true : undefined,
		entries: entries.length ? entries : undefined,
	});
}

function extractConditionBody(markdown) {
	return markdown.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
}

function loadPreferredSourceMap(filePath, arrayKey) {
	const rows = JSON.parse(readFileSync(filePath, "utf8"))[arrayKey] ?? [];
	return new Map(rows.filter((row) => row?.name && row?.source).map((row) => [row.name, row.source]));
}

function mergeByPreferredSource(entries, preferredSourceMap) {
	const grouped = new Map();
	for (const entry of entries) {
		const bucket = grouped.get(entry.name) ?? [];
		bucket.push(entry);
		grouped.set(entry.name, bucket);
	}

	return [...grouped.entries()]
		.map(([name, bucket]) => bucket.find((entry) => entry.source === preferredSourceMap.get(name)) ?? bucket[0])
		.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }));
}
