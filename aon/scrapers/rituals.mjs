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
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
	fetchAllDocuments,
} from "../core/shared.mjs";
import { parseHeightenedEntries, parseRichEntries } from "../core/rich-text.mjs";

const RITUALS_QUERY = "category:ritual AND url:/\\/Rituals.aspx\\?ID=.*/";
const SUCCESS_DEGREE_LABELS = ["Critical Success", "Success", "Failure", "Critical Failure"];
const LOCAL_RITUALS_PATH = path.resolve("data", "rituals.json");

export async function runRitualExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: RITUALS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const parsedRituals = [];
	for (const document of documents.filter((entry) => entry.type === "Ritual" && entry.category === "ritual")) {
		try {
			parsedRituals.push(parseRitualDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const rituals = mergeByPreferredSource(parsedRituals, loadPreferredSourceMap(LOCAL_RITUALS_PATH, "ritual"));

	writeJsonFile(path.join(outDir, "rituals.json"), {
		ritual: rituals.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeMetaFile({
		outDir,
		contentType: "rituals",
		total,
		exportedEntries: rituals.length,
		exportedSources: new Set(rituals.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${rituals.length} live AoN ritual entries to ${path.join(outDir, "rituals.json")}`);
}

function parseRitualDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const header = parseRitualHeader(markdown);
	const bodyParts = splitRitualBody(markdown);
	const entries = parseRitualEntries(bodyParts.main);
	const heightened = parseHeightenedEntries(bodyParts.heightened);

	return removeUndefined({
		name: cleanInlineText(document.name),
		level: typeof document.level === "number" ? document.level : undefined,
		source: sourceCode,
		page: sourceInfo.page,
		traits: traits.length ? traits : undefined,
		cast: parseCast(document.actions),
		cost: header.cost,
		requirements: header.requirements,
		secondaryCasters: parseSecondaryCasters(document.secondary_casters_raw ?? header.secondaryCasters),
		primaryCheck: parseCheckField(document.primary_check_markdown ?? header.primaryCheck),
		secondaryCheck: parseCheckField(document.secondary_check_markdown ?? header.secondaryCheck, true),
		range: parseRange(document.range_raw ?? header.range),
		targets: header.targets,
		duration: header.duration ? { entry: header.duration } : undefined,
		entries: entries.length ? entries : undefined,
		heightened: Object.keys(heightened).length ? heightened : undefined,
		remaster: document.remaster_id ? true : undefined,
	});
}

function parseRitualHeader(markdown) {
	const column = markdown.match(/<column[^>]*>([\s\S]*?)<\/column>/i)?.[1] ?? "";
	const out = {};
	for (const match of column.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|$))/g)) {
		out[cleanInlineText(match[1]).toLowerCase()] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return removeUndefined({
		cost: out.cost,
		duration: out.duration,
		primaryCheck: out["primary check"],
		range: out.range,
		requirements: out.requirements,
		secondaryCasters: out["secondary casters"],
		secondaryCheck: out["secondary checks"] ?? out["secondary check"],
		targets: out["target(s)"] ?? out.targets,
	});
}

function splitRitualBody(markdown) {
	const body = markdown.match(/<\/column>\s*---\s*([\s\S]*)$/i)?.[1] ?? "";
	const heightenedIndex = body.search(/\*\*Heightened \(/i);
	if (heightenedIndex === -1) {
		return { main: body.trim(), heightened: "" };
	}
	return {
		main: body.slice(0, heightenedIndex).trim(),
		heightened: body.slice(heightenedIndex).trim(),
	};
}

function parseRitualEntries(content) {
	const entries = [];
	const parts = content.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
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
			successDegree[normalizeSuccessLabel(successMatch[1])] = cleanInlineText(successMatch[2]);
			continue;
		}

		flushSuccessDegree();
		entries.push(...parseRichEntries(part));
	}

	flushSuccessDegree();
	return entries;
}

function parseCast(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const match = cleaned.match(/^(\d+)\s+(day|hour|minute|week|month|year)s?$/i);
	if (match) {
		return {
			number: Number(match[1]),
			unit: match[2].toLowerCase(),
		};
	}
	return { entry: cleaned };
}

function parseSecondaryCasters(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const match = cleaned.match(/\d+/);
	return match ? { number: Number(match[0]) } : { entry: cleaned };
}

function parseCheckField(value, includeEntry = false) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const profMatch = cleaned.match(/\((untrained|trained|expert|master|legendary)\)/i);
	const skills = [...cleaned.matchAll(/([A-Za-z]+(?:\s+[A-Za-z]+)*)\s*(?:\(|,| or|$)/g)]
		.map((match) => cleanInlineText(match[1]))
		.filter((skill) => /^(Arcana|Athletics|Crafting|Deception|Diplomacy|Intimidation|Medicine|Nature|Occultism|Performance|Religion|Society|Stealth|Survival|Thievery)$/i.test(skill));

	return removeUndefined({
		skills: skills.length ? skills : undefined,
		prof: profMatch ? profMatch[1].toLowerCase() : undefined,
		entry: includeEntry ? cleaned : undefined,
	});
}

function parseRange(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	if (/touch/i.test(cleaned)) {
		return { type: "touch" };
	}
	const match = cleaned.match(/(\d+)\s+feet?/i);
	return match ? { entry: cleaned } : { entry: cleaned };
}

function normalizeSuccessLabel(value) {
	return SUCCESS_DEGREE_LABELS.find((label) => label.toLowerCase() === value.toLowerCase()) ?? cleanInlineText(value);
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
