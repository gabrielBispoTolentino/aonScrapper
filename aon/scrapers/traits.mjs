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

const TRAITS_QUERY = "category:trait AND url:/\\/Traits.aspx\\?ID=.*/";
const LOCAL_TRAITS_PATH = path.resolve("data", "traits.json");

export async function runTraitExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: TRAITS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const parsedTraits = [];
	for (const document of documents.filter((entry) => entry.type === "Trait" && entry.category === "trait")) {
		try {
			parsedTraits.push(parseTraitDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const localTraitSourceMap = loadLocalTraitSourceMap();
	const sourceDateMap = loadSourceDateMap();
	const traits = mergeTraits(parsedTraits, { localTraitSourceMap, sourceDateMap });

	writeJsonFile(path.join(outDir, "traits.json"), {
		trait: traits.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeMetaFile({
		outDir,
		contentType: "traits",
		total,
		exportedEntries: traits.length,
		exportedSources: new Set(traits.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${traits.length} live AoN trait entries to ${path.join(outDir, "traits.json")}`);
}

function parseTraitDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const categories = Array.isArray(document.trait_group) ? document.trait_group.map((value) => cleanInlineText(value)).filter(Boolean) : [];
	const body = extractTraitBody(markdown);
	const entries = parseRichEntries(body);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		remaster: document.remaster_id ? true : undefined,
		categories,
		entries: entries.length ? entries : ["{@note No entries available.}"],
	});
}

function extractTraitBody(markdown) {
	const sourceBlock = markdown.match(/\*\*Source\*\*.*?(?:\n|$)([\s\S]*)$/i)?.[1] ?? "";
	return sourceBlock.trim();
}

function loadLocalTraitSourceMap() {
	const traitRows = JSON.parse(readFileSync(LOCAL_TRAITS_PATH, "utf8")).trait ?? [];
	return new Map(
		traitRows
			.filter((row) => row?.name && row?.source)
			.map((row) => [row.name, row.source]),
	);
}

function loadSourceDateMap() {
	const sourceRows = JSON.parse(readFileSync(SOURCE_DATA_PATH, "utf8")).source ?? [];
	return new Map(
		sourceRows
			.filter((row) => row?.source)
			.map((row) => [row.source, row.date ?? "9999-99-99"]),
	);
}

function mergeTraits(traits, { localTraitSourceMap, sourceDateMap }) {
	const grouped = new Map();
	for (const trait of traits) {
		const bucket = grouped.get(trait.name) ?? [];
		bucket.push(trait);
		grouped.set(trait.name, bucket);
	}

	return [...grouped.values()]
		.map((group) => mergeTraitGroup(group, { localTraitSourceMap, sourceDateMap }))
		.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }));
}

function mergeTraitGroup(group, { localTraitSourceMap, sourceDateMap }) {
	if (group.length === 1) {
		return group[0];
	}

	const preferredSource = localTraitSourceMap.get(group[0].name);
	const sorted = [...group].sort((left, right) => compareTraitRows(left, right, sourceDateMap));
	const primary = preferredSource
		? sorted.find((entry) => entry.source === preferredSource) ?? sorted[0]
		: sorted[0];
	const others = sorted.filter((entry) => entry !== primary);
	const categories = [...new Set(sorted.flatMap((entry) => entry.categories ?? []))];
	const entries = [...(primary.entries ?? [])];
	const otherSourceRefs = buildOtherSourceRefs(primary, others, sourceDateMap);

	for (const other of others) {
		if (areJsonEqual(other.entries ?? [], primary.entries ?? [])) {
			continue;
		}
		entries.push(removeUndefined({
			type: "entriesOtherSource",
			source: other.source,
			page: other.page,
			entries: other.entries,
		}));
	}

	return removeUndefined({
		...primary,
		categories,
		entries,
		otherSources: Object.keys(otherSourceRefs).length ? otherSourceRefs : undefined,
	});
}

function compareTraitRows(left, right, sourceDateMap) {
	const leftDate = sourceDateMap.get(left.source) ?? "9999-99-99";
	const rightDate = sourceDateMap.get(right.source) ?? "9999-99-99";
	if (leftDate !== rightDate) {
		return leftDate.localeCompare(rightDate);
	}
	return (left.page ?? Number.MAX_SAFE_INTEGER) - (right.page ?? Number.MAX_SAFE_INTEGER);
}

function buildOtherSourceRefs(primary, others, sourceDateMap) {
	const refs = others.map((entry) => `${entry.source}|${entry.page ?? ""}`.replace(/\|$/, ""));
	if (!refs.length) {
		return {};
	}

	const primaryDate = sourceDateMap.get(primary.source) ?? "9999-99-99";
	const hasEarlierSource = others.some((entry) => (sourceDateMap.get(entry.source) ?? "9999-99-99").localeCompare(primaryDate) < 0);
	const label = hasEarlierSource ? "Originally" : "Reprinted";
	return { [label]: refs };
}

function areJsonEqual(left, right) {
	return JSON.stringify(left) === JSON.stringify(right);
}
