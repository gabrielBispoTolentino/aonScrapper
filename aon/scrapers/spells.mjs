import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanOutputFiles,
	parseActivityMarker,
	parsePositiveInteger,
	parseSourceInfo,
	parseTraitLabels,
	preprocessMarkdown,
	loadSourceRegistry,
	removeUndefined,
	unique,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";
import { parseHeightenedEntries, parseRichEntries } from "../core/rich-text.mjs";

const SPELLS_QUERY = "category:spell AND url:/\\/Spells.aspx.*/";
const COMPONENT_MAP = new Map([
	["focus", "F"],
	["material", "M"],
	["somatic", "S"],
	["verbal", "V"],
]);

export async function runSpellExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const { fetchAllDocuments } = await import("../core/shared.mjs");
	const { documents, total } = await fetchAllDocuments({
		query: SPELLS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const spells = [];
	for (const document of documents) {
		try {
			spells.push(parseSpellDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const result = writeSpellOutput({
		spells,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN spell entries to ${result.outputDir}`);
}

function parseSpellDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const header = parseSpellHeader(markdown);
	const titleActions = markdown.match(/<actions string="([^"]*)"/i)?.[1] ?? "";
	const cast = parseCast(titleActions);
	const bodyParts = splitSpellBody(markdown);
	const entries = parseRichEntries(bodyParts.main, { page: sourceInfo.page });
	const heightened = parseHeightenedEntries(bodyParts.heightened);
	const subclass = parseSubclassMap(document);
	const domains = parseLinkList(header.domains);
	const spellLists = parseSpellLists(document, header);
	const savingThrow = parseSavingThrow(header.savingThrow);
	const duration = parseDuration(header.duration);
	const area = parseArea(header.area);
	const range = parseRange(header.range);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		level: typeof document.level === "number" ? document.level : undefined,
		focus: cleanInlineText(document.spell_type ?? "").toLowerCase() === "focus" ? true : undefined,
		traits: traits.length ? traits : undefined,
		traditions: normalizeList(document.tradition),
		spellLists: spellLists.length ? spellLists : undefined,
		school: document.school ? cleanInlineText(document.school).toLowerCase() : undefined,
		domains: domains.length ? domains : undefined,
		subclass: Object.keys(subclass).length ? subclass : undefined,
		cast,
		components: parseComponents(document.component),
		cost: header.cost,
		trigger: header.trigger,
		requirements: header.requirements,
		range,
		area,
		targets: header.target,
		savingThrow,
		duration,
		entries: entries.length ? entries : undefined,
		heightened: Object.keys(heightened).length ? heightened : undefined,
		miscTags: /\bbattle form\b/i.test(markdown) ? ["BF"] : undefined,
		remaster: document.remaster_id || /player core|gm core|monster core|npc core/i.test(document.primary_source ?? "") ? true : undefined,
	});
}

function parseSpellHeader(markdown) {
	const column = markdown.match(/<column[^>]*>([\s\S]*?)<\/column>/i)?.[1] ?? "";
	const out = {};
	for (const match of column.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|$))/g)) {
		out[cleanInlineText(match[1]).toLowerCase()] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return removeUndefined({
		area: out.area,
		cost: out.cost,
		domains: out.domains,
		duration: out.duration,
		range: out.range,
		requirements: out.requirements,
		savingThrow: out["saving throw"],
		target: out.target ?? out.targets,
		trigger: out.trigger,
	});
}

function splitSpellBody(markdown) {
	const body = markdown.match(/<\/column>\s*---\s*([\s\S]*)$/i)?.[1] ?? "";
	const heightenedIndex = body.search(/\*\*Heightened \(/i);
	if (heightenedIndex === -1) {
		return { main: body, heightened: "" };
	}
	return {
		main: body.slice(0, heightenedIndex).trim(),
		heightened: body.slice(heightenedIndex).trim(),
	};
}

function parseCast(actionText) {
	const marker = actionText ? `[[ACTION:${actionText}]]` : "";
	if (/single action to three actions/i.test(actionText)) {
		return {
			number: 1,
			unit: "varies",
			entry: "{@as 1} to {@as 3}",
		};
	}
	const activity = marker ? parseActivityMarker(marker) : null;
	if (!activity) {
		return undefined;
	}
	return activity;
}

function parseComponents(components) {
	if (!Array.isArray(components) || !components.length) {
		return undefined;
	}
	const normalized = components
		.map((value) => COMPONENT_MAP.get(cleanInlineText(value).toLowerCase()))
		.filter(Boolean);
	return normalized.length ? [normalized] : undefined;
}

function parseSavingThrow(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const type = [];
	if (/\bfortitude\b/i.test(cleaned)) {
		type.push("F");
	}
	if (/\breflex\b/i.test(cleaned)) {
		type.push("R");
	}
	if (/\bwill\b/i.test(cleaned)) {
		type.push("W");
	}
	return removeUndefined({
		type: type.length ? type : undefined,
		basic: /\bbasic\b/i.test(cleaned) ? true : undefined,
	});
}

function parseDuration(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const match = cleaned.match(/^(?:(sustained)\s+)?(\d+)\s+(round|minute|hour|day|turn)s?$/i);
	if (match) {
		return removeUndefined({
			sustained: match[1] ? true : undefined,
			number: Number(match[2]),
			unit: match[3].toLowerCase(),
		});
	}
	const dismiss = /\bdismiss\b/i.test(cleaned);
	return removeUndefined({
		entry: cleaned,
		unit: /until/i.test(cleaned) ? "special" : undefined,
		dismiss: dismiss ? true : undefined,
	});
}

function parseArea(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const types = [];
	if (/\bburst\b/i.test(cleaned)) {
		types.push("Burst");
	}
	if (/\bcone\b/i.test(cleaned)) {
		types.push("Cone");
	}
	if (/\bemanation\b/i.test(cleaned)) {
		types.push("Emanation");
	}
	if (/\bline\b/i.test(cleaned)) {
		types.push("Line");
	}
	return removeUndefined({
		types: types.length ? types : undefined,
		entry: cleaned,
	});
}

function parseRange(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	if (/touch/i.test(cleaned)) {
		return { number: 1, unit: "touch" };
	}
	const match = cleaned.match(/(\d+)\s+feet?/i);
	return match
		? { number: Number(match[1]), unit: "feet" }
		: { entry: cleaned, unit: "special" };
}

function parseSubclassMap(document) {
	const out = {};
	const bloodlines = normalizeList(document.bloodline);
	if (bloodlines.length) {
		out["Bloodline|Sorcerer"] = bloodlines.map(titleCase);
	}
	const patrons = normalizeList(document.patron_theme);
	if (patrons.length) {
		out["Patron Theme|Witch"] = patrons.map(titleCase);
	}
	return out;
}

function parseSpellLists(document, header) {
	const lists = [];
	if (Array.isArray(document.element) && document.element.length) {
		lists.push("Elemental");
	}
	return unique(lists);
}

function parseLinkList(value) {
	if (!value) {
		return [];
	}
	return unique(value.split(",").map((part) => cleanInlineText(part).toLowerCase()).filter(Boolean));
}

function normalizeList(values) {
	return Array.isArray(values) ? values.map((value) => cleanInlineText(value).toLowerCase()).filter(Boolean) : [];
}

function titleCase(value) {
	return cleanInlineText(value).replace(/\b([a-z])/g, (match) => match.toUpperCase());
}

function writeSpellOutput({ spells, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const spellsDir = path.join(outDir, "spells");
	cleanOutputFiles(spellsDir, /^spells-.*\.json$/i);

	const grouped = new Map();
	for (const spell of spells) {
		if (!grouped.has(spell.source)) {
			grouped.set(spell.source, []);
		}
		grouped.get(spell.source).push(spell);
	}

	const sourceCodes = [...grouped.keys()].sort((left, right) => left.localeCompare(right, "en", { numeric: true, sensitivity: "base" }));
	const index = {};
	for (const sourceCode of sourceCodes) {
		const fileName = `spells-${sourceCode.toLowerCase()}.json`;
		index[sourceCode] = fileName;
		writeJsonFile(path.join(spellsDir, fileName), {
			spell: grouped.get(sourceCode).sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
		});
	}

	writeJsonFile(path.join(spellsDir, "index.json"), index);
	writeMetaFile({
		outDir,
		contentType: "spells",
		total,
		exportedEntries: spells.length,
		exportedSources: sourceCodes.length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: sourceCodes.length + 3,
		recordCount: spells.length,
		outputDir: spellsDir,
	};
}
