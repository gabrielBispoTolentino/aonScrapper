import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanParagraph,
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

const HAZARDS_QUERY = "category:hazard AND url:/\\/Hazards.aspx\\?ID=.*/";
const LOCAL_HAZARDS_PATH = path.resolve("data", "hazards.json");

export async function runHazardExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: HAZARDS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const parsedHazards = [];
	for (const document of documents.filter(isHazardDocument)) {
		try {
			parsedHazards.push(parseHazardDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const hazards = mergeByPreferredSource(parsedHazards, loadPreferredSourceMap(LOCAL_HAZARDS_PATH, "hazard"));
	writeJsonFile(path.join(outDir, "hazards.json"), {
		hazard: hazards,
	});
	writeMetaFile({
		outDir,
		contentType: "hazards",
		total,
		exportedEntries: hazards.length,
		exportedSources: new Set(hazards.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${hazards.length} live AoN hazard entries to ${path.join(outDir, "hazards.json")}`);
}

function parseHazardDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const body = extractHazardBody(markdown);
	const actions = parseHazardActions(body.main, document);
	const routine = parseRoutine(document, body.main);
	const reset = parseReset(document, body.main);
	const attacks = parseHazardAttacks(body.main);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		level: typeof document.level === "number" ? document.level : undefined,
		traits: traits.length ? traits : undefined,
		stealth: parseStealth(document.stealth),
		description: document.summary ? [cleanInlineText(document.summary)] : undefined,
		disable: document.disable ? { entries: [cleanInlineText(document.disable)] } : undefined,
		defenses: parseHazardDefenses(document, body.main),
		actions: actions.length ? actions : undefined,
		routine: routine.length ? routine : undefined,
		reset: reset.length ? reset : undefined,
		attacks: attacks.length ? attacks : undefined,
		remaster: document.remaster_id ? true : undefined,
	});
}

function extractHazardBody(markdown) {
	const withoutHeader = markdown
		.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*<traits>[\s\S]*?<\/traits>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
	const afterDescription = withoutHeader.replace(/^\s*<column[^>]*>[\s\S]*?<\/column>\s*/i, "");
	return {
		main: afterDescription.trim(),
	};
}

function parseStealth(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const dcMatch = cleaned.match(/^DC\s*(\d+)/i);
	if (dcMatch) {
		return removeUndefined({
			dc: Number(dcMatch[1]),
			minProf: extractProf(cleaned),
		});
	}
	const bonusMatch = cleaned.match(/^([+-]?\d+)/);
	return bonusMatch ? removeUndefined({
		bonus: Number(bonusMatch[1]),
		minProf: extractProf(cleaned),
	}) : { entry: cleaned };
}

function extractProf(value) {
	const match = value.match(/\b(untrained|trained|expert|master|legendary)\b/i);
	return match ? match[1].toLowerCase() : undefined;
}

function parseHazardDefenses(document, content) {
	const savingThrows = removeUndefined({
		fort: document.fortitude_save !== undefined && Number(document.fortitude_save) > 0 ? { std: Number(document.fortitude_save) } : undefined,
		ref: document.reflex_save !== undefined && Number(document.reflex_save) > 0 ? { std: Number(document.reflex_save) } : undefined,
		will: parseWill(content),
	});
	const defenses = removeUndefined({
		ac: parseLabeledStat(document.ac_raw ?? document.ac, document.ac),
		savingThrows: Object.keys(savingThrows).length ? savingThrows : undefined,
		hardness: parseLabeledStat(document.hardness_raw ?? document.hardness, document.hardness),
		hp: parseLabeledStat(document.hp_raw ?? document.hp, document.hp),
		bt: parseBrokenThreshold(document.hp_raw),
		immunities: Array.isArray(document.immunity) && document.immunity.length ? document.immunity.map((value) => cleanInlineText(value).toLowerCase()) : undefined,
	});
	return Object.keys(defenses).length ? defenses : undefined;
}

function parseWill(content) {
	const match = content.match(/\*\*Will\*\*\s*\+?(-?\d+)/i);
	return match ? { std: Number(match[1]) } : undefined;
}

function parseBrokenThreshold(value) {
	const cleaned = cleanInlineText(value == null ? "" : String(value));
	const labeled = {};
	for (const match of cleaned.matchAll(/([^,;]+?)\s+BT\s*(\d+)/gi)) {
		labeled[titleCase(cleanInlineText(match[1]))] = Number(match[2]);
	}
	if (Object.keys(labeled).length) {
		return labeled;
	}
	const match = cleaned.match(/BT\s*(\d+)/i);
	return match ? { std: Number(match[1]) } : undefined;
}

function parseHazardActions(content, document) {
	const actions = [];
	const preRoutine = content.split(/\*\*Routine\*\*/i)[0].split(/\*\*Reset\*\*/i)[0];
	const blocks = [...preRoutine.matchAll(/(?:^|\n)\*\*([^*]+)\*\*\s*(\[\[ACTION:[^\]]+\]\])?([\s\S]*?)(?=(?:\n\*\*[^*]+\*\*\s*(?:\[\[ACTION:[^\]]+\]\])?|\n\*\*Routine\*\*|\n\*\*Reset\*\*|$))/gi)];
	for (const match of blocks) {
		const name = cleanInlineText(match[1]);
		const marker = match[2] ?? "";
		const section = `${match[3] ?? ""}`.trim();
		if (["Trigger", "Effect", "Routine", "Reset", "Stealth", "Description", "Disable", "AC", "Hardness", "HP"].includes(name)) {
			continue;
		}
		if (!marker && !/\*\*(?:Trigger|Effect)\*\*/i.test(section)) {
			continue;
		}
		const trigger = extractMarkedField("Trigger", section);
		const effect = extractMarkedField("Effect", trigger?.text ?? section);
		const traitBlock = extractLeadingTraitBlock(effect?.text ?? trigger?.text ?? section);
		const entries = parseRichEntries((effect?.value ?? traitBlock.body).replace(/\s*---\s*$/g, "").trim());
		actions.push(removeUndefined({
			name,
			activity: marker ? parseActivityMarker(marker) ?? undefined : undefined,
			traits: traitBlock.traits.length ? traitBlock.traits : undefined,
			trigger: trigger?.value,
			entries: entries.length ? entries : undefined,
		}));
	}
	if (!actions.length && (document.trigger || document.effect)) {
		actions.push(removeUndefined({
			name: guessHazardActionName(content, document.name),
			activity: document.reaction ? { number: 1, unit: "reaction" } : undefined,
			trigger: cleanInlineText(document.trigger),
			entries: document.effect ? parseRichEntries(document.effect) : undefined,
		}));
	}
	return actions;
}

function parseRoutine(document, content) {
	if (document.routine) {
		return parseRichEntries(document.routine);
	}
	const match = content.match(/\*\*Routine\*\*\s*([\s\S]*?)(?=(?:\n\*\*Reset\*\*|$))/i);
	return match ? parseRichEntries(match[1]) : [];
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

function parseReset(document, content) {
	if (document.reset) {
		return parseRichEntries(document.reset);
	}
	const match = content.match(/\*\*Reset\*\*\s*([\s\S]*?)$/i);
	return match ? parseRichEntries(match[1]) : [];
}

function parseHazardAttacks(content) {
	const attacks = [];
	const lines = preprocessMarkdown(content).split("\n").map((line) => line.trim()).filter(Boolean);
	for (let index = 0; index < lines.length; index += 1) {
		const match = lines[index].match(/^\*\*(Melee|Ranged)\*\*\s*([\s\S]*)$/i);
		if (!match) {
			continue;
		}
		const damageMatch = match[2].match(/^(.*?)(?:,\s*)?\bDamage\b\s*([\s\S]*)$/i);
		const attack = buildHazardAttack(
			match[1],
			damageMatch ? damageMatch[1] : match[2],
			damageMatch ? damageMatch[2] : "",
		);
		if (attack) {
			attacks.push(attack);
		}
	}
	return attacks;
}

function buildHazardAttack(range, attackText, damageText) {
	const cleanedAttackLine = cleanInlineText(attackText);
	const match = cleanedAttackLine.match(/^(.*?)\s+([+-]?\d+)(?:\s+\((.*)\))?,?$/);
	if (!match) {
		return null;
	}
	return removeUndefined({
		range: cleanInlineText(range),
		name: cleanInlineText(match[1]).toLowerCase(),
		attack: Number(match[2]),
		traits: match[3] ? match[3].split(/\s*,\s*/).map((value) => cleanInlineText(value).toLowerCase()).filter(Boolean) : undefined,
		damage: damageText ? cleanParagraph(damageText).replace(/\b(\d+d\d+(?:[+-]\d+)?)\b/g, "{@damage $1}") : undefined,
		noMAP: /doesn'?t take (?:a )?multiple attack penalty/i.test(damageText) ? true : undefined,
	});
}

function parseLabeledStat(rawValue, fallbackValue) {
	const cleaned = cleanInlineText(rawValue == null ? "" : String(rawValue));
	const labeled = {};
	for (const match of cleaned.matchAll(/([A-Za-z][A-Za-z' -]+?)\s+(\d+)/g)) {
		const label = titleCase(cleanInlineText(match[1]));
		if (label.toLowerCase() === "bt") {
			continue;
		}
		labeled[label] = Number(match[2]);
	}
	if (Object.keys(labeled).length) {
		return labeled;
	}
	const value = fallbackValue !== undefined ? Number(fallbackValue) : Number(cleaned);
	return Number.isFinite(value) && value > 0 ? { std: value } : undefined;
}

function extractMarkedField(label, text) {
	const regex = new RegExp(`\\*\\*${escapeRegExp(label)}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\s*\\*\\*(?:Trigger|Effect|Routine|Reset)\\*\\*|$))`, "i");
	const match = text.match(regex);
	return match ? { value: cleanParagraph(match[1]), text: text.replace(match[0], "").trim() } : null;
}

function extractLeadingTraitBlock(text) {
	const block = extractLeadingParentheticalBlock(text);
	if (!block) {
		return { traits: [], body: text };
	}
	return {
		traits: block.split(/\s*,\s*/).map((value) => cleanInlineText(value).toLowerCase()).filter(Boolean),
		body: text.slice(block.length + 2).trim(),
	};
}

function guessHazardActionName(content, fallbackName) {
	const match = content.match(/\*\*([^*]+)\*\*\s*\[\[ACTION:/i);
	return cleanInlineText(match?.[1] ?? fallbackName);
}

function titleCase(value) {
	return cleanInlineText(value).replace(/\b([a-z])/g, (match) => match.toUpperCase());
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isHazardDocument(entry) {
	return entry.category === "hazard" || /\/Hazards\.aspx\?ID=/i.test(entry.url ?? "");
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
