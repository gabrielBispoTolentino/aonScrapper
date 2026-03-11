import { mkdirSync } from "node:fs";
import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	loadSourceRegistry,
	parseActivityMarker,
	parsePositiveInteger,
	parseSourceInfo,
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
	fetchAllDocuments,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const ACTIONS_QUERY = "category:action AND url:/\\/Actions.aspx\\?ID=.*/";
const CLASS_TRAITS = new Set([
	"alchemist",
	"barbarian",
	"bard",
	"champion",
	"cleric",
	"druid",
	"fighter",
	"gunslinger",
	"investigator",
	"inventor",
	"kineticist",
	"magus",
	"monk",
	"oracle",
	"psychic",
	"ranger",
	"rogue",
	"sorcerer",
	"summoner",
	"swashbuckler",
	"thaumaturge",
	"witch",
	"wizard",
]);

export async function runActionExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: ACTIONS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const dedupe = new Set();
	const actions = [];
	for (const document of documents.filter((entry) => entry.type === "Action" && entry.category === "action")) {
		try {
			const parsed = parseActionDocument(document, sourceRegistry);
			if (!isUsableAction(parsed)) {
				continue;
			}
			const dedupeKey = JSON.stringify(parsed);
			if (dedupe.has(dedupeKey)) {
				continue;
			}
			dedupe.add(dedupeKey);
			actions.push(parsed);
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	writeJsonFile(path.join(outDir, "actions.json"), {
		action: actions.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeMetaFile({
		outDir,
		contentType: "actions",
		total,
		exportedEntries: actions.length,
		exportedSources: new Set(actions.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${actions.length} live AoN action entries to ${path.join(outDir, "actions.json")}`);
}

function isUsableAction(action) {
	if (!action.name) {
		return false;
	}
	if (/^\s*\(|<%TRAITS%|[<>%]|^\d/i.test(action.name)) {
		return false;
	}
	return Array.isArray(action.entries) && action.entries.length > 0;
}

function parseActionDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const header = parseHeaderFields(markdown);
	const body = markdown.match(/<\/column>\s*---\s*([\s\S]*)$/i)?.[1] ?? markdown.split(/\n---\n/).slice(1).join("\n---\n");
	const entries = parseRichEntries(body);
	const titleAction = markdown.match(/\[\[ACTION:([^\]]+)\]\]/i)?.[1] ?? "";

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		remaster: document.remaster_id ? true : undefined,
		traits: traits.length ? traits : undefined,
		alias: document.alias?.length ? document.alias.map((value) => cleanInlineText(value)) : undefined,
		activity: parseActionActivity(titleAction),
		frequency: parseFrequency(header.frequency),
		trigger: header.trigger,
		requirements: header.requirements,
		prerequisites: header.prerequisites,
		cost: header.cost,
		actionType: inferActionType(traits),
		entries: entries.length ? entries : undefined,
	});
}

function parseHeaderFields(markdown) {
	const column = markdown.match(/<column[^>]*>([\s\S]*?)<\/column>/i)?.[1] ?? "";
	const out = {};
	for (const match of column.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|$))/g)) {
		out[cleanInlineText(match[1]).toLowerCase()] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return removeUndefined({
		cost: out.cost,
		frequency: out.frequency,
		prerequisites: out.prerequisites,
		requirements: out.requirements,
		trigger: out.trigger,
	});
}

function parseActionActivity(value) {
	if (!value) {
		return undefined;
	}
	return parseActivityMarker(`[[ACTION:${value}]]`) ?? undefined;
}

function parseFrequency(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const onceMatch = cleaned.match(/once per (round|turn|day|hour|week|month|year)/i);
	if (onceMatch) {
		return { number: 1, unit: onceMatch[1].toLowerCase() };
	}
	const match = cleaned.match(/(\d+)\s+times?\s+per\s+(round|turn|day|hour|week|month|year)/i);
	if (match) {
		return { number: Number(match[1]), unit: match[2].toLowerCase() };
	}
	return { entry: cleaned };
}

function inferActionType(traits) {
	const out = {};
	const classTraits = traits.filter((trait) => CLASS_TRAITS.has(trait));
	if (classTraits.length) {
		out.class = classTraits;
	}
	return Object.keys(out).length ? out : undefined;
}
