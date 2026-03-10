import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanOutputFiles,
	cleanParagraph,
	fetchAllDocuments,
	loadSourceRegistry,
	isRemasterSource,
	parseArgs,
	parsePositiveInteger,
	parseSourceInfo,
	preprocessMarkdown,
	removeUndefined,
	toKebabCase,
	unique,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";

const BACKGROUNDS_QUERY = "category:background AND url:/\\/Backgrounds.aspx.*/";

export async function runBackgroundExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;
	const sourceCodes = options.sources
		? new Set(options.sources.split(",").map((value) => value.trim()).filter(Boolean))
		: null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const { documents, total } = await fetchAllDocuments({
		query: BACKGROUNDS_QUERY,
		pageSize,
		limit,
	});
	const parseFailures = [];
	const backgrounds = documents
		.map((document) => normalizeBackgroundDocument(document, sourceRegistry, parseFailures))
		.filter(Boolean)
		.filter((background) => !sourceCodes || sourceCodes.has(background.source));

	const result = writeBackgroundOutput({
		backgrounds,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(
		`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN background entries to ${result.outputDir}`,
	);
}

function normalizeBackgroundDocument(document, sourceRegistry, parseFailures) {
	try {
		const sourceInfo = parseSourceInfo(document);
		const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
		return parseBackgroundDocument(document, sourceCode, sourceInfo.page);
	} catch (error) {
		parseFailures.push({
			name: document.name,
			sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
			url: document.url ?? null,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

function parseBackgroundDocument(document, sourceCode, page) {
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const sourceEnd = markdown.indexOf("</column>");
	const body = sourceEnd === -1 ? markdown : markdown.slice(sourceEnd + "</column>".length);
	const paragraphs = body
		.replace(/<traits>[\s\S]*?<\/traits>/i, "")
		.split(/\n{2,}/)
		.map((part) => cleanParagraph(part.replace(/<\/?[^>]+>/g, " ")))
		.filter(Boolean);

	const boosts = parseBackgroundBoosts(document, paragraphs);
	const lore = parseBackgroundLore(document, paragraphs);
	const spells = parseBackgroundSpells(paragraphs);
	const miscTags = parseBackgroundMiscTags(paragraphs);

	return removeUndefined({
		name: document.name,
		source: sourceCode,
		page,
		traits: document.rarity && document.rarity !== "common" ? [cleanInlineText(document.rarity).toLowerCase()] : undefined,
		entries: paragraphs,
		boosts,
		skills: unique((document.skill ?? []).filter((value) => !/\bLore$/i.test(value)).map((value) => cleanInlineText(value).toLowerCase())),
		lore: lore.length ? lore : undefined,
		feats: unique((document.feat ?? []).map((value) => cleanInlineText(value))),
		spells: spells.length ? spells : undefined,
		miscTags: miscTags.length ? miscTags : undefined,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function parseBackgroundBoosts(document, paragraphs) {
	const joined = paragraphs.join(" ");
	if (/three free ability boosts/i.test(joined)) {
		return ["free", "free", "free"];
	}

	const attributes = (document.attribute ?? []).map((value) => cleanInlineText(value).toLowerCase());
	if (attributes.length >= 2) {
		return [...attributes, "free"];
	}

	if (/one is a free ability boost/i.test(joined)) {
		return [...attributes, "free"];
	}

	return attributes.length ? attributes : undefined;
}

function parseBackgroundLore(document, paragraphs) {
	const directLore = (document.skill ?? [])
		.filter((value) => /\bLore$/i.test(value))
		.map((value) => cleanInlineText(value).replace(/\s+Lore$/i, ""));

	if (directLore.length) {
		return unique(directLore);
	}

	const joined = paragraphs.join(" ");
	const matches = [...joined.matchAll(/{@skill Lore}(?: skill)?(?: related to | for | associated with | of )([^.;]+)/gi)];
	return unique(matches.map((match) => cleanInlineText(match[1]).replace(/\s+skill$/i, "")));
}

function parseBackgroundSpells(paragraphs) {
	const spells = [];
	for (const paragraph of paragraphs) {
		for (const match of paragraph.matchAll(/{@spell ([^}|]+)(?:\|[^}]+)?}/gi)) {
			spells.push(cleanInlineText(match[1]));
		}
	}
	return unique(spells);
}

function parseBackgroundMiscTags(paragraphs) {
	const joined = paragraphs.join(" ");
	const tags = [];
	if (/GM chooses/i.test(joined) || /you and the GM/i.test(joined)) {
		tags.push("GMInfluence");
	}
	return tags;
}

function writeBackgroundOutput({ backgrounds, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const backgroundsDir = path.join(outDir, "backgrounds");
	cleanOutputFiles(backgroundsDir, /^backgrounds-.*\.json$/i);

	const grouped = new Map();
	for (const background of backgrounds) {
		if (!grouped.has(background.source)) {
			grouped.set(background.source, []);
		}
		grouped.get(background.source).push(background);
	}

	const sourceCodes = [...grouped.keys()].sort((left, right) => left.localeCompare(right, "en", { numeric: true, sensitivity: "base" }));
	const index = {};
	for (const sourceCode of sourceCodes) {
		const fileName = `backgrounds-${toKebabCase(sourceCode)}.json`;
		index[sourceCode] = fileName;
		writeJsonFile(path.join(backgroundsDir, fileName), {
			background: grouped.get(sourceCode),
		});
	}

	writeJsonFile(path.join(backgroundsDir, "index.json"), index);
	writeMetaFile({
		outDir,
		contentType: "backgrounds",
		total,
		exportedEntries: backgrounds.length,
		exportedSources: sourceCodes.length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: sourceCodes.length + 3,
		recordCount: backgrounds.length,
		outputDir: backgroundsDir,
	};
}
