import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanOutputFiles,
	cleanParagraph,
	fetchAllDocuments,
	isRemasterSource,
	loadSourceRegistry,
	parseActivityMarker,
	parseBodyEntries,
	parsePositiveInteger,
	parseSourceInfo,
	parseTitleBlocks,
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	replaceAonLinks,
	stripContainerTags,
	unique,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";

const FEATS_QUERY = "category:feat AND url:/\\/Feats.aspx.*/";
const RARITY_TRAITS = new Set(["common", "uncommon", "rare", "unique"]);
const SUCCESS_DEGREE_LABELS = ["Critical Success", "Success", "Failure", "Critical Failure"];

export async function runFeatExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const { documents, total } = await fetchAllDocuments({
		query: FEATS_QUERY,
		pageSize,
		limit,
	});

	const featIndex = buildFeatIndex(documents, sourceRegistry);
	const parseFailures = [];
	const feats = [];
	for (const document of documents) {
		try {
			feats.push(parseFeatDocument(document, sourceRegistry, featIndex));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const result = writeFeatOutput({
		feats,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(
		`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN feat entries to ${result.outputDir}`,
	);
}

function buildFeatIndex(documents, sourceRegistry) {
	const index = new Map();
	for (const document of documents) {
		const id = getUrlId(document.url);
		if (id === null) {
			continue;
		}
		const sourceInfo = parseSourceInfo(document);
		index.set(id, {
			name: normalizeFeatName(document.name).name,
			source: sourceRegistry.resolve(sourceInfo.sourceName),
		});
	}
	return index;
}

function parseFeatDocument(document, sourceRegistry, featIndex) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traitsBlock = markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "";
	const traits = parseTraitLabels(traitsBlock).filter((trait) => !RARITY_TRAITS.has(trait));
	const headerBlock = markdown.match(/<column[^>]*>([\s\S]*?)<\/column>/i)?.[1] ?? "";
	const bodyBlock = markdown.match(/<\/column>\s*---\s*([\s\S]*)$/i)?.[1] ?? "";
	const headerFields = parseHeaderFields(headerBlock);
	const body = parseFeatBody(bodyBlock, sourceCode, featIndex);
	const titleContent = markdown.match(/<title[\s\S]*?>([\s\S]*?)<\/title>/i)?.[1] ?? "";
	const activity = extractTitleActivity(titleContent);
	const nameInfo = normalizeFeatName(document.name);
	const featType = parseFeatType(headerFields);
	const frequency = parseFrequencyText(headerFields.frequency ?? document.frequency ?? "");
	const rarity = document.rarity && document.rarity !== "common" ? cleanInlineText(document.rarity).toLowerCase() : undefined;

	return removeUndefined({
		name: nameInfo.name,
		add_hash: nameInfo.addHash,
		source: sourceCode,
		page: sourceInfo.page,
		level: typeof document.level === "number" ? document.level : undefined,
		activity,
		traits: traits.length ? traits : undefined,
		rarity,
		featType,
		prerequisites: headerFields.prerequisites ?? fallbackLinkedText(document.prerequisite),
		access: headerFields.access,
		frequency,
		trigger: headerFields.trigger ?? fallbackLinkedText(document.trigger),
		requirements: headerFields.requirements ?? fallbackLinkedText(document.requirement),
		cost: headerFields.cost ?? fallbackLinkedText(document.cost),
		entries: body.entries.length ? body.entries : undefined,
		special: body.special.length ? body.special : undefined,
		leadsTo: body.leadsTo.length ? body.leadsTo : undefined,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function parseHeaderFields(content) {
	const fields = {};
	for (const match of stripContainerTags(content).matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|\s*$))/g)) {
		const label = cleanInlineText(match[1]).toLowerCase();
		fields[label] = match[2].trim();
	}

	return removeUndefined({
		access: normalizeFieldText(fields.access),
		archetypes: fields.archetypes ?? fields.archetype,
		cost: normalizeFieldText(fields.cost),
		frequency: normalizeFieldText(fields.frequency),
		prerequisites: normalizeFieldText(fields.prerequisites),
		requirements: normalizeFieldText(fields.requirements),
		trigger: normalizeFieldText(fields.trigger),
	});
}

function parseFeatBody(content, sourceCode, featIndex) {
	const working = stripContainerTags(content).trim();
	const firstTitleMatch = working.match(/<title level="\d+"/i);
	const intro = firstTitleMatch ? working.slice(0, firstTitleMatch.index) : working;
	const extraBlocks = parseTitleBlocks(working);
	const entries = parseEntrySequence(intro);
	const special = [];
	const leadsTo = [];

	for (const block of extraBlocks) {
		if (/leads to/i.test(block.name)) {
			leadsTo.push(...parseLeadsTo(block.body, sourceCode, featIndex));
			continue;
		}

		const blockEntries = parseEntrySequence(block.body);
		if (blockEntries.length) {
			entries.push({
				type: `pf2-h${block.level}`,
				name: cleanInlineText(block.name),
				entries: blockEntries,
			});
		}
	}

	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (typeof entry !== "string" || !entry.startsWith("{@b Special} ")) {
			continue;
		}
		special.unshift(entry.replace("{@b Special} ", ""));
		entries.splice(index, 1);
	}

	return { entries, special, leadsTo: unique(leadsTo) };
}

function parseEntrySequence(content) {
	const entries = [];
	const parts = stripContainerTags(content)
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter(Boolean);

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
		const successMatch = part.match(/^\*\*(Critical Success|Success|Failure|Critical Failure)\*\*\s*([\s\S]*)$/i);
		if (successMatch) {
			successDegree ??= {};
			successDegree[normalizeSuccessLabel(successMatch[1])] = parseSuccessDegreeValue(successMatch[2]);
			continue;
		}

		flushSuccessDegree();

		const specialMatch = part.match(/^\*\*Special\*\*\s*([\s\S]*)$/i);
		if (specialMatch) {
			entries.push(`{@b Special} ${cleanParagraph(specialMatch[1])}`);
			continue;
		}

		entries.push(...parseBodyEntries(part));
	}

	flushSuccessDegree();
	return entries;
}

function parseSuccessDegreeValue(content) {
	const parsed = parseBodyEntries(content);
	if (!parsed.length) {
		return "";
	}
	return parsed.length === 1 ? parsed[0] : parsed;
}

function normalizeSuccessLabel(value) {
	return SUCCESS_DEGREE_LABELS.find((label) => label.toLowerCase() === value.toLowerCase()) ?? cleanInlineText(value);
}

function parseLeadsTo(content, sourceCode, featIndex) {
	const leadsTo = [];
	for (const match of content.matchAll(/\[([^\]]+)\]\(\/Feats\.aspx\?ID=(\d+)\)/gi)) {
		const targetId = Number(match[2]);
		const target = featIndex.get(targetId);
		const name = normalizeFeatName(match[1]).name;
		leadsTo.push(target && target.source !== sourceCode ? `${name}|${target.source}` : name);
	}
	return leadsTo;
}

function parseFeatType(headerFields) {
	if (!headerFields.archetypes) {
		return undefined;
	}

	const archetypes = unique(
		[...headerFields.archetypes.matchAll(/\[([^\]]+)\]\(\/Archetypes\.aspx\?ID=\d+\)/gi)].map((match) => cleanInlineText(match[1])),
	);
	return archetypes.length ? { archetype: archetypes } : undefined;
}

function extractTitleActivity(content) {
	const marker = content.match(/\[\[ACTION:[^\]]+\]\]/)?.[0];
	if (!marker || marker === "[[ACTION:]]") {
		return undefined;
	}
	return parseActivityMarker(marker);
}

function normalizeFeatName(name) {
	const cleaned = cleanInlineText(name).replace(/â€™/g, "'");
	const parentheticalMatch = cleaned.match(/^(.*?)\s+\(([^()]+)\)$/);
	if (!parentheticalMatch) {
		return { name: cleaned, addHash: undefined };
	}
	return {
		name: cleanInlineText(parentheticalMatch[1]),
		addHash: cleanInlineText(parentheticalMatch[2]),
	};
}

function parseFrequencyText(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}

	const everyMatch = cleaned.match(/^(once|twice|\d+)\s+per\s+(\d+)\s+(\w+)s?$/i);
	if (everyMatch) {
		return removeUndefined({
			number: parseFrequencyNumber(everyMatch[1]),
			interval: Number(everyMatch[2]),
			unit: singularizeUnit(everyMatch[3]),
		});
	}

	const onceMatch = cleaned.match(/^(once|twice|\d+)\s+per\s+(\w+)$/i);
	if (onceMatch) {
		return removeUndefined({
			number: parseFrequencyNumber(onceMatch[1]),
			unit: singularizeUnit(onceMatch[2]),
		});
	}

	const fractionMatch = cleaned.match(/^(\d+)\/(\w+)$/i);
	if (fractionMatch) {
		return {
			number: Number(fractionMatch[1]),
			unit: singularizeUnit(fractionMatch[2]),
		};
	}

	return { special: cleaned };
}

function parseFrequencyNumber(value) {
	if (/^once$/i.test(value)) {
		return 1;
	}
	if (/^twice$/i.test(value)) {
		return 2;
	}
	return Number(value);
}

function singularizeUnit(value) {
	return cleanInlineText(value).toLowerCase().replace(/s$/, "");
}

function normalizeFieldText(value) {
	if (!value) {
		return undefined;
	}
	return cleanParagraph(value);
}

function fallbackLinkedText(value) {
	return value ? cleanParagraph(replaceAonLinks(value)) : undefined;
}

function getUrlId(url) {
	const match = (url ?? "").match(/\bID=(\d+)/i);
	return match ? Number(match[1]) : null;
}

function writeFeatOutput({ feats, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const featsDir = path.join(outDir, "feats");
	cleanOutputFiles(featsDir, /^feats-.*\.json$/i);

	const grouped = new Map();
	for (const feat of feats) {
		if (!grouped.has(feat.source)) {
			grouped.set(feat.source, []);
		}
		grouped.get(feat.source).push(feat);
	}

	const sourceCodes = [...grouped.keys()].sort((left, right) => left.localeCompare(right, "en", { numeric: true, sensitivity: "base" }));
	const index = {};
	for (const sourceCode of sourceCodes) {
		const fileName = `feats-${sourceCode.toLowerCase()}.json`;
		index[sourceCode] = fileName;
		writeJsonFile(path.join(featsDir, fileName), {
			feat: grouped.get(sourceCode).sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
		});
	}

	writeJsonFile(path.join(featsDir, "index.json"), index);
	writeMetaFile({
		outDir,
		contentType: "feats",
		total,
		exportedEntries: feats.length,
		exportedSources: sourceCodes.length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: sourceCodes.length + 3,
		recordCount: feats.length,
		outputDir: featsDir,
	};
}
