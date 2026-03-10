import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const AON_SITE_ORIGIN = "https://2e.aonprd.com";
const AON_SEARCH_URL = "https://elasticsearch.aonprd.com/aon-test/_search";
const DEFAULT_OUTPUT_DIR = path.resolve("aon-live-data");
const DEFAULT_PAGE_SIZE = 500;
const BESTIARY_QUERY = "category:creature AND npc:false AND url:/\\/Monsters.aspx.*/";
const SOURCE_DATA_PATH = path.resolve("data", "sources.json");
const SOURCE_CODE_OVERRIDES = new Map([
	["darkarchivesremastered", "DA"],
	["grandbazaar", "LOTGB"],
	["themwangiexpanse", "LOME"],
	["impossiblelands", "LOIL"],
	["monstersofmyth", "LOMM"],
	["travelguide", "LOTG"],
	["shiningkingdoms", "LOSK"],
	["tianxiaworldguide", "LOTXWG"],
]);
const GENERATED_SOURCE_CODE_OVERRIDES = new Map([
	["acarolinghorseofcourseofcourse", "ACH"],
	["battlecry", "BC"],
	["crownofthekoboldking", "CotKK"],
	["draconiccodex", "DrCo"],
	["foolishhousekeepingandotherarticles", "FHOA"],
	["gatewalkershardcover", "GWH"],
	["highhelm", "LOH"],
	["indarkness", "ID"],
	["kingmakeradventurepath", "KMAP"],
	["kingmakercompanionguide", "KMCG"],
	["monstercore", "MC"],
	["monstercore2", "MC2"],
	["npccore", "NPC"],
	["pathfinderbestiary3bonusmonster", "B3BM"],
	["pathfinderencounterheavingkobolds", "HK"],
	["pathfindergamenightdawnofthefrogsdeluxeadventure", "DotF"],
	["preyfordeath", "PfD"],
	["seasonofghostshardcover", "SoGH"],
]);
const SKILL_FALLBACK_NOTES = {
	lore: "any one subcategory",
};
const RESERVED_TOP_FIELDS = new Set([
	"source",
	"perception",
	"languages",
	"skills",
	"str",
	"dex",
	"con",
	"int",
	"wis",
	"cha",
	"items",
]);
const RESERVED_DEFENSE_FIELDS = new Set([
	"ac",
	"fort",
	"ref",
	"will",
	"hp",
	"hardness",
	"immunities",
	"resistances",
	"weaknesses",
]);
const RESERVED_OFFENSE_FIELDS = new Set([
	"speed",
	"melee",
	"ranged",
]);
const DAMAGE_TYPES = new Set([
	"acid",
	"bleed",
	"bludgeoning",
	"chaotic",
	"cold",
	"cold iron",
	"electricity",
	"evil",
	"fire",
	"force",
	"good",
	"lawful",
	"mental",
	"negative",
	"negative energy",
	"piercing",
	"poison",
	"positive",
	"positive energy",
	"slashing",
	"sonic",
	"spirit",
	"vitality",
	"void",
]);
const PARAMETERIZED_TRAITS = [
	"deadly",
	"fatal",
	"range",
	"range increment",
	"reach",
	"reload",
	"thrown",
	"two-hand",
	"versatile",
];
const MOJIBAKE_REPLACEMENTS = [
	["â€™", "'"],
	["â€˜", "'"],
	["â€œ", '"'],
	["â€�", '"'],
	["â€”", "-"],
	["â€“", "-"],
	["â€¦", "..."],
	["Â", ""],
];

MOJIBAKE_REPLACEMENTS.push(
	["â€™", "'"],
	["â€˜", "'"],
	["â€œ", '"'],
	["â€", '"'],
	["â€“", "-"],
	["â€”", "-"],
	["â€¦", "..."],
);

export async function runBestiaryExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;
	const sourceCodes = options.sources
		? new Set(options.sources.split(",").map((value) => value.trim()).filter(Boolean))
		: null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const { documents, total } = await fetchAllCreatureDocuments({ pageSize, limit });
	const parseFailures = [];
	const creatures = documents
		.map((document) => normalizeCreatureDocument(document, sourceRegistry, parseFailures))
		.filter(Boolean)
		.filter((creature) => !sourceCodes || sourceCodes.has(creature.source));

	const result = writeBestiaryOutput({
		creatures,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(
		`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN monster entries to ${result.outputDir}`,
	);
}

async function fetchAllCreatureDocuments({ pageSize, limit }) {
	const documents = [];
	let searchAfter = null;
	let total = null;

	while (true) {
		const remaining = limit ? limit - documents.length : pageSize;
		if (remaining <= 0) {
			break;
		}

		const batchSize = Math.min(pageSize, remaining);
		const payload = {
			size: batchSize,
			sort: [{ "id.keyword": { order: "asc" } }],
			query: {
				bool: {
					must: [
						{
							query_string: {
								query: BESTIARY_QUERY,
							},
						},
					],
				},
			},
		};

		if (total === null) {
			payload.track_total_hits = true;
		}

		if (searchAfter) {
			payload.search_after = searchAfter;
		}

		const response = await postJson(AON_SEARCH_URL, payload);
		const hits = response?.hits?.hits ?? [];

		if (total === null) {
			total = response?.hits?.total?.value ?? hits.length;
		}

		if (!hits.length) {
			break;
		}

		documents.push(...hits.map((hit) => hit._source));
		searchAfter = hits.at(-1)?.sort ?? null;

		if (hits.length < batchSize) {
			break;
		}
	}

	return {
		documents: limit ? documents.slice(0, limit) : documents,
		total: total ?? documents.length,
	};
}

async function postJson(url, body) {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});

	if (!response.ok) {
		throw new Error(`AoN request failed: ${response.status} ${response.statusText}`);
	}

	return response.json();
}

function loadSourceRegistry(filePath) {
	const sourceRows = JSON.parse(readFileSync(filePath, "utf8")).source;
	const aliasToCode = new Map();
	const usedCodes = new Set();
	const generatedRows = [];

	for (const row of sourceRows) {
		usedCodes.add(row.source);
		registerSourceAliases(aliasToCode, row.name, row.source);
	}

	return {
		resolve(sourceName) {
			const cleanedName = cleanSourceDisplayName(sourceName);
			const overrideCode = SOURCE_CODE_OVERRIDES.get(normalizeSourceCompactName(cleanedName));
			if (overrideCode) {
				return overrideCode;
			}

			for (const key of getSourceMatchKeys(cleanedName)) {
				if (!aliasToCode.has(key)) {
					continue;
				}

				const code = aliasToCode.get(key);
				if (code) {
					return code;
				}
			}

			const generatedCode = generateSourceCode(cleanedName, usedCodes);
			const generatedRow = {
				source: generatedCode,
				name: cleanedName,
				generated: true,
			};
			generatedRows.push(generatedRow);
			registerSourceAliases(aliasToCode, generatedRow.name, generatedCode);
			return generatedCode;
		},
		getRows() {
			return [...sourceRows, ...generatedRows];
		},
		getGeneratedRows() {
			return [...generatedRows];
		},
	};
}

function normalizeCreatureDocument(document, sourceRegistry, parseFailures = null) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);

	const parsed = parseCreatureMarkdown(document.markdown, {
		document,
		sourceCode,
		page: sourceInfo.page,
	});

	if (!parsed) {
		parseFailures?.push({
			name: document.name,
			sourceName: sourceInfo.sourceName,
			url: document.url ?? null,
		});
		return null;
	}

	if (Array.isArray(document.image) && document.image.length) {
		parsed.hasImages = true;
	}

	return parsed;
}

function parseSourceInfo(document) {
	const sourceMarkdown = document.source_markdown ?? document.markdown ?? "";
	const sourceName = document.primary_source ?? document.source?.[0] ?? "Unknown Source";
	const pageMatch = (document.primary_source_raw ?? document.source_raw?.[0] ?? "").match(/\bpg\.\s*(\d+)/i);
	const sourceIdMatch = sourceMarkdown.match(/\/Sources\.aspx\?ID=(\d+)/i);

	return {
		sourceName,
		page: pageMatch ? Number(pageMatch[1]) : null,
		sourceId: sourceIdMatch ? Number(sourceIdMatch[1]) : null,
	};
}

function parseCreatureMarkdown(markdown, { document, sourceCode, page }) {
	const cleaned = preprocessAonMarkdown(markdown);
	const statBlockMatch = cleaned.match(/<title level="2"[^>]*>[\s\S]*?<\/title>\s*<traits>([\s\S]*?)<\/traits>([\s\S]*)$/i);
	if (!statBlockMatch) {
		return null;
	}

	const creature = removeUndefined({
		name: document.name,
		source: sourceCode,
		page,
		level: typeof document.level === "number" ? document.level : undefined,
		traits: parseTraitLabels(statBlockMatch[1]),
	});

	const body = stripTrailingMarkup(statBlockMatch[2]);
	const blocks = body.split(/\n---\n/g).map((block) => stripContainerTags(block)).filter(Boolean);

	parseTopBlock(blocks[0] ?? "", creature);
	parseDefenseBlock(blocks[1] ?? "", creature);
	parseOffenseBlock(blocks[2] ?? "", creature);
	finalizeCreature(creature, document);
	return creature;
}

function preprocessAonMarkdown(markdown) {
	let text = fixMojibake(markdown ?? "");
	text = text.replace(/\r\n/g, "\n");
	text = text.replace(/<br\s*\/?>/gi, "\n");
	text = text.replace(/<actions string="([^"]+)"\s*\/>/gi, (_, value) => `[[ACTION:${value}]]`);
	text = text.replace(/<image[^>]*\/>/gi, "");
	text = text.replace(/<document[^>]*\/>/gi, "");
	text = text.replace(/<aside>[\s\S]*?<\/aside>/gi, "");
	return text;
}

function stripTrailingMarkup(text) {
	return text.replace(/<document[^>]*\/>/gi, "").trim();
}

function stripContainerTags(block) {
	return block
		.replace(/<\/?column[^>]*>/gi, "")
		.replace(/<\/?row[^>]*>/gi, "")
		.replace(/<\/?additional-info>/gi, "")
		.replace(/<\/?summary>/gi, "")
		.trim();
}

function parseTraitLabels(traitsBlock) {
	const traits = [];
	for (const match of traitsBlock.matchAll(/<trait label="([^"]+)"/gi)) {
		traits.push(normalizeTrait(match[1]));
	}
	return traits.filter((trait) => trait !== "common" && trait !== "no alignment");
}

function parseTopBlock(block, creature) {
	const lines = toLines(block);
	const abilityMods = {};
	const topAbilities = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		const field = parseFieldLine(line);
		if (!field) {
			continue;
		}

		const label = normalizeFieldLabel(field.label);

		if (label === "source") {
			continue;
		}

		if (label === "perception") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_TOP_FIELDS);
			index = nextIndex;
			const parsed = parsePerception(content);
			if (parsed.perception) {
				creature.perception = parsed.perception;
			}
			if (parsed.senses.length) {
				creature.senses = parsed.senses;
			}
			continue;
		}

		if (label === "languages") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_TOP_FIELDS);
			index = nextIndex;
			const languages = parseLanguages(content);
			if (languages) {
				creature.languages = languages;
			}
			continue;
		}

		if (label === "skills") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_TOP_FIELDS);
			index = nextIndex;
			const skills = parseSkills(content);
			if (Object.keys(skills).length) {
				creature.skills = skills;
			}
			continue;
		}

		if (["str", "dex", "con", "int", "wis", "cha"].includes(label)) {
			const modifier = parseSignedNumber(field.inlineContent);
			if (modifier !== null) {
				abilityMods[label] = modifier;
			}
			continue;
		}

		if (label === "items") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_TOP_FIELDS);
			index = nextIndex;
			const items = parseItemList(content);
			if (items.length) {
				creature.items = items;
			}
			continue;
		}

		const { ability, nextIndex } = parseAbility(lines, index, RESERVED_TOP_FIELDS);
		index = nextIndex;
		if (ability) {
			topAbilities.push(ability);
		}
	}

	if (Object.keys(abilityMods).length) {
		creature.abilityMods = abilityMods;
	}

	if (topAbilities.length) {
		creature.abilities = creature.abilities ?? {};
		creature.abilities.top = topAbilities;
	}
}

function parseDefenseBlock(block, creature) {
	const lines = toLines(block);
	const defenses = creature.defenses ?? {};
	const savingThrows = defenses.savingThrows ?? {};
	const midAbilities = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		const field = parseFieldLine(line);
		if (!field) {
			continue;
		}

		const label = normalizeFieldLabel(field.label);

		if (label === "ac") {
			const value = parseSignedNumber(field.inlineContent);
			if (value !== null) {
				defenses.ac = { std: value };
			}
			continue;
		}

		if (["fort", "ref", "will"].includes(label)) {
			const value = parseSignedNumber(field.inlineContent);
			if (value !== null) {
				savingThrows[label] = { std: value };
			}
			continue;
		}

		if (label === "hp") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_DEFENSE_FIELDS);
			index = nextIndex;
			const hpEntry = parseHpEntry(content);
			if (hpEntry) {
				defenses.hp = [hpEntry];
			}
			continue;
		}

		if (label === "immunities") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_DEFENSE_FIELDS);
			index = nextIndex;
			const immunities = parseSimpleList(content);
			if (immunities.length) {
				defenses.immunities = immunities;
			}
			continue;
		}

		if (label === "resistances") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_DEFENSE_FIELDS);
			index = nextIndex;
			const resistances = parseAmountList(content);
			if (resistances.length) {
				defenses.resistances = resistances;
			}
			continue;
		}

		if (label === "weaknesses") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_DEFENSE_FIELDS);
			index = nextIndex;
			const weaknesses = parseAmountList(content);
			if (weaknesses.length) {
				defenses.weaknesses = weaknesses;
			}
			continue;
		}

		const { ability, nextIndex } = parseAbility(lines, index, RESERVED_DEFENSE_FIELDS);
		index = nextIndex;
		if (ability) {
			midAbilities.push(ability);
		}
	}

	const saveNotes = lines.filter((line) => !parseFieldLine(line) && line.startsWith("+"));
	if (saveNotes.length) {
		savingThrows.abilities = saveNotes.map(cleanInlineText);
	}

	if (Object.keys(savingThrows).length) {
		defenses.savingThrows = savingThrows;
	}

	if (Object.keys(defenses).length) {
		creature.defenses = defenses;
	}

	if (midAbilities.length) {
		creature.abilities = creature.abilities ?? {};
		creature.abilities.mid = midAbilities;
	}
}

function parseOffenseBlock(block, creature) {
	const lines = toLines(block);
	const attacks = [];
	const spellcasting = [];
	const rituals = [];
	const botAbilities = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		const field = parseFieldLine(line);
		if (!field) {
			continue;
		}

		const label = normalizeFieldLabel(field.label);

		if (label === "speed") {
			const { content, nextIndex } = collectFieldContent(lines, index, field.inlineContent, RESERVED_OFFENSE_FIELDS, true);
			index = nextIndex;
			const speed = parseSpeed(content);
			if (Object.keys(speed).length) {
				creature.speed = speed;
			}
			continue;
		}

		if (label === "melee" || label === "ranged") {
			const parsed = parseAttack(lines, index, field.label);
			index = parsed.nextIndex;
			if (parsed.attack) {
				attacks.push(parsed.attack);
			}
			continue;
		}

		if (isSpellcastingHeading(field.label)) {
			const parsed = parseSpellcastingBlock(lines, index, field);
			index = parsed.nextIndex;
			if (parsed.entry) {
				spellcasting.push(parsed.entry);
			}
			continue;
		}

		if (isRitualHeading(field.label)) {
			const parsed = parseRitualBlock(lines, index, field);
			index = parsed.nextIndex;
			if (parsed.entry) {
				rituals.push(parsed.entry);
			}
			continue;
		}

		const { ability, nextIndex } = parseAbility(lines, index, RESERVED_OFFENSE_FIELDS);
		index = nextIndex;
		if (ability) {
			botAbilities.push(ability);
		}
	}

	if (attacks.length) {
		creature.attacks = attacks;
	}
	if (spellcasting.length) {
		creature.spellcasting = spellcasting;
	}
	if (rituals.length) {
		creature.rituals = rituals;
	}
	if (botAbilities.length) {
		creature.abilities = creature.abilities ?? {};
		creature.abilities.bot = botAbilities;
	}
}

function finalizeCreature(creature, document) {
	if (!creature.senses && document.sense) {
		creature.senses = parseSenseList(document.sense);
	}

	if (!creature.languages && Array.isArray(document.language) && document.language.length) {
		creature.languages = {
			languages: document.language.map((value) => normalizeName(value)),
		};
	}

	if (creature.abilities) {
		creature.abilities = removeEmptyObjectValues(creature.abilities);
		if (!Object.keys(creature.abilities).length) {
			delete creature.abilities;
		}
	}

	if (creature.defenses) {
		creature.defenses = removeEmptyObjectValues(creature.defenses);
	}
}

function parseAbility(lines, startIndex, reservedLabels) {
	const line = lines[startIndex];
	const field = parseFieldLine(line);
	if (!field) {
		return { ability: null, nextIndex: startIndex };
	}

	if (reservedLabels.has(normalizeFieldLabel(field.label))) {
		return { ability: null, nextIndex: startIndex };
	}

	const { content, nextIndex } = collectFieldContent(lines, startIndex, field.inlineContent, reservedLabels, true);
	let text = content.trim();
	const ability = { name: cleanInlineText(field.label) };

	const activityData = extractActivity(text);
	if (activityData.activity) {
		ability.activity = activityData.activity;
		text = activityData.text;
	}

	const traitData = extractTraitList(text);
	if (traitData.traits.length) {
		ability.traits = traitData.traits;
		text = traitData.text;
	}

	const metadata = extractInlineAbilityFields(text);
	text = metadata.text;

	if (metadata.trigger) {
		ability.trigger = metadata.trigger;
	}
	if (metadata.requirements) {
		ability.requirements = metadata.requirements;
	}
	if (metadata.frequency) {
		ability.frequency = metadata.frequency;
	}
	if (metadata.affliction) {
		return {
			ability: removeUndefined({
				type: "affliction",
				name: ability.name,
				traits: ability.traits,
				note: metadata.affliction.note,
				DC: metadata.affliction.DC,
				savingThrow: metadata.affliction.savingThrow,
				stages: metadata.affliction.stages,
			}),
			nextIndex,
		};
	}

	const entries = [];
	if (text) {
		entries.push(cleanParagraph(text));
	}
	if (metadata.successDegree) {
		entries.push({
			type: "successDegree",
			entries: metadata.successDegree,
		});
	}

	if (entries.length) {
		ability.entries = entries;
	}

	return { ability: entries.length ? removeUndefined(ability) : null, nextIndex };
}

function extractInlineAbilityFields(text) {
	let working = text;
	const trigger = extractMarkedField("Trigger", working);
	if (trigger) {
		working = trigger.text;
	}
	const requirements = extractMarkedField("Requirements", working);
	if (requirements) {
		working = requirements.text;
	}
	const frequency = extractMarkedField("Frequency", working);
	if (frequency) {
		working = frequency.text;
	}
	const effect = extractMarkedField("Effect", working);
	if (effect) {
		working = effect.value;
	}
	const affliction = parseAfflictionFields(working);
	if (affliction) {
		return {
			text: "",
			trigger: trigger?.value,
			requirements: requirements?.value,
			frequency: frequency ? parseFrequencyValue(frequency.value) : undefined,
			affliction,
		};
	}
	const successDegree = parseSuccessDegreeText(working);
	return {
		text: successDegree ? successDegree.text.trim() : working.trim(),
		trigger: trigger?.value,
		requirements: requirements?.value,
		frequency: frequency ? parseFrequencyValue(frequency.value) : undefined,
		successDegree: successDegree?.entries,
	};
}

function parseAfflictionFields(text) {
	const savingThrow = extractMarkedField("Saving Throw", text);
	if (!savingThrow || !/\*\*Stage\s+\d+\*\*/i.test(savingThrow.text)) {
		return null;
	}

	let remaining = savingThrow.text;
	const stages = [];
	const stageRegex = /\*\*Stage\s+(\d+)\*\*\s*([\s\S]*?)(?=(?:;\s*\*\*Stage\s+\d+\*\*|$))/gi;
	for (const match of remaining.matchAll(stageRegex)) {
		const entryText = cleanInlineText(match[2]);
		const durationMatch = entryText.match(/\(([^()]+)\)\s*$/);
		stages.push(removeUndefined({
			stage: Number(match[1]),
			entry: durationMatch ? cleanInlineText(entryText.slice(0, durationMatch.index).trim()) : entryText,
			duration: durationMatch ? cleanInlineText(durationMatch[1]) : undefined,
		}));
	}

	remaining = remaining.replace(stageRegex, "").trim().replace(/^;+\s*/, "");
	const saveMatch = cleanInlineText(savingThrow.value).match(/([A-Za-z]+)\s+DC\s+(\d+)/i);

	return {
		savingThrow: saveMatch ? cleanInlineText(saveMatch[1]) : cleanInlineText(savingThrow.value),
		DC: saveMatch ? Number(saveMatch[2]) : undefined,
		stages,
		note: remaining ? cleanParagraph(remaining) : undefined,
	};
}

function parseSuccessDegreeText(text) {
	const labels = ["Critical Success", "Success", "Failure", "Critical Failure"];
	if (!labels.some((label) => text.includes(`**${label}**`))) {
		return null;
	}

	const entries = {};
	let remaining = text;
	for (const label of labels) {
		const regex = new RegExp(`\\*\\*${escapeRegExp(label)}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\s*\\*\\*(?:Critical Success|Success|Failure|Critical Failure)\\*\\*|$))`, "i");
		const match = remaining.match(regex);
		if (!match) {
			continue;
		}
		entries[label] = cleanParagraph(match[1]);
		remaining = remaining.replace(match[0], "").trim();
	}
	return { text: remaining, entries };
}

function parseAttack(lines, startIndex, rangeLabel) {
	let index = startIndex + 1;
	let activity = null;
	if (index < lines.length && lines[index].startsWith("[[ACTION:")) {
		activity = parseActivityMarker(lines[index]);
		index += 1;
	}

	const attackLine = lines[index] ?? "";
	index += 1;

	let damageLine = "";
	const damageField = parseFieldLine(lines[index] ?? "");
	if (damageField && normalizeFieldLabel(damageField.label) === "damage") {
		damageLine = damageField.inlineContent;
		index += 1;
	}

	return {
		attack: buildAttack(rangeLabel, attackLine, damageLine, activity),
		nextIndex: index - 1,
	};
}

function buildAttack(rangeLabel, attackLine, damageLine, activity) {
	const cleanedAttackLine = cleanInlineText(attackLine);
	const match = cleanedAttackLine.match(/^(.*?)\s+([+-]?\d+)(?:\s+\((.*)\))?,?$/);
	if (!match) {
		return null;
	}

	const damage = cleanInlineText(damageLine);
	const damageParts = parseDamageTypes(damage);
	return removeUndefined({
		range: cleanInlineText(rangeLabel),
		name: normalizeName(match[1]),
		attack: Number(match[2]),
		activity,
		traits: match[3] ? parseTraitList(match[3]) : undefined,
		damage: damage ? annotateDamageText(damage) : undefined,
		types: damageParts.types.length ? damageParts.types : undefined,
		effects: damageParts.effects.length ? damageParts.effects : undefined,
	});
}

function parseSpellcastingBlock(lines, startIndex, field) {
	const heading = cleanInlineText(field.label);
	const rest = cleanInlineText(field.inlineContent);
	const tradition = normalizeName(heading.split(/\s+/)[0]);
	const typeMatch = heading.match(/\b(Innate|Prepared|Spontaneous|Focus)\b/i);
	const attackMatch = rest.match(/attack\s*\+(\d+)/i);
	const dcMatch = rest.match(/\bDC\s+(\d+)/i);
	const entry = removeUndefined({
		type: typeMatch ? capitalize(typeMatch[1]) : "Spells",
		tradition,
		DC: dcMatch ? Number(dcMatch[1]) : undefined,
		attack: attackMatch ? Number(attackMatch[1]) : undefined,
		entry: {},
	});

	let index = startIndex + 1;
	let currentKey = null;
	let currentLevel = null;

	for (; index < lines.length; index += 1) {
		const line = lines[index];
		const nextField = parseFieldLine(line);
		if (nextField && !line.startsWith("- **")) {
			break;
		}

		const levelMatch = line.match(/^- \*\*(.+?)\*\*\s*(.*)$/);
		if (levelMatch) {
			const parsedLevel = parseSpellLevelHeader(levelMatch[1], levelMatch[2]);
			currentKey = parsedLevel.key;
			currentLevel = parsedLevel.level;
			if (!entry.entry[currentKey]) {
				entry.entry[currentKey] = {};
			}
			if (currentLevel !== undefined) {
				entry.entry[currentKey].level = currentLevel;
			}
			continue;
		}

		if (!currentKey) {
			continue;
		}

		const spells = parseSpellListLine(line);
		if (!spells.length) {
			continue;
		}

		entry.entry[currentKey].spells = [
			...(entry.entry[currentKey].spells ?? []),
			...spells,
		];
	}

	return {
		entry: Object.keys(entry.entry).length ? entry : null,
		nextIndex: index - 1,
	};
}

function parseRitualBlock(lines, startIndex, field) {
	const tradition = normalizeName(cleanInlineText(field.label).replace(/\s+rituals$/i, ""));
	const dcMatch = cleanInlineText(field.inlineContent).match(/\bDC\s+(\d+)/i);
	const entry = removeUndefined({
		tradition,
		DC: dcMatch ? Number(dcMatch[1]) : undefined,
		rituals: [],
	});

	let index = startIndex + 1;
	for (; index < lines.length; index += 1) {
		const line = lines[index];
		const nextField = parseFieldLine(line);
		if (nextField && !line.startsWith("- **")) {
			break;
		}
		if (line.startsWith("- **")) {
			continue;
		}
		entry.rituals.push(...parseSpellListLine(line).map((ritual) => removeUndefined({
			name: ritual.name,
			amount: ritual.amount,
			notes: ritual.notes,
		})));
	}

	return {
		entry: entry.rituals.length ? entry : null,
		nextIndex: index - 1,
	};
}

function parseSpellLevelHeader(levelLabel) {
	const cleaned = cleanInlineText(levelLabel);
	const cantripMatch = cleaned.match(/cantrips?\s*\((\d+)(?:st|nd|rd|th)\)/i);
	if (cantripMatch) {
		return { key: "0", level: Number(cantripMatch[1]) };
	}
	const ordinalMatch = cleaned.match(/(\d+)(?:st|nd|rd|th)/i);
	if (ordinalMatch) {
		return { key: ordinalMatch[1] };
	}
	return { key: cleaned.toLowerCase(), level: undefined };
}

function parseSpellListLine(line) {
	const cleaned = cleanInlineText(line);
	return splitOutsideParentheses(cleaned, ",")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const notes = [...part.matchAll(/\(([^()]+)\)/g)].map((match) => cleanInlineText(match[1]));
			const baseName = normalizeName(part.replace(/\([^()]+\)/g, "").trim());
			const spell = { name: baseName };
			for (const note of notes) {
				const amountMatch = note.match(/^x(\d+)$/i);
				if (amountMatch) {
					spell.amount = Number(amountMatch[1]);
				} else if (/^at will$/i.test(note)) {
					spell.amount = "at will";
				} else {
					spell.notes = [...(spell.notes ?? []), note];
				}
			}
			return spell;
		});
}

function parsePerception(content) {
	const parts = content.split(";").map((part) => cleanInlineText(part)).filter(Boolean);
	const perception = {};
	const senses = [];
	const base = parseSignedNumber(parts[0] ?? "");
	if (base !== null) {
		perception.std = base;
	}
	for (const part of parts.slice(1)) {
		const extraMatch = part.match(/^\(\+?(\d+)\s+to\s+(.+)\)$/i);
		if (extraMatch) {
			perception[`to ${cleanInlineText(extraMatch[2]).toLowerCase()}`] = Number(extraMatch[1]);
		} else {
			senses.push(...parseSenseList(part));
		}
	}
	return { perception: Object.keys(perception).length ? perception : undefined, senses };
}

function parseSenseList(content) {
	return splitOutsideParentheses(cleanInlineText(content), ",")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const rangeMatch = part.match(/^(.+?)\s+(\d+)\s+feet$/i);
			return rangeMatch
				? { name: normalizeName(rangeMatch[1]), range: Number(rangeMatch[2]) }
				: { name: normalizeName(part) };
		});
}

function parseLanguages(content) {
	const [languageText, abilityText] = splitOnce(cleanInlineText(content), ";");
	const dashAbilityMatch = languageText.match(/^\s*-\s*(\(.+\))\s*$/);
	if (dashAbilityMatch && !abilityText.trim()) {
		return { abilities: [cleanInlineText(dashAbilityMatch[1])] };
	}
	const languages = splitOutsideParentheses(languageText, ",")
		.map((value) => normalizeName(value))
		.filter((value) => value && value !== "-");
	const abilities = abilityText
		? splitOutsideParentheses(abilityText, ",").map((value) => normalizeLanguageAbility(value)).filter(Boolean)
		: [];
	return languages.length || abilities.length
		? removeUndefined({ languages: languages.length ? languages : undefined, abilities: abilities.length ? abilities : undefined })
		: undefined;
}

function parseSkills(content) {
	const skills = {};
	for (const part of splitOutsideParentheses(cleanInlineText(content), ",")) {
		const match = part.trim().match(/^(.+?)\s+([+-]?\d+)(?:\s+\((.+)\))?$/);
		if (!match) {
			continue;
		}
		const skillName = normalizeName(match[1]);
		skills[skillName] = { std: Number(match[2]) };
		if (SKILL_FALLBACK_NOTES[skillName]) {
			skills[skillName].note = SKILL_FALLBACK_NOTES[skillName];
		}
		if (match[3]) {
			for (const detail of splitOutsideParentheses(match[3], ",")) {
				const detailMatch = detail.trim().match(/^\+?(\d+)\s+(.+)$/);
				if (detailMatch) {
					skills[skillName][normalizeName(detailMatch[2])] = Number(detailMatch[1]);
				}
			}
		}
	}
	return skills;
}

function parseItemList(content) {
	return splitOutsideParentheses(cleanInlineText(content), ",").map((value) => normalizeName(value)).filter(Boolean);
}

function parseHpEntry(content) {
	const cleaned = cleanInlineText(content);
	const hpMatch = cleaned.match(/(\d+)/);
	if (!hpMatch) {
		return null;
	}
	const remainder = cleaned.slice(hpMatch.index + hpMatch[0].length).replace(/^[\s,;]+/, "").trim();
	return removeUndefined({
		hp: Number(hpMatch[1]),
		abilities: remainder ? [cleanParagraph(remainder)] : undefined,
	});
}

function parseSimpleList(content) {
	return splitOutsideParentheses(cleanInlineText(content), ",").map((value) => normalizeName(value)).filter(Boolean);
}

function parseAmountList(content) {
	return splitOutsideParentheses(cleanInlineText(content), ",")
		.map((value) => value.trim())
		.filter(Boolean)
		.map((value) => {
			const match = value.match(/^(.+?)\s+(\d+)(?:\s*\((.+)\))?$/);
			return match
				? removeUndefined({
					name: normalizeName(match[1]),
					amount: Number(match[2]),
					note: match[3] ? cleanParagraph(match[3]).toLowerCase() : undefined,
				})
				: { name: normalizeName(value) };
		});
}

function parseSpeed(content) {
	const speed = {};
	for (const part of splitOutsideParentheses(cleanInlineText(content), ",")) {
		const match = part.trim().match(/^(?:(\w+)\s+)?(\d+)\s+feet$/i);
		if (match) {
			speed[match[1] ? normalizeName(match[1]) : "walk"] = Number(match[2]);
		}
	}
	return speed;
}

function parseFieldLine(line) {
	const match = line.match(/^\*\*([^*]+)\*\*\s*(.*)$/);
	return match
		? {
			label: cleanInlineText(match[1]),
			inlineContent: cleanInlineText(match[2]),
		}
		: null;
}

function collectFieldContent(lines, startIndex, initialContent, reservedLabels, stopOnSpellLevel = false) {
	const parts = [];
	if (initialContent) {
		parts.push(initialContent);
	}

	let index = startIndex + 1;
	for (; index < lines.length; index += 1) {
		const line = lines[index];
		if (stopOnSpellLevel && line.startsWith("- **")) {
			break;
		}

		const nextField = parseFieldLine(line);
		if (nextField) {
			break;
		}

		parts.push(line);
	}

	return {
		content: parts.join(" ").trim(),
		nextIndex: index - 1,
	};
}

function toLines(block) {
	return block.split("\n").map((line) => line.trim()).filter(Boolean);
}

function parseActivityMarker(line) {
	const match = line.match(/^\[\[ACTION:([^\]]+)\]\]$/);
	return match ? activityFromString(match[1]) : null;
}

function extractActivity(text) {
	const match = text.match(/^\[\[ACTION:([^\]]+)\]\]\s*(.*)$/);
	return match ? { activity: activityFromString(match[1]), text: match[2] } : { activity: null, text };
}

function activityFromString(value) {
	const cleaned = cleanInlineText(value).toLowerCase();
	if (cleaned.includes("reaction")) {
		return { number: 1, unit: "reaction" };
	}
	if (cleaned.includes("free")) {
		return { number: 1, unit: "free" };
	}
	if (cleaned.includes("three")) {
		return { number: 3, unit: "action" };
	}
	if (cleaned.includes("two")) {
		return { number: 2, unit: "action" };
	}
	return { number: 1, unit: "action" };
}

function extractTraitList(text) {
	const match = text.match(/^\(([^()]+)\)\s*(.*)$/);
	return match ? { traits: parseTraitList(match[1]), text: match[2] } : { traits: [], text };
}

function parseTraitList(value) {
	return splitOutsideParentheses(value, ",").map((trait) => normalizeParameterizedTrait(normalizeTrait(trait))).filter(Boolean);
}

function extractMarkedField(label, text) {
	const regex = new RegExp(`\\*\\*${escapeRegExp(label)}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\s*\\*\\*(?:Trigger|Requirements|Frequency|Effect|Saving Throw|Stage \\d+|Critical Success|Success|Failure|Critical Failure)\\*\\*|$))`, "i");
	const match = text.match(regex);
	return match ? { value: cleanParagraph(match[1]), text: text.replace(match[0], "").trim() } : null;
}

function isSpellcastingHeading(label) {
	return /\bSpells\b/i.test(label);
}

function isRitualHeading(label) {
	return /\bRituals\b/i.test(label);
}

function parseFrequencyValue(value) {
	const cleaned = cleanInlineText(value);
	const onceMatch = cleaned.match(/^once per (\w+)$/i);
	if (onceMatch) {
		return { number: 1, unit: onceMatch[1].toLowerCase() };
	}
	const fractionMatch = cleaned.match(/^(\d+)\/(\w+)$/i);
	if (fractionMatch) {
		return { number: Number(fractionMatch[1]), unit: fractionMatch[2].toLowerCase() };
	}
	return { special: cleaned };
}

function parseDamageTypes(text) {
	const types = new Set();
	const effects = [];
	const cleaned = cleanInlineText(text);

	for (const match of cleaned.matchAll(/(\d+d\d+(?:[+-]\d+)?)\s+([a-z ]+?)(?=(?:\s+plus|\s+and|,|$))/gi)) {
		const typeName = normalizeName(match[2]);
		if (DAMAGE_TYPES.has(typeName)) {
			types.add(typeName === "negative energy" ? "negative" : typeName === "positive energy" ? "positive" : typeName);
		}
	}

	const tail = cleaned.match(/(?:plus|and)\s+(.+)$/i);
	if (tail) {
		for (const part of splitOutsideParentheses(tail[1], ",")) {
			const normalized = normalizeName(part);
			if (!normalized || /\d+d\d+/i.test(normalized) || DAMAGE_TYPES.has(normalized)) {
				continue;
			}
			effects.push(cleanInlineText(part));
		}
	}

	return { types: [...types], effects };
}

function annotateDamageText(text) {
	return cleanInlineText(text).replace(/\b(\d+d\d+(?:[+-]\d+)?)\b/g, "{@damage $1}");
}

function convertAonLink(label, url) {
	const cleanLabel = cleanInlineText(label);
	if (/^\/Actions\.aspx\?ID=\d+/i.test(url)) {
		return `{@action ${cleanLabel}}`;
	}
	if (/^\/Conditions\.aspx\?ID=\d+/i.test(url)) {
		return `{@condition ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Traits\.aspx\?ID=\d+/i.test(url)) {
		return `{@trait ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Skills\.aspx\?ID=\d+/i.test(url)) {
		return `{@skill ${cleanLabel}}`;
	}
	if (/^\/Spells\.aspx\?ID=\d+/i.test(url)) {
		return `{@spell ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Equipment\.aspx\?ID=\d+/i.test(url) || /^\/Items\.aspx\?ID=\d+/i.test(url)) {
		return `{@item ${normalizeName(cleanLabel)}}`;
	}
	return cleanLabel;
}

function replaceAonLinks(value) {
	return fixMojibake(value ?? "").replace(/\[([^\]]+)\]\((\/[^)]+)\)/g, (_, label, url) => convertAonLink(label, url));
}

function normalizeLanguageAbility(value) {
	const spellLinkMatch = value.match(/\[([^\]]+)\]\(\/Spells\.aspx\?ID=\d+\)/i);
	return spellLinkMatch ? `{@spell ${normalizeName(spellLinkMatch[1])}}` : normalizeName(value);
}

function normalizeFieldLabel(label) {
	return cleanInlineText(label).toLowerCase();
}

function normalizeTrait(value) {
	return normalizeName(value).toLowerCase();
}

function normalizeParameterizedTrait(value) {
	for (const prefix of PARAMETERIZED_TRAITS) {
		if (value === prefix) {
			return value;
		}
		if (value.startsWith(`${prefix} `)) {
			return `${prefix} <${value.slice(prefix.length + 1)}>`;
		}
	}
	return value;
}

function normalizeName(value) {
	return cleanInlineText(value).replace(/^_+|_+$/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function cleanParagraph(value) {
	let text = replaceAonLinks(value);
	text = text.replace(/[_`]/g, "");
	text = text.replace(/\s+/g, " ");
	return text.trim();
}

function cleanInlineText(value) {
	let text = fixMojibake(value ?? "");
	text = text.replace(/\[([^\]]+)\]\((\/[^)]+)\)/g, "$1");
	text = text.replace(/[_`]/g, "");
	text = text.replace(/\s+/g, " ");
	return text.trim();
}

function fixMojibake(value) {
	let text = value;
	for (const [from, to] of MOJIBAKE_REPLACEMENTS) {
		text = text.replaceAll(from, to);
	}
	text = text
		.replaceAll("\u00e2\u20ac\u2122", "'")
		.replaceAll("\u00e2\u20ac\u02dc", "'")
		.replaceAll("\u00e2\u20ac\u0153", '"')
		.replaceAll("\u00e2\u20ac\u009d", '"')
		.replaceAll("\u00e2\u20ac\u201c", "-")
		.replaceAll("\u00e2\u20ac\u201d", "-")
		.replaceAll("\u00e2\u20ac\u00a6", "...");
	return text;
}

function splitOutsideParentheses(value, separator) {
	const parts = [];
	let buffer = "";
	let depth = 0;
	for (const character of value) {
		if (character === "(") {
			depth += 1;
		} else if (character === ")" && depth > 0) {
			depth -= 1;
		}
		if (character === separator && depth === 0) {
			parts.push(buffer);
			buffer = "";
			continue;
		}
		buffer += character;
	}
	if (buffer) {
		parts.push(buffer);
	}
	return parts;
}

function splitOnce(value, separator) {
	const index = value.indexOf(separator);
	return index === -1 ? [value, ""] : [value.slice(0, index), value.slice(index + separator.length)];
}

function extractSubtitle(name) {
	const cleaned = cleanSourceDisplayName(name);
	const parts = cleaned.split(":");
	if (parts.length > 1) {
		return parts.slice(1).join(":").trim();
	}
	const issueTitleMatch = cleaned.match(/#\s*\d+\s*:?\s*(.+)$/);
	return issueTitleMatch ? issueTitleMatch[1].trim() : null;
}

function normalizeSourceName(name) {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function normalizeSourceCompactName(name) {
	return cleanSourceDisplayName(name).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function cleanSourceDisplayName(name) {
	return fixMojibake(name ?? "").replace(/\s+/g, " ").trim();
}

function stripLeadingArticle(value) {
	return value.replace(/^(?:the|a|an)\s+/i, "").trim();
}

function stripSourceParentheticalSuffixes(value) {
	return value.replace(/\s*\((?:hardcover|remastered|deluxe adventure)\)\s*$/i, "").trim();
}

function getSourceMatchKeys(name) {
	const candidates = new Set();
	const cleaned = cleanSourceDisplayName(name);
	const base = stripSourceParentheticalSuffixes(cleaned);
	const subtitle = extractSubtitle(base);
	const add = (value) => {
		if (!value) {
			return;
		}
		candidates.add(normalizeSourceName(value));
		candidates.add(normalizeSourceCompactName(value));
	};

	add(cleaned);
	add(base);
	add(stripLeadingArticle(base));
	add(base.replace(/^Pathfinder Adventure Path\s*/i, ""));
	add(base.replace(/^Pathfinder\s*/i, ""));

	if (/^Lost Omens:\s*/i.test(base)) {
		const rest = base.replace(/^Lost Omens:\s*/i, "");
		add(rest);
		add(stripLeadingArticle(rest));
	}

	if (subtitle) {
		add(subtitle);
		add(stripLeadingArticle(subtitle));
	}

	return candidates;
}

function registerSourceAliases(aliasToCode, sourceName, sourceCode) {
	for (const key of getSourceMatchKeys(sourceName)) {
		if (!key) {
			continue;
		}
		const current = aliasToCode.get(key);
		if (current === undefined) {
			aliasToCode.set(key, sourceCode);
		} else if (current !== sourceCode) {
			aliasToCode.set(key, null);
		}
	}
}

function generateSourceCode(sourceName, usedCodes) {
	const compactName = normalizeSourceCompactName(sourceName);
	if (GENERATED_SOURCE_CODE_OVERRIDES.has(compactName)) {
		return ensureUniqueSourceCode(GENERATED_SOURCE_CODE_OVERRIDES.get(compactName), usedCodes);
	}

	const issueMatch = sourceName.match(/#\s*(\d+)/);
	if (issueMatch) {
		return ensureUniqueSourceCode(`AP${issueMatch[1]}`, usedCodes);
	}

	const words = cleanSourceDisplayName(sourceName)
		.replace(/['’]/g, "")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.filter((word) => !["pathfinder", "adventure", "adventures", "adventurepath", "lost", "omens", "the", "of", "and", "a", "an", "for", "deluxe", "hardcover", "remastered"].includes(word.toLowerCase()));

	const baseCode = words.length <= 1
		? words[0]?.slice(0, 4).toUpperCase() ?? "AON"
		: words.slice(0, 4).map((word) => (/^\d+$/.test(word) ? word : word[0].toUpperCase())).join("");
	return ensureUniqueSourceCode(baseCode, usedCodes);
}

function ensureUniqueSourceCode(baseCode, usedCodes) {
	let code = baseCode;
	let index = 2;
	while (usedCodes.has(code)) {
		code = `${baseCode}${index}`;
		index += 1;
	}
	usedCodes.add(code);
	return code;
}

function parseSignedNumber(value) {
	const match = cleanInlineText(value).match(/[+-]?\d+/);
	return match ? Number(match[0]) : null;
}

function removeUndefined(value) {
	return Object.fromEntries(Object.entries(value).filter(([, entryValue]) => entryValue !== undefined && entryValue !== null));
}

function removeEmptyObjectValues(value) {
	return Object.fromEntries(Object.entries(value).filter(([, entryValue]) => {
		if (entryValue === undefined || entryValue === null) {
			return false;
		}
		if (Array.isArray(entryValue)) {
			return entryValue.length > 0;
		}
		if (typeof entryValue === "object") {
			return Object.keys(entryValue).length > 0;
		}
		return true;
	}));
}

function writeBestiaryOutput({ creatures, outDir, total, sourceRows = [], generatedSourceRows = [], parseFailures = [] }) {
	const bestiaryDir = path.join(outDir, "bestiary");
	mkdirSync(bestiaryDir, { recursive: true });
	for (const fileName of readdirSync(bestiaryDir)) {
		if (/^creatures-.*\.json$/i.test(fileName)) {
			unlinkSync(path.join(bestiaryDir, fileName));
		}
	}

	const grouped = new Map();
	for (const creature of creatures) {
		if (!grouped.has(creature.source)) {
			grouped.set(creature.source, []);
		}
		grouped.get(creature.source).push(creature);
	}

	const sourceCodes = [...grouped.keys()].sort(compareSourceCode);
	const index = {};
	for (const sourceCode of sourceCodes) {
		const fileName = `creatures-${sourceCode.toLowerCase()}.json`;
		index[sourceCode] = fileName;
		writeJsonFile(path.join(bestiaryDir, fileName), {
			creature: grouped.get(sourceCode),
		});
	}

	writeJsonFile(path.join(bestiaryDir, "index.json"), index);
	writeJsonFile(path.join(outDir, "sources.json"), {
		source: sourceRows,
	});
	writeJsonFile(path.join(outDir, "meta.json"), {
		generatedAt: new Date().toISOString(),
		origin: {
			site: AON_SITE_ORIGIN,
			searchEndpoint: AON_SEARCH_URL,
		},
		contentType: "bestiary",
		totalAvailableEntries: total,
		exportedEntries: creatures.length,
		exportedSources: sourceCodes.length,
		skippedEntries: total - creatures.length,
		generatedSources: generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: sourceCodes.length + 3,
		recordCount: creatures.length,
		outputDir: bestiaryDir,
	};
}

function compareSourceCode(left, right) {
	return left.localeCompare(right, "en", {
		numeric: true,
		sensitivity: "base",
	});
}

function writeJsonFile(filePath, data) {
	writeFileSync(filePath, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

function parsePositiveInteger(value, optionName, fallback) {
	if (value === undefined) {
		return fallback;
	}
	const parsedValue = Number.parseInt(value, 10);
	if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
		throw new Error(`Invalid value for ${optionName}: ${value}`);
	}
	return parsedValue;
}

function parseArgs(args) {
	const positionals = [];
	const options = {};
	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		if (!token.startsWith("--")) {
			positionals.push(token);
			continue;
		}
		const optionName = token.slice(2);
		const optionValue = args[index + 1];
		if (!optionValue || optionValue.startsWith("--")) {
			printUsage(`Missing value for --${optionName}`);
			process.exit(1);
		}
		options[optionName] = optionValue;
		index += 1;
	}
	return { positionals, options };
}

function printUsage(errorMessage) {
	if (errorMessage) {
		console.error(errorMessage);
		console.error("");
	}
	console.error("Usage: node scripts/export-aon-data.mjs bestiary [--out <path>] [--pageSize <n>] [--limit <n>] [--sources <code,code>]");
}

function capitalize(value) {
	return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
