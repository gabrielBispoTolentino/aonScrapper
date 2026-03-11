import { mkdirSync, readFileSync } from "node:fs";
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
	parseTitleBlocks,
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
	fetchAllDocuments,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const LESSONS_QUERY = "url:/\\/Lessons.aspx\\?ID=.*/";
const INNOVATIONS_QUERY = "url:/\\/Innovations.aspx\\?ID=.*/";
const LOCAL_OPTIONAL_FEATURES_PATH = path.resolve("data", "optionalfeatures.json");

export async function runOptionalFeatureExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const spiritPowerMap = loadSpiritPowerMap();
	mkdirSync(outDir, { recursive: true });
	const spiritPowersQuery = buildSpiritPowerQuery(spiritPowerMap);
	const [
		{ documents: lessonDocuments, total: lessonTotal },
		{ documents: innovationDocuments, total: innovationTotal },
		{ documents: spiritPowerDocuments, total: spiritPowerTotal },
	] = await Promise.all([
		fetchAllDocuments({ query: LESSONS_QUERY, pageSize, limit }),
		fetchAllDocuments({ query: INNOVATIONS_QUERY, pageSize, limit }),
		spiritPowersQuery
			? fetchAllDocuments({ query: spiritPowersQuery, pageSize, limit })
			: Promise.resolve({ documents: [], total: 0 }),
	]);

	const parseFailures = [];
	const optionalfeature = [];

	for (const document of lessonDocuments.filter((entry) => entry.category === "lesson")) {
		try {
			optionalfeature.push(parseLessonDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	for (const document of innovationDocuments.filter((entry) => entry.category === "innovation")) {
		try {
			optionalfeature.push(...parseInnovationDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	for (const document of spiritPowerDocuments.filter((entry) => spiritPowerMap.has(cleanInlineText(entry.name)))) {
		try {
			const parsed = parseSpiritPowerDocument(document, sourceRegistry, spiritPowerMap);
			if (parsed) {
				optionalfeature.push(parsed);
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

	const deduped = dedupeOptionalFeatures(optionalfeature);
	writeJsonFile(path.join(outDir, "optionalfeatures.json"), {
		optionalfeature: deduped,
	});
	writeMetaFile({
		outDir,
		contentType: "optionalfeatures",
		total: lessonTotal + innovationTotal + spiritPowerTotal,
		exportedEntries: deduped.length,
		exportedSources: new Set(deduped.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${deduped.length} live AoN optional feature entries to ${path.join(outDir, "optionalfeatures.json")}`);
}

function parseLessonDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const lessonType = cleanInlineText(markdown.match(/\*\*Lesson Type\*\*\s*([^\n]+)/i)?.[1] ?? "");
	const body = markdown.match(/<\/column>\s*([\s\S]*)$/i)?.[1] ?? markdown;

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		prerequisite: lessonType ? [{ feat: [`${lessonType} Lesson|${sourceCode}`] }] : undefined,
		type: lessonType ? `${lessonType} Lesson` : undefined,
		traits: Array.isArray(document.trait) && document.trait.length ? document.trait.map((value) => cleanInlineText(value).toLowerCase()) : undefined,
		entries: parseRichEntries(body),
		remaster: document.remaster_id ? true : undefined,
	});
}

function parseInnovationDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const innovationName = cleanInlineText(document.name);
	const blocks = parseTitleBlocks(markdown).filter((block) => /Modifications/i.test(block.name));
	const out = [];

	for (const block of blocks) {
		const type = getModificationType(block.name);
		const level = getModificationLevel(block);
		for (const item of parseModificationBullets(block.body)) {
			out.push(removeUndefined({
				source: sourceCode,
				page: sourceInfo.page,
				type,
				prerequisite: buildInnovationPrerequisite({ level, sourceCode, innovationName, qualifier: item.qualifier }),
				name: item.name,
				entries: item.entries,
				remaster: document.remaster_id ? true : undefined,
			}));
		}
	}

	return out;
}

function getModificationType(name) {
	if (/Initial/i.test(name)) {
		return "Initial Modification";
	}
	if (/Breakthrough/i.test(name)) {
		return "Breakthrough Modification";
	}
	return "Revolutionary Modification";
}

function getModificationLevel(block) {
	const match = cleanInlineText(block.rightText).match(/Level\s+(\d+)/i);
	if (match) {
		return Number(match[1]);
	}
	if (/Initial/i.test(block.name)) {
		return 1;
	}
	if (/Breakthrough/i.test(block.name)) {
		return 7;
	}
	return 15;
}

function parseModificationBullets(body) {
	const lines = body.split(/\n+/).map((line) => line.trim()).filter(Boolean);
	const bullets = [];
	let current = null;

	for (const line of lines) {
		const bulletMatch = line.match(/^-\s+\*\*([^*]+)\*\*\s*([\s\S]*)$/);
		if (bulletMatch) {
			if (current) {
				bullets.push(finalizeModification(current));
			}
			current = {
				title: cleanInlineText(bulletMatch[1]),
				lines: [bulletMatch[2]].filter(Boolean),
			};
			continue;
		}
		if (current) {
			current.lines.push(line);
		}
	}

	if (current) {
		bullets.push(finalizeModification(current));
	}

	return bullets;
}

function finalizeModification(current) {
	const title = current.title;
	const qualifierMatch = title.match(/^(.*?)\s+\(([^)]+)\)$/);
	const name = cleanInlineText(qualifierMatch ? qualifierMatch[1] : title);
	const qualifier = qualifierMatch ? cleanInlineText(qualifierMatch[2]) : null;
	return {
		name,
		qualifier,
		entries: parseRichEntries(current.lines.join("\n")),
	};
}

function buildInnovationPrerequisite({ level, sourceCode, innovationName, qualifier }) {
	const prerequisite = {
		level: {
			level,
			class: {
				name: "inventor",
				source: sourceCode,
			},
			subclass: {
				name: innovationName,
			},
		},
	};
	if (qualifier) {
		prerequisite.item = [qualifier];
	}
	return [prerequisite];
}

function parseSpiritPowerDocument(document, sourceRegistry, spiritPowerMap) {
	const name = cleanInlineText(document.name);
	const type = spiritPowerMap.get(name);
	if (!type) {
		return null;
	}
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const titleAction = markdown.match(/\[\[ACTION:([^\]]+)\]\]/i)?.[1] ?? "";
	const body = markdown
		.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*<traits>[\s\S]*?<\/traits>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
	const frequencyMatch = body.match(/^\*\*Frequency\*\*\s*([^\n]+)\n?/i);
	const cleanedBody = frequencyMatch ? body.replace(frequencyMatch[0], "").trim() : body;

	return removeUndefined({
		name,
		source: sourceCode,
		page: sourceInfo.page,
		type,
		activity: titleAction ? parseActivityMarker(`[[ACTION:${titleAction}]]`) ?? undefined : undefined,
		traits: traits.length ? traits : undefined,
		frequency: parseFrequency(frequencyMatch?.[1]),
		entries: parseRichEntries(cleanedBody),
		remaster: document.remaster_id ? true : undefined,
	});
}

function loadSpiritPowerMap() {
	const rows = JSON.parse(readFileSync(LOCAL_OPTIONAL_FEATURES_PATH, "utf8")).optionalfeature ?? [];
	return new Map(
		rows
			.filter((row) => /Spirit Power$/i.test(row.type ?? ""))
			.map((row) => [row.name, row.type]),
	);
}

function buildSpiritPowerQuery(spiritPowerMap) {
	const names = [...spiritPowerMap.keys()];
	if (!names.length) {
		return "";
	}
	return `primary_source:"Season of Ghosts #3: No Breath to Cry" AND (${names.map((name) => `name:"${name.replace(/"/g, '\\"')}"`).join(" OR ")})`;
}

function dedupeOptionalFeatures(entries) {
	const grouped = new Map();
	for (const entry of entries) {
		const key = [entry.name, entry.type, entry.source].join("|");
		const bucket = grouped.get(key) ?? [];
		bucket.push(entry);
		grouped.set(key, bucket);
	}

	return [...grouped.values()]
		.map((bucket) => bucket.sort((left, right) => scoreOptionalFeature(right) - scoreOptionalFeature(left))[0])
		.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }));
}

function scoreOptionalFeature(entry) {
	const entriesText = JSON.stringify(entry.entries ?? []);
	const mojibakePenalty = (entriesText.match(/Ã|â€™|â€œ|â€|â€‘/g) ?? []).length;
	return (entry.entries?.length ?? 0) * 20 + (entry.traits?.length ?? 0) * 5 - mojibakePenalty * 100;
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
