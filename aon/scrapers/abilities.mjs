import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	loadSourceRegistry,
	parseActivityMarker,
	parseTraitLabels,
	parsePositiveInteger,
	parseSourceInfo,
	preprocessMarkdown,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
	fetchAllDocuments,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const ABILITIES_QUERY = "url:/\\/MonsterAbilities.aspx\\?ID=.*/";
const LOCAL_ABILITIES_PATH = path.resolve("data", "abilities.json");

export async function runAbilityExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: ABILITIES_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const parsedAbilities = [];
	for (const document of documents.filter(isAbilityDocument)) {
		try {
			parsedAbilities.push(parseAbilityDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const abilities = mergeByPreferredSource(parsedAbilities, loadPreferredSourceMap(LOCAL_ABILITIES_PATH, "ability"));
	writeJsonFile(path.join(outDir, "abilities.json"), {
		ability: abilities,
	});
	writeMetaFile({
		outDir,
		contentType: "abilities",
		total,
		exportedEntries: abilities.length,
		exportedSources: new Set(abilities.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${abilities.length} live AoN ability entries to ${path.join(outDir, "abilities.json")}`);
}

function parseAbilityDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const titleAction = markdown.match(/\[\[ACTION:([^\]]+)\]\]/i)?.[1] ?? "";
	const blockTraits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const body = extractAbilityBody(markdown);
	const bodyInfo = extractAbilityTraits(body);
	const fields = parseInlineFields(bodyInfo.body);
	const entries = parseRichEntries(fields.body);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		activity: titleAction ? parseActivityMarker(`[[ACTION:${titleAction}]]`) ?? undefined : undefined,
		traits: [...new Set([...blockTraits, ...bodyInfo.traits])].length ? [...new Set([...blockTraits, ...bodyInfo.traits])] : undefined,
		frequency: parseFrequency(fields.frequency),
		trigger: fields.trigger,
		requirements: fields.requirements,
		entries: entries.length ? entries : undefined,
		remaster: document.remaster_id ? true : undefined,
	});
}

function extractAbilityBody(markdown) {
	return markdown.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
}

function extractAbilityTraits(body) {
	const traitBlock = extractLeadingParentheticalBlock(body);
	if (!traitBlock) {
		return { traits: [], body };
	}
	const traits = traitBlock
		.split(/\s*,\s*/)
		.map((value) => cleanInlineText(value).toLowerCase())
		.filter(Boolean);
	if (!traits.length) {
		return { traits: [], body };
	}
	return {
		traits,
		body: body.slice(traitBlock.length + 2).trim(),
	};
}

function parseInlineFields(body) {
	const out = {
		body,
	};
	for (const label of ["Frequency", "Trigger", "Requirements"]) {
		const match = out.body.match(new RegExp(`^\\*\\*${label}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\s+\\*\\*(?:Frequency|Trigger|Requirements)\\*\\*|$))`, "i"));
		if (!match) {
			continue;
		}
		out[label.toLowerCase()] = cleanInlineText(match[1].replace(/;\s*$/, ""));
		out.body = out.body.replace(match[0], "").trim();
	}
	return out;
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

function isAbilityDocument(entry) {
	return entry.type === "Creature Ability"
		|| entry.category === "creature-ability"
		|| /\/MonsterAbilities\.aspx\?ID=/i.test(entry.url ?? "");
}

function extractLeadingParentheticalBlock(text) {
	if (!text.startsWith("(")) {
		return null;
	}
	let depth = 0;
	for (let index = 0; index < text.length; index += 1) {
		if (text[index] === "(") {
			depth += 1;
		} else if (text[index] === ")") {
			depth -= 1;
			if (depth === 0) {
				return text.slice(1, index);
			}
		}
	}
	return null;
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
