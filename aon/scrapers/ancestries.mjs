import path from "node:path";

import {
	AON_SITE_ORIGIN,
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanOutputFiles,
	cleanParagraph,
	fetchAllDocuments,
	formatLanguageTag,
	loadSourceRegistry,
	normalizeName,
	parseBodyEntries,
	parseHeadingSections,
	parseSourceInfo,
	parseTitleBlocks,
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	replaceAonLinks,
	isRemasterSource,
	stripContainerTags,
	toKebabCase,
	unique,
	writeJsonFile,
	writeMetaFile,
	parsePositiveInteger,
} from "../core/shared.mjs";

const ANCESTRIES_QUERY = "category:ancestry AND url:/\\/Ancestries.aspx.*/";
const HERITAGES_QUERY = "category:heritage AND url:/\\/Heritages.aspx.*/";

export async function runAncestryExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const [{ documents: ancestryDocuments, total }, { documents: heritageDocuments }] = await Promise.all([
		fetchAllDocuments({ query: ANCESTRIES_QUERY, pageSize, limit }),
		fetchAllDocuments({ query: HERITAGES_QUERY, pageSize }),
	]);

	const parseFailures = [];
	const ancestries = ancestryDocuments
		.map((document) => normalizeAncestryDocument(document, sourceRegistry, parseFailures))
		.filter(Boolean);

	const heritageBuckets = groupHeritagesByParent({
		heritageDocuments,
		sourceRegistry,
		ancestries,
		parseFailures,
	});

	for (const ancestry of ancestries) {
		const heritageEntries = heritageBuckets.byParent.get(normalizeName(ancestry.name)) ?? [];
		if (heritageEntries.length) {
			ancestry.heritageInfo = [`Choose one of the following ${ancestry.name.toLowerCase()} heritages at 1st level.`];
			ancestry.heritage = heritageEntries;
		}
	}

	const result = writeAncestryOutput({
		ancestries,
		versatileHeritages: heritageBuckets.versatileHeritages,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(
		`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN ancestry entries to ${result.outputDir}`,
	);
}

function normalizeAncestryDocument(document, sourceRegistry, parseFailures) {
	try {
		const sourceInfo = parseSourceInfo(document);
		const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
		return parseAncestryDocument(document, sourceCode, sourceInfo.page);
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

function parseAncestryDocument(document, sourceCode, page) {
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traitsMatch = markdown.match(/<traits>([\s\S]*?)<\/traits>/i);
	const traits = traitsMatch ? parseTraitLabels(traitsMatch[1]) : [];
	const mechanicsIndex = markdown.search(/<title level="2">[^<]*Mechanics<\/title>/i);
	const preMechanics = mechanicsIndex === -1 ? markdown : markdown.slice(0, mechanicsIndex);
	const mechanicsBody = mechanicsIndex === -1 ? "" : markdown.slice(mechanicsIndex);
	const flavor = extractAncestryFlavor(preMechanics, document.summary);
	const info = parseAncestryInfo(preMechanics, page);
	const features = parseAncestryFeatures(mechanicsBody);
	const languages = parseAncestryLanguages(document);

	return removeUndefined({
		name: document.name,
		source: sourceCode,
		page,
		rarity: document.rarity && document.rarity !== "common" ? cleanInlineText(document.rarity).toLowerCase() : undefined,
		hp: typeof document.hp === "number" ? document.hp : undefined,
		size: Array.isArray(document.size) && document.size.length ? document.size.map((value) => cleanInlineText(value).toLowerCase()) : undefined,
		speed: parseAncestrySpeed(document),
		boosts: Array.isArray(document.attribute) && document.attribute.length ? document.attribute.map((value) => cleanInlineText(value).toLowerCase()) : undefined,
		flaw: Array.isArray(document.attribute_flaw) && document.attribute_flaw.length ? document.attribute_flaw.map((value) => cleanInlineText(value).toLowerCase()) : undefined,
		languages: languages.length ? languages : undefined,
		traits: traits.length ? traits : undefined,
		features: features.length ? features : undefined,
		flavor: flavor.length ? flavor : undefined,
		info: info.length ? info : undefined,
		summary: buildAncestrySummary(document, flavor),
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function buildAncestrySummary(document, flavor) {
	const text = cleanParagraph(flavor?.[0] ?? "");
	const images = Array.isArray(document.image) ? document.image.map((imagePath) => `${AON_SITE_ORIGIN}${imagePath}`) : [];
	return text || images.length
		? removeUndefined({
			text: text || undefined,
			images: images.length ? images : undefined,
		})
		: undefined;
}

function extractAncestryFlavor(content, fallbackSummary) {
	const italicsMatch = content.match(/_([\s\S]*?)_/);
	if (italicsMatch) {
		return [cleanParagraph(italicsMatch[1])];
	}
	const summary = cleanParagraph(fallbackSummary ?? "");
	return summary ? [summary] : [];
}

function parseAncestryInfo(content, page) {
	const sections = parseHeadingSections(content, { page, minLevel: 2 });
	return sections.filter((section) => !/Mechanics$/i.test(section.name));
}

function parseAncestrySpeed(document) {
	const speedValue = Number.parseInt(cleanInlineText(document.speed_raw ?? document.speed ?? ""), 10);
	return Number.isFinite(speedValue)
		? { walk: speedValue }
		: undefined;
}

function parseAncestryLanguages(document) {
	const languages = (document.language ?? []).map((value) => formatLanguageTag(value));
	const extraText = cleanParagraph((document.language_markdown ?? "")
		.replace(/<column[^>]*>/gi, "")
		.replace(/<\/column>/gi, "")
		.replace(/\[[^\]]+\]\(\/Languages\.aspx\?ID=\d+\)/gi, "")
		.replace(/^[,\s]+|[,\s]+$/g, ""));
	if (extraText) {
		languages.push(extraText.replace(/^\s*,\s*/, ""));
	}
	return unique(languages);
}

function parseAncestryFeatures(mechanicsBody) {
	const blocks = parseTitleBlocks(mechanicsBody).filter((block) => block.level === 3);
	const features = [];
	for (const block of blocks) {
		const name = cleanInlineText(block.name);
		if (["Hit Points", "Size", "Speed", "Attribute Boosts", "Attribute Flaws", "Languages"].includes(name)) {
			continue;
		}
		const entries = parseBodyEntries(block.body);
		if (!entries.length) {
			continue;
		}
		features.push({
			name,
			entries,
		});
	}
	return features;
}

function groupHeritagesByParent({ heritageDocuments, sourceRegistry, ancestries, parseFailures }) {
	const ancestryNames = ancestries.map((ancestry) => ({
		name: ancestry.name,
		normalized: normalizeName(ancestry.name),
	}));
	const byParent = new Map();
	const versatileHeritages = [];

	for (const document of heritageDocuments) {
		try {
			const sourceInfo = parseSourceInfo(document);
			const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
			const heritage = parseHeritageDocument(document, sourceCode, sourceInfo.page);
			const parent = determineHeritageParent(document.name, ancestryNames);
			if (parent) {
				if (!byParent.has(parent.normalized)) {
					byParent.set(parent.normalized, []);
				}
				byParent.get(parent.normalized).push(heritageForAncestry(heritage, parent.name));
			} else {
				versatileHeritages.push({
					...heritage,
					versatile: true,
					traits: [normalizeName(document.name)],
					info: [
						{
							type: "pf2-h1",
							name: document.name,
							entries: heritage.entries,
						},
					],
				});
			}
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return { byParent, versatileHeritages };
}

function parseHeritageDocument(document, sourceCode, page) {
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const sourceEnd = markdown.search(/\*\*Source\*\*/i);
	const body = sourceEnd === -1 ? markdown : markdown.slice(sourceEnd);
	const afterSource = body.replace(/^.*?\n\s*\n/s, "");
	const entries = parseBodyEntries(afterSource);
	return removeUndefined({
		name: document.name,
		source: sourceCode,
		page,
		rarity: document.rarity && document.rarity !== "common" ? cleanInlineText(document.rarity).toLowerCase() : undefined,
		entries: entries.length ? entries : [cleanParagraph(document.summary ?? "")].filter(Boolean),
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function determineHeritageParent(heritageName, ancestryNames) {
	const normalizedHeritage = normalizeName(heritageName);
	const matches = ancestryNames
		.filter((entry) => new RegExp(`\\b${escapeRegExp(entry.normalized)}\\b`, "i").test(normalizedHeritage))
		.sort((left, right) => right.normalized.length - left.normalized.length);
	return matches[0] ?? null;
}

function heritageForAncestry(heritage, ancestryName) {
	const shortName = cleanInlineText(
		heritage.name
			.replace(new RegExp(`\\b${escapeRegExp(ancestryName)}\\b`, "i"), "")
			.replace(/\s{2,}/g, " ")
			.trim() || heritage.name,
	);
	return removeUndefined({
		...heritage,
		shortName,
	});
}

function writeAncestryOutput({ ancestries, versatileHeritages, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const ancestryDir = path.join(outDir, "ancestries");
	cleanOutputFiles(ancestryDir, /^(?:ancestry|versatile-heritages).*\.json$/i);

	const duplicates = new Map();
	for (const ancestry of ancestries) {
		const key = normalizeName(ancestry.name);
		duplicates.set(key, (duplicates.get(key) ?? 0) + 1);
	}

	const index = {};
	for (const ancestry of ancestries.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }))) {
		const baseKey = normalizeName(ancestry.name);
		const indexKey = duplicates.get(baseKey) > 1 ? `${baseKey} (${ancestry.source})` : baseKey;
		const fileName = duplicates.get(baseKey) > 1
			? `ancestry-${toKebabCase(ancestry.name)}-${toKebabCase(ancestry.source)}.json`
			: `ancestry-${toKebabCase(ancestry.name)}.json`;
		index[indexKey] = fileName;
		writeJsonFile(path.join(ancestryDir, fileName), {
			ancestry: [ancestry],
		});
	}

	if (versatileHeritages.length) {
		index.versatileHeritage = "versatile-heritages.json";
		writeJsonFile(path.join(ancestryDir, "versatile-heritages.json"), {
			versatileHeritage: versatileHeritages.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
		});
	}

	writeJsonFile(path.join(ancestryDir, "index.json"), index);
	writeMetaFile({
		outDir,
		contentType: "ancestries",
		total,
		exportedEntries: ancestries.length,
		exportedSources: unique(ancestries.map((ancestry) => ancestry.source)).length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: ancestries.length + (versatileHeritages.length ? 2 : 1) + 2,
		recordCount: ancestries.length,
		outputDir: ancestryDir,
	};
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
