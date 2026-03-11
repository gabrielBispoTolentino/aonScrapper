import { mkdirSync } from "node:fs";
import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanParagraph,
	fetchAllDocuments,
	isRemasterSource,
	loadSourceRegistry,
	parseActivityMarker,
	parsePositiveInteger,
	parseSourceInfo,
	parseTraitLabels,
	preprocessMarkdown,
	replaceAonLinks,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const COMPANION_QUERY = "url:/\\/AnimalCompanions.aspx\\?ID=.*/";
const EIDOLON_QUERY = "category:eidolon OR url:/\\/Eidolons.aspx\\?ID=.*/";
const FAMILIAR_QUERY = "url:/\\/Familiars.aspx\\?ID=.*/ OR url:/\\/SpecificFamiliars.aspx\\?ID=.*/";
const ACTIONS_QUERY = "category:action AND url:/\\/Actions.aspx\\?ID=.*/";
const OMITTED_COMPANION_TRAITS = new Set(["animal", "minion", "common"]);

export async function runCompanionsFamiliarsExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const [{ documents: companionDocs, total: companionTotal }, { documents: eidolonDocs, total: eidolonTotal }, { documents: familiarDocs, total: familiarTotal }, { documents: actionDocs }] = await Promise.all([
		fetchAllDocuments({
			query: COMPANION_QUERY,
			pageSize,
			limit,
		}),
		fetchAllDocuments({
			query: EIDOLON_QUERY,
			pageSize,
			limit,
		}),
		fetchAllDocuments({
			query: FAMILIAR_QUERY,
			pageSize,
			limit,
		}),
		fetchAllDocuments({
			query: ACTIONS_QUERY,
			pageSize,
		}),
	]);

	const maneuverLookup = buildActionLookup(actionDocs, sourceRegistry);
	const familiarAbilityDocs = familiarDocs.filter((entry) => entry.category === "familiar-ability");
	const familiarAbilityEntries = familiarAbilityDocs.map((document) => parseFamiliarAbilityDocument(document, sourceRegistry));
	const familiarAbilityLookup = buildNamedLookup(familiarAbilityEntries);

	const parseFailures = [];
	const companion = [];
	const companionAbility = [];
	const eidolon = [];
	const familiar = [];

	for (const document of companionDocs) {
		try {
			if (document.category === "animal-companion") {
				companion.push(parseCompanionDocument(document, sourceRegistry, maneuverLookup));
				continue;
			}
			if (document.category === "animal-companion-advanced" || document.category === "animal-companion-specialization") {
				companionAbility.push(parseCompanionAbilityDocument(document, sourceRegistry));
				continue;
			}
			if (document.category === "animal-companion-unique") {
				companion.push(parseUniqueCompanionDocument(document, sourceRegistry));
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

	for (const document of familiarDocs.filter((entry) => entry.category === "familiar-specific")) {
		try {
			familiar.push(parseSpecificFamiliarDocument(document, sourceRegistry, familiarAbilityLookup));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	for (const document of eidolonDocs.filter((entry) => entry.category === "eidolon")) {
		try {
			eidolon.push(parseEidolonDocument(document, sourceRegistry, maneuverLookup));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	writeJsonFile(path.join(outDir, "companionsfamiliars.json"), {
		companion: companion.sort(sortByNameSourcePage),
		companionAbility: companionAbility.sort(sortByNameSourcePage),
		familiar: familiar.sort(sortByNameSourcePage),
		familiarAbility: familiarAbilityEntries.sort(sortByNameSourcePage),
		eidolon: eidolon.sort(sortByNameSourcePage),
	});
	writeMetaFile({
		outDir,
		contentType: "companionsfamiliars",
		total: companionTotal + familiarTotal + eidolonTotal,
		exportedEntries: companion.length + companionAbility.length + familiar.length + familiarAbilityEntries.length + eidolon.length,
		exportedSources: new Set([
			...companion.map((entry) => entry.source),
			...companionAbility.map((entry) => entry.source),
			...eidolon.map((entry) => entry.source),
			...familiar.map((entry) => entry.source),
			...familiarAbilityEntries.map((entry) => entry.source),
		]).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote companions/familiars data to ${path.join(outDir, "companionsfamiliars.json")}`);
}

function parseEidolonDocument(document, sourceRegistry, actionLookup) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const columns = [...markdown.matchAll(/<column gap="tiny">([\s\S]*?)<\/column>/gi)].map((match) => match[1].trim());
	const infoColumn = columns[1] ?? "";
	const abilitySummaryColumn = columns[2] ?? "";
	const titleBlocks = [...markdown.matchAll(/<title level="2"(?:[^>]*right="([^"]+)")?[^>]*>([\s\S]*?)<\/title>\s*([\s\S]*?)(?=(?:<title level="2"|$))/gi)]
		.map((match) => ({
			rightText: cleanInlineText(match[1] ?? ""),
			name: cleanInlineText(match[2]),
			body: match[3].trim(),
		}));

	return removeUndefined({
		name: normalizeEidolonName(document.name),
		type: "Eidolon",
		source: sourceCode,
		page: sourceInfo.page,
		fluff: extractEidolonFluff(markdown),
		tradition: parseSingleLinkedValue(document.tradition?.[0] ?? extractSimpleField(markdown, "Tradition"))?.toLowerCase(),
		traits: parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? ""),
		alignment: normalizeOptionalText(document.alignment),
		home: parseSingleLinkedValue(extractSimpleField(markdown, "Home Plane") ?? document.home_plane),
		size: (document.size ?? []).map((value) => cleanInlineText(value).toLowerCase()),
		suggestedAttacks: parseSuggestedAttacks(extractSimpleField(infoColumn, "Suggested Attacks")),
		stats: parseEidolonStats(infoColumn),
		skills: (document.skill ?? []).map((value) => cleanInlineText(value)),
		senses: parseEidolonSenses(document.sense_markdown ?? document.sense),
		languages: parseEidolonLanguages(document.language_markdown ?? document.language),
		speed: parseCompanionSpeed(document.speed_markdown ?? document.speed_raw),
		abilities: parseEidolonAbilities(titleBlocks, abilitySummaryColumn, sourceCode, actionLookup),
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function parseCompanionDocument(document, sourceRegistry, maneuverLookup) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const support = extractLabeledBody(markdown, "Support Benefit");
	const maneuverName = extractSimpleField(markdown, "Advanced Maneuver");
	const maneuver = resolveManeuver(maneuverName, sourceCode, maneuverLookup);

	return removeUndefined({
		name: cleanInlineText(document.name),
		page: sourceInfo.page,
		source: sourceCode,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
		type: "Companion",
		fluff: document.summary ? [cleanParagraph(document.summary)] : undefined,
		traits: parseCompanionTraits(markdown),
		size: (document.size ?? []).map((value) => cleanInlineText(value).toLowerCase()),
		attacks: parseCompanionAttacks(markdown),
		abilityMods: parseAbilityMods(document),
		hp: typeof document.hp === "number" ? document.hp : undefined,
		skill: (document.skill ?? [])[0] ? cleanInlineText(document.skill[0]).toLowerCase() : undefined,
		senses: parseSenses(document.sense_markdown ?? document.sense),
		speed: parseCompanionSpeed(document.speed_markdown ?? document.speed_raw),
		special: document.mount ? "mount" : undefined,
		support,
		maneuver,
	});
}

function parseUniqueCompanionDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const specialParts = [];
	const baseCompanion = extractSimpleField(markdown, "Base Animal Companion");
	if (baseCompanion) {
		specialParts.push(`Base Animal Companion: ${baseCompanion}.`);
	}
	for (const label of ["Immunities", "Weaknesses", "Flaming Attacks", "Fiery Pelt", "Burning Glow"]) {
		const value = extractSimpleField(markdown, label);
		if (value) {
			specialParts.push(`${label}: ${value}.`);
		}
	}

	return removeUndefined({
		name: cleanInlineText(document.name),
		page: sourceInfo.page,
		source: sourceCode,
		type: "Companion",
		fluff: document.summary ? [cleanParagraph(document.summary)] : undefined,
		traits: parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? ""),
		special: specialParts.length ? specialParts.join(" ") : undefined,
	});
}

function parseCompanionAbilityDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const body = extractBodyAfterSource(markdown);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
		tier: inferCompanionAbilityTier(document),
		traits: parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? ""),
		entries: parseRichEntries(body),
	});
}

function parseSpecificFamiliarDocument(document, sourceRegistry, familiarAbilityLookup) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const granted = parseGrantedAbilities(markdown);
	const allAbilityNames = (document.familiar_ability ?? []).map((value) => cleanInlineText(value));
	const uniqueAbilities = allAbilityNames
		.filter((value) => !granted.names.includes(value))
		.map((value) => resolveNamedEntry(value, sourceCode, familiarAbilityLookup))
		.filter(Boolean)
		.map((entry) => {
			const { name, source, page, entries, type, activity, traits, frequency, requirements, trigger, access } = entry;
			return removeUndefined({ name, source, page, entries, type, activity, traits, frequency, requirements, trigger, access });
		});

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		type: "Familiar",
		traits: parseSpecificFamiliarTraits(markdown),
		requires: typeof document.required_abilities === "number" ? document.required_abilities : undefined,
		granted: granted.tags.length ? granted.tags : undefined,
		abilities: uniqueAbilities.length ? uniqueAbilities : undefined,
		access: extractSimpleField(markdown, "Access"),
		fluff: extractSpecificFamiliarFluff(document, markdown),
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function parseFamiliarAbilityDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const body = extractFamiliarAbilityBody(markdown);
	const header = parseSimpleHeader(markdown);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
		type: header["ability type"] ? cleanInlineText(header["ability type"]) : undefined,
		activity: extractTitleActivity(markdown),
		traits: parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? ""),
		frequency: parseAbilityFrequency(header.frequency),
		requirements: header.requirements ? cleanParagraph(header.requirements) : undefined,
		trigger: header.trigger ? cleanParagraph(header.trigger) : undefined,
		access: header.access ? cleanParagraph(header.access) : undefined,
		entries: parseRichEntries(body),
	});
}

function buildActionLookup(documents, sourceRegistry) {
	const entries = documents
		.filter((entry) => entry.type === "Action" && entry.category === "action")
		.map((document) => parseActionDocument(document, sourceRegistry));
	return buildNamedLookup(entries);
}

function parseActionDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const header = parseSimpleHeader(markdown);
	const body = extractBodyAfterHeaderColumn(markdown);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		activity: extractTitleActivity(markdown),
		traits: parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? ""),
		frequency: parseAbilityFrequency(header.frequency),
		requirements: header.requirements ? cleanParagraph(header.requirements) : undefined,
		trigger: header.trigger ? cleanParagraph(header.trigger) : undefined,
		entries: parseRichEntries(body),
	});
}

function buildNamedLookup(entries) {
	const out = new Map();
	for (const entry of entries) {
		const key = cleanInlineText(entry.name).toLowerCase();
		const bucket = out.get(key) ?? [];
		bucket.push(entry);
		out.set(key, bucket);
	}
	return out;
}

function resolveManeuver(name, sourceCode, lookup) {
	if (!name) {
		return undefined;
	}
	const match = resolveNamedEntry(name, sourceCode, lookup);
	if (!match) {
		return undefined;
	}
	return removeUndefined({
		name: match.name,
		page: match.page,
		source: match.source,
		activity: match.activity,
		traits: match.traits?.length ? match.traits : undefined,
		frequency: match.frequency,
		requirements: match.requirements,
		trigger: match.trigger,
		entries: match.entries,
	});
}

function resolveNamedEntry(name, sourceCode, lookup) {
	const bucket = lookup.get(cleanInlineText(name).toLowerCase()) ?? [];
	return bucket.find((entry) => entry.source === sourceCode) ?? bucket[0];
}

function parseCompanionTraits(markdown) {
	return parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "")
		.filter((trait) => !OMITTED_COMPANION_TRAITS.has(trait));
}

function normalizeEidolonName(value) {
	const cleaned = cleanInlineText(value);
	return /\beidolon\b/i.test(cleaned) ? cleaned : `${cleaned} Eidolon`;
}

function extractEidolonFluff(markdown) {
	const sourceMatch = markdown.match(/\*\*Source\*\*.*?(?:\n|$)([\s\S]*?)<column gap="tiny">/i);
	if (!sourceMatch) {
		return undefined;
	}
	const entries = parseRichEntries(sourceMatch[1])
		.filter((entry) => typeof entry === "string")
		.map((entry) => cleanParagraph(entry))
		.filter(Boolean);
	return entries.length ? entries : undefined;
}

function parseSingleLinkedValue(value) {
	const cleaned = cleanParagraph(Array.isArray(value) ? value.join(", ") : String(value ?? ""))
		.replace(/\)\s*$/u, (match, offset, full) => {
			const opens = [...full].filter((char) => char === "(").length;
			const closes = [...full].filter((char) => char === ")").length;
			return closes > opens ? "" : match;
		});
	return cleaned || undefined;
}

function normalizeOptionalText(value) {
	const cleaned = cleanInlineText(value);
	return cleaned || undefined;
}

function parseSuggestedAttacks(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	return splitOutsideParentheses(cleaned, ",").map((part) => cleanParagraph(part)).filter(Boolean);
}

function parseEidolonStats(content) {
	const skillsIndex = content.search(/\*\*Skills\*\*/i);
	const section = skillsIndex === -1 ? content : content.slice(0, skillsIndex);
	const matches = [...section.matchAll(/\*\*([^*]+)\*\*\s*((?:\n-\s*[^\n]+)+)/g)];
	return matches.map((match) => {
		const lines = match[2].split("\n").map((line) => line.trim()).filter(Boolean);
		const abilityScores = {};
		let ac = undefined;
		for (const line of lines) {
			const abilityMatch = line.match(/^-\s*(Str|Dex|Con|Int|Wis|Cha)\s+(-?\d+)/i);
			if (abilityMatch) {
				abilityScores[abilityMatch[1].toLowerCase()] = Number(abilityMatch[2]);
				continue;
			}
			const acMatch = line.match(/^-\s*\+(\d+)\s+AC\s+\(\+(\d+)\s+Dex cap\)/i);
			if (acMatch) {
				ac = {
					number: Number(acMatch[1]),
					dexCap: Number(acMatch[2]),
				};
			}
		}
		return removeUndefined({
			name: cleanInlineText(match[1]),
			abilityScores: Object.keys(abilityScores).length ? abilityScores : undefined,
			ac,
		});
	}).filter((entry) => entry.name && (entry.abilityScores || entry.ac));
}

function parseEidolonSenses(value) {
	const base = parseSenses(value);
	if (!base) {
		return undefined;
	}
	if (base.other) {
		base.other = base.other.map(normalizeSenseTag);
	}
	if (base.imprecise) {
		base.imprecise = base.imprecise.map(normalizeSenseTag);
	}
	return base;
}

function normalizeSenseTag(value) {
	const cleaned = cleanInlineText(value).toLowerCase();
	if (cleaned.startsWith("darkvision")) {
		return value.replace(/darkvision/i, "{@ability darkvision}");
	}
	if (cleaned.startsWith("low-light vision")) {
		return value.replace(/low-light vision/i, "{@ability low-light vision}");
	}
	if (cleaned.startsWith("scent")) {
		return value.replace(/scent/i, "{@ability scent}");
	}
	if (cleaned.startsWith("tremorsense")) {
		return value.replace(/tremorsense/i, "{@ability tremorsense}");
	}
	return value;
}

function parseEidolonLanguages(value) {
	const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
	const matches = [...text.matchAll(/\[([^\]]+)\]\(\/Languages\.aspx\?ID=\d+\)\s*(?:\(([^)]+)\))?/gi)];
	const languages = (matches.length ? matches.map((match) => ({
		name: cleanInlineText(match[1]),
		note: cleanInlineText(match[2] ?? ""),
	})) : splitOutsideParentheses(cleanInlineText(text), ",").map((entry) => {
		const match = entry.trim().match(/^([^(]+?)(?:\s*\(([^)]+)\))?$/);
		return match ? { name: cleanInlineText(match[1]).replace(/^or\s+/i, ""), note: cleanInlineText(match[2] ?? "") } : null;
	}))
		.filter(Boolean)
		.map((entry) => {
			const language = `{@language ${entry.name}}`;
			return entry.note ? `${language} (${entry.note})` : language;
		})
		.filter(Boolean);
	return languages.length ? languages : undefined;
}

function parseEidolonAbilities(titleBlocks, abilitySummaryColumn, sourceCode, actionLookup) {
	const order = parseEidolonAbilityOrder(abilitySummaryColumn);
	return titleBlocks.map((block, index) => {
		const orderType = order.get(block.name) ?? inferEidolonAbilityType(index, block.rightText);
		const abilityLevel = parseOrdinalLevel(block.rightText);
		const entries = parseRichEntries(block.body);
		const actionEntry = resolveNamedEntry(block.name, sourceCode, actionLookup);
		if (actionEntry && !entries.some((entry) => typeof entry === "object" && entry.type === "ability" && cleanInlineText(entry.name) === actionEntry.name)) {
			entries.push(buildNestedAbilityEntry(actionEntry));
		}

		return removeUndefined({
			name: block.name,
			type: orderType,
			level: abilityLevel,
			traits: inferInlineTraits(entries),
			entries,
		});
	}).filter((entry) => entry.entries?.length);
}

function parseEidolonAbilityOrder(content) {
	const out = new Map();
	for (const match of content.matchAll(/-\s*\*\*(Initial|Symbiosis|Transcendence)\*\*\s*([^\n]+)/gi)) {
		out.set(cleanInlineText(match[2]), cleanInlineText(match[1]).toLowerCase());
	}
	return out;
}

function inferEidolonAbilityType(index, rightText) {
	if (index === 0 && !rightText) {
		return "initial";
	}
	const level = parseOrdinalLevel(rightText);
	if (level === 7) {
		return "symbiosis";
	}
	if (level === 17) {
		return "transcendence";
	}
	return index === 0 ? "initial" : undefined;
}

function parseOrdinalLevel(value) {
	const match = cleanInlineText(value).match(/(\d+)(?:st|nd|rd|th)/i);
	return match ? Number(match[1]) : undefined;
}

function buildNestedAbilityEntry(actionEntry) {
	return removeUndefined({
		type: "ability",
		name: actionEntry.name,
		style: "full",
		activity: actionEntry.activity,
		traits: actionEntry.traits?.length ? actionEntry.traits : undefined,
		entries: actionEntry.entries,
	});
}

function inferInlineTraits(entries) {
	const first = entries.find((entry) => typeof entry === "string");
	if (!first) {
		return undefined;
	}
	const match = first.match(/^\(([^()]+)\)\s*/);
	if (!match) {
		return undefined;
	}
	const traits = match[1].split(/\s*,\s*/).map((value) => cleanInlineText(value).toLowerCase()).filter(Boolean);
	return traits.length ? traits : undefined;
}

function parseSpecificFamiliarTraits(markdown) {
	return parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "")
		.filter((trait) => trait !== "common");
}

function parseCompanionAttacks(markdown) {
	const lines = markdown.split("\n").map((value) => value.trim()).filter(Boolean);
	const attacks = [];
	for (let index = 0; index < lines.length; index += 1) {
		if (!/^\*\*Melee\*\*/i.test(lines[index])) {
			continue;
		}
		let cursor = index + 1;
		if (lines[cursor]?.startsWith("[[ACTION:")) {
			cursor += 1;
		}
		const attackLine = lines[cursor] ?? "";
		while (cursor < lines.length && !/^\*\*Damage\*\*/i.test(lines[cursor])) {
			cursor += 1;
		}
		const damageLine = lines[cursor] ?? "";
		const attack = buildCompanionAttack(attackLine, damageLine);
		if (attack) {
			attacks.push(attack);
		}
		index = cursor;
	}
	return attacks;
}

function buildCompanionAttack(attackLine, damageLine) {
	const cleanedAttack = cleanInlineText(attackLine);
	const match = cleanedAttack.match(/^(.*?)(?:\s+\((.*)\))?,?$/);
	const damageMatch = cleanInlineText(damageLine).replace(/^\*\*Damage\*\*\s*/i, "").match(/^(.+)$/i);
	if (!match || !damageMatch) {
		return null;
	}
	return removeUndefined({
		range: "Melee",
		name: cleanInlineText(match[1]).toLowerCase(),
		traits: match[2] ? match[2].split(/\s*,\s*/).map((value) => cleanInlineText(value).toLowerCase()) : undefined,
		damage: annotateDamage(damageMatch[1]),
	});
}

function parseAbilityMods(document) {
	return removeUndefined({
		str: typeof document.strength === "number" ? document.strength : undefined,
		dex: typeof document.dexterity === "number" ? document.dexterity : undefined,
		con: typeof document.constitution === "number" ? document.constitution : undefined,
		int: typeof document.intelligence === "number" ? document.intelligence : undefined,
		wis: typeof document.wisdom === "number" ? document.wisdom : undefined,
		cha: typeof document.charisma === "number" ? document.charisma : undefined,
	});
}

function parseSenses(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const out = {};
	for (const part of splitOutsideParentheses(cleaned, ",")) {
		const sense = cleanParagraph(part);
		if (!sense) {
			continue;
		}
		if (/\bimprecise\b/i.test(sense)) {
			out.imprecise = [...(out.imprecise ?? []), sense];
		} else {
			out.other = [...(out.other ?? []), sense];
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function parseCompanionSpeed(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const out = {};
	for (const part of splitOutsideParentheses(cleaned, ",")) {
		const match = cleanInlineText(part).match(/^(?:(\w+)\s+)?(\d+)\s+feet$/i);
		if (!match) {
			continue;
		}
		out[(match[1] ? cleanInlineText(match[1]).toLowerCase() : "walk")] = Number(match[2]);
	}
	return Object.keys(out).length ? out : undefined;
}

function parseGrantedAbilities(markdown) {
	const match = markdown.match(/\*\*Granted Abilities\*\*\s*([\s\S]*?)(?=(?:<\/column>|\n\s*\*\*|$))/i);
	const raw = match?.[1] ?? "";
	if (!raw) {
		return { names: [], tags: [] };
	}
	const names = [...raw.matchAll(/\[([^\]]+)\]\(\/Familiars\.aspx\?ID=\d+\)/gi)].map((match) => cleanInlineText(match[1]));
	const tags = names.map((name) => `{@familiarAbility ${name}}`);
	return { names, tags };
}

function extractSpecificFamiliarFluff(document, markdown) {
	const body = extractBodyAfterHeaderColumn(markdown);
	const bodyEntries = parseRichEntries(body).filter((entry) => typeof entry === "string");
	const fluff = [
		...(document.summary ? [cleanParagraph(document.summary)] : []),
		...bodyEntries.map((entry) => cleanParagraph(entry)),
	].filter(Boolean);
	return fluff.length ? [...new Set(fluff)] : undefined;
}

function inferCompanionAbilityTier(document) {
	const name = cleanInlineText(document.name).toLowerCase();
	if (document.category === "animal-companion-specialization") {
		return 3;
	}
	if (name.includes("mature")) {
		return 1;
	}
	return 2;
}

function parseSimpleHeader(markdown) {
	const column = markdown.match(/<column[^>]*>([\s\S]*?)<\/column>/i)?.[1] ?? "";
	const out = {};
	for (const match of column.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|$))/g)) {
		out[cleanInlineText(match[1]).toLowerCase()] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return out;
}

function extractSimpleField(markdown, label) {
	const regex = new RegExp(`\\*\\*${label}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\n\\s*\\*\\*|<\\/column>|$))`, "i");
	const match = markdown.match(regex);
	return match ? cleanParagraph(match[1].replace(/<\/?[^>]+>/g, " ")) : undefined;
}

function extractLabeledBody(markdown, label) {
	const regex = new RegExp(`\\*\\*${label}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\n\\s*\\*\\*[A-Z]|$))`, "i");
	const match = markdown.match(regex);
	return match ? cleanParagraph(match[1].replace(/<\/?[^>]+>/g, " ")) : undefined;
}

function extractBodyAfterSource(markdown) {
	return markdown
		.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*<traits>[\s\S]*?<\/traits>\s*/i, "")
		.replace(/^\s*<column[^>]*>[\s\S]*?<\/column>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
}

function extractBodyAfterHeaderColumn(markdown) {
	const match = markdown.match(/<column[^>]*>[\s\S]*?<\/column>\s*([\s\S]*)$/i);
	return match ? match[1].replace(/^\s*---\s*/i, "").trim() : "";
}

function extractFamiliarAbilityBody(markdown) {
	return extractBodyAfterSource(markdown);
}

function extractTitleActivity(markdown) {
	const marker = markdown.match(/\[\[ACTION:[^\]]+\]\]/)?.[0];
	return marker ? parseActivityMarker(marker) ?? undefined : undefined;
}

function parseAbilityFrequency(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const onceEveryMatch = cleaned.match(/once per (\d+)\s+(\w+)/i);
	if (onceEveryMatch) {
		return {
			number: 1,
			interval: Number(onceEveryMatch[1]),
			unit: singularize(onceEveryMatch[2]),
		};
	}
	const onceMatch = cleaned.match(/once per (\w+)/i);
	if (onceMatch) {
		return {
			number: 1,
			unit: singularize(onceMatch[1]),
		};
	}
	return { special: cleaned };
}

function annotateDamage(value) {
	return cleanInlineText(value).replace(/\b(\d+d\d+(?:[+-]\d+)?)\b/gi, "{@damage $1}");
}

function splitOutsideParentheses(value, delimiter) {
	const out = [];
	let depth = 0;
	let current = "";
	for (const char of value) {
		if (char === "(") {
			depth += 1;
		} else if (char === ")") {
			depth = Math.max(0, depth - 1);
		}
		if (char === delimiter && depth === 0) {
			if (current.trim()) {
				out.push(current.trim());
			}
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) {
		out.push(current.trim());
	}
	return out;
}

function singularize(value) {
	return cleanInlineText(value).toLowerCase().replace(/s$/, "");
}

function sortByNameSourcePage(left, right) {
	return left.name.localeCompare(right.name, "en", { sensitivity: "base" })
		|| left.source.localeCompare(right.source, "en", { sensitivity: "base" })
		|| (left.page ?? 0) - (right.page ?? 0);
}
