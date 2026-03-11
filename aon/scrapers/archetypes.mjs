import { mkdirSync } from "node:fs";
import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	fetchAllDocuments,
	isRemasterSource,
	loadSourceRegistry,
	parsePositiveInteger,
	parseSourceInfo,
	parseTitleBlocks,
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	stripContainerTags,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const ARCHETYPES_QUERY = "category:archetype AND url:/\\/Archetypes.aspx\\?ID=.*/";
const FEATS_QUERY = "category:feat AND url:/\\/Feats.aspx.*/";

export async function runArchetypeExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const [{ documents, total }, featLookup] = await Promise.all([
		fetchAllDocuments({
			query: ARCHETYPES_QUERY,
			pageSize,
			limit,
		}),
		buildFeatLookup(sourceRegistry),
	]);

	const parseFailures = [];
	const archetypes = [];
	for (const document of documents.filter((entry) => entry.type === "Archetype" && entry.category === "archetype")) {
		try {
			archetypes.push(parseArchetypeDocument(document, sourceRegistry, featLookup));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	writeJsonFile(path.join(outDir, "archetypes.json"), {
		archetype: archetypes.sort(sortByNameSourcePage),
	});
	writeMetaFile({
		outDir,
		contentType: "archetypes",
		total,
		exportedEntries: archetypes.length,
		exportedSources: new Set(archetypes.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${archetypes.length} live AoN archetype entries to ${path.join(outDir, "archetypes.json")}`);
}

async function buildFeatLookup(sourceRegistry) {
	const { documents } = await fetchAllDocuments({
		query: FEATS_QUERY,
		pageSize: DEFAULT_PAGE_SIZE,
	});

	const out = new Map();
	for (const document of documents) {
		const id = getDocumentId(document.id);
		if (id === null) {
			continue;
		}
		const sourceInfo = parseSourceInfo(document);
		out.set(id, {
			name: cleanInlineText(document.name),
			source: sourceRegistry.resolve(sourceInfo.sourceName),
			level: typeof document.level === "number" ? document.level : null,
		});
	}
	return out;
}

function parseArchetypeDocument(document, sourceRegistry, featLookup) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const body = extractArchetypeBody(markdown);
	const titleBlocks = parseTitleBlocks(body.remaining);
	const entries = [
		...parseRichEntries(body.intro),
		...titleBlocks
			.filter((block) => block.level >= 3)
			.map((block) => removeUndefined({
				type: `pf2-h${block.level}`,
				name: cleanInlineText(block.name),
				page: sourceInfo.page,
				level: parseSectionLevel(block.name),
				entries: parseRichEntries(block.body),
			}))
			.filter((entry) => Array.isArray(entry.entries) && entry.entries.length),
	];

	const extraFeats = [...new Set(
		[...body.raw.matchAll(/<document level="2" id="feat-(\d+)"\s*\/>/gi)]
			.map((match) => featLookup.get(Number(match[1])))
			.filter(Boolean)
			.filter((feat) => !/\bdedication\b/i.test(feat.name))
			.map((feat) => `${feat.level ?? "?"}|${feat.name}|${feat.source}`),
	)];

	const miscTags = inferMiscTags(document, body.raw);
	const benefits = inferBenefits(body.raw);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		entries: entries.length ? entries : undefined,
		benefits: benefits.length ? benefits : undefined,
		miscTags: miscTags.length ? miscTags : undefined,
		dedicationLevel: typeof document.level === "number" ? document.level : undefined,
		extraFeats: extraFeats.length ? extraFeats : undefined,
		rarity: document.rarity && document.rarity !== "common" ? document.rarity.toLowerCase() : (traits.find(isRarityTrait) ?? undefined),
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function extractArchetypeBody(markdown) {
	const withoutHeader = markdown
		.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*<row[\s\S]*?<column gap="medium" flex="1 1 400px">/i, "")
		.replace(/^\s*<traits>[\s\S]*?<\/traits>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.replace(/^\s*<\/column>\s*<column[\s\S]*?<\/column>\s*<\/row>\s*/i, "")
		.trim();
	const firstTitleIndex = withoutHeader.search(/<title level="3"/i);
	const intro = firstTitleIndex === -1 ? withoutHeader : withoutHeader.slice(0, firstTitleIndex);
	const remaining = firstTitleIndex === -1 ? "" : withoutHeader.slice(firstTitleIndex);
	return {
		raw: withoutHeader,
		intro,
		remaining,
	};
}

function parseSectionLevel(name) {
	const match = cleanInlineText(name).match(/\((\d+)(?:st|nd|rd|th)\)$/i);
	return match ? Number(match[1]) : undefined;
}

function inferMiscTags(document, content) {
	const tags = [];
	for (const value of document.archetype_category ?? []) {
		const cleaned = cleanInlineText(value);
		if (cleaned) {
			tags.push(cleaned);
		}
	}
	if (/class archetype/i.test(content) && !tags.includes("Class Archetype")) {
		tags.push("Class Archetype");
	}
	return [...new Set(tags)];
}

function inferBenefits(content) {
	const text = stripContainerTags(content).toLowerCase();
	const benefits = [];
	if (/animal companion/i.test(text)) {
		benefits.push("Animal Companion");
	}
	if (/\bfamiliar\b/i.test(text)) {
		benefits.push("Familiar");
	}
	if (/\balchemy\b/i.test(text)) {
		benefits.push("Alchemy");
	}
	if (/\bspell(?:casting| slots?)\b|\bcantrip\b|\bfocus spell\b/i.test(text)) {
		benefits.push("Spellcasting");
	}
	if (/\bcomposition\b/i.test(text)) {
		benefits.push("Composition Spells");
	}
	return [...new Set(benefits)];
}

function isRarityTrait(value) {
	return ["common", "uncommon", "rare", "unique"].includes(value);
}

function getDocumentId(value) {
	const match = String(value ?? "").match(/-(\d+)$/);
	return match ? Number(match[1]) : null;
}

function sortByNameSourcePage(left, right) {
	return left.name.localeCompare(right.name, "en", { sensitivity: "base" })
		|| left.source.localeCompare(right.source, "en", { sensitivity: "base" })
		|| (left.page ?? 0) - (right.page ?? 0);
}
