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
import { parseRichEntries } from "../core/rich-text.mjs";

const AFFLICTIONS_QUERY = "url:/\\/Diseases.aspx\\?ID=.*/ OR url:/\\/Curses.aspx\\?ID=.*/";
const LOCAL_AFFLICTIONS_PATH = path.resolve("data", "afflictions.json");

export async function runAfflictionExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: AFFLICTIONS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const parsedDiseases = [];
	const parsedCurses = [];
	for (const document of documents.filter(isAfflictionDocument)) {
		try {
			const kind = getAfflictionKind(document);
			const parsed = parseAfflictionDocument(document, sourceRegistry, kind);
			if (kind === "disease") {
				parsedDiseases.push(parsed);
			} else {
				parsedCurses.push(parsed);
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

	const preferred = loadPreferredMaps();
	const disease = mergeByPreferredSource(parsedDiseases, preferred.disease);
	const curse = mergeByPreferredSource(parsedCurses, preferred.curse);
	writeJsonFile(path.join(outDir, "afflictions.json"), {
		disease,
		curse,
	});
	writeMetaFile({
		outDir,
		contentType: "afflictions",
		total,
		exportedEntries: disease.length + curse.length,
		exportedSources: new Set([...disease, ...curse].map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${disease.length + curse.length} live AoN affliction entries to ${path.join(outDir, "afflictions.json")}`);
}

function parseAfflictionDocument(document, sourceRegistry, kind) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const parts = splitAfflictionBody(markdown);
	const savingThrow = parseSavingThrow(document.saving_throw);
	const sections = parseFieldSections(parts.fields);
	const entries = [];
	if (parts.summary) {
		entries.push(...parseRichEntries(parts.summary));
	}

	if (document.stage?.length) {
		entries.push(removeUndefined({
			type: "affliction",
			DC: savingThrow.dc,
			savingThrow: savingThrow.type,
			onset: cleanInlineText(document.onset_raw),
			maxDuration: cleanInlineText(document.max_duration_raw ?? document.maximum_duration_raw),
			stages: parseStages(document.stage),
		}));
	} else if (sections.effect?.length || savingThrow.dc !== undefined || savingThrow.type !== undefined || document.onset_raw || document.max_duration_raw || document.maximum_duration_raw) {
		entries.push(removeUndefined({
			type: "affliction",
			DC: savingThrow.dc,
			savingThrow: savingThrow.type,
			onset: cleanInlineText(document.onset_raw),
			maxDuration: cleanInlineText(document.max_duration_raw ?? document.maximum_duration_raw),
			entries: sections.effect?.length ? sections.effect : undefined,
		}));
	} else if (sections.effect?.length) {
		entries.push(...sections.effect);
	}

	if (sections.other.length) {
		entries.push(...sections.other);
	}

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		remaster: document.remaster_id ? true : undefined,
		page: sourceInfo.page,
		type: cleanInlineText(document.type || (kind === "disease" ? "Disease" : "Curse")),
		level: typeof document.level === "number" ? document.level : undefined,
		traits: traits.length ? traits : undefined,
		entries: entries.length ? entries : undefined,
		temptedCurse: sections.temptedCurse?.length ? sections.temptedCurse : undefined,
	});
}

function splitAfflictionBody(markdown) {
	let working = markdown.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*<traits>[\s\S]*?<\/traits>\s*/i, "")
		.trim();

	if (/^<column[^>]*>[\s\S]*?<\/column>/i.test(working)) {
		working = working.replace(/^<column[^>]*>[\s\S]*?<\/column>\s*/i, "");
	} else {
		working = working.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "");
	}

	const firstColumnMatch = working.match(/([\s\S]*?)(<column[^>]*>[\s\S]*<\/column>)$/i);
	if (!firstColumnMatch) {
		return { summary: working.trim(), fields: "" };
	}

	return {
		summary: firstColumnMatch[1].trim(),
		fields: firstColumnMatch[2],
	};
}

function parseFieldSections(content) {
	const fieldValues = {};
	for (const match of content.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/column>|$))/g)) {
		fieldValues[cleanInlineText(match[1]).toLowerCase()] = parseRichEntries(match[2]);
	}
	const other = [];
	for (const [key, value] of Object.entries(fieldValues)) {
		if (["effect", "tempted curse", "saving throw", "onset", "maximum duration"].includes(key)) {
			continue;
		}
		other.push({
			type: "pf2-h3",
			name: titleCase(key),
			entries: value,
		});
	}
	return {
		effect: fieldValues.effect ?? null,
		temptedCurse: fieldValues["tempted curse"] ?? null,
		other,
	};
}

function parseSavingThrow(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return {};
	}
	const dcMatch = cleaned.match(/DC\s*(\d+)/i);
	const dcTextMatch = cleaned.match(/DC\s*([^;]+)$/i);
	const typeMatch = cleaned.match(/\b(Fortitude|Reflex|Will)\b/i);
	return removeUndefined({
		dc: dcMatch ? Number(dcMatch[1]) : dcTextMatch ? cleanInlineText(dcTextMatch[1]).replace(/\b(Fortitude|Reflex|Will)\b/gi, "").trim() || undefined : undefined,
		type: typeMatch ? typeMatch[1] : undefined,
	});
}

function parseStages(stages) {
	return stages.map((stageText, index) => {
		const cleaned = cleanInlineText(stageText);
		const durationMatch = cleaned.match(/\(([^()]+)\)\s*$/);
		return removeUndefined({
			stage: index + 1,
			entry: durationMatch ? cleaned.slice(0, durationMatch.index).trim() : cleaned,
			duration: durationMatch ? cleanInlineText(durationMatch[1]) : undefined,
		});
	});
}

function titleCase(value) {
	return cleanInlineText(value).replace(/\b([a-z])/g, (match) => match.toUpperCase());
}

function loadPreferredMaps() {
	const json = JSON.parse(readFileSync(LOCAL_AFFLICTIONS_PATH, "utf8"));
	return {
		disease: new Map((json.disease ?? []).filter((row) => row?.name && row?.source).map((row) => [row.name, row.source])),
		curse: new Map((json.curse ?? []).filter((row) => row?.name && row?.source).map((row) => [row.name, row.source])),
	};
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

function isAfflictionDocument(entry) {
	return /\/(?:Diseases|Curses)\.aspx\?ID=/i.test(entry.url ?? "")
		|| /^(?:disease|curse)$/i.test(entry.category ?? "")
		|| /^(?:Disease|Curse)$/i.test(entry.type ?? "");
}

function getAfflictionKind(entry) {
	if (/\/Diseases\.aspx\?ID=/i.test(entry.url ?? "") || /^disease$/i.test(entry.category ?? "") || /^Disease$/i.test(entry.type ?? "")) {
		return "disease";
	}
	return "curse";
}
