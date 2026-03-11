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
	normalizeName,
	parseBodyEntries,
	parsePositiveInteger,
	parseSourceInfo,
	parseTitleBlocks,
	preprocessMarkdown,
	removeUndefined,
	replaceAonLinks,
	stripContainerTags,
	toKebabCase,
	unique,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";

const CLASSES_QUERY = "category:class AND url:/\\/Classes.aspx.*/";
const PROFICIENCY_MAP = new Map([
	["untrained", "U"],
	["trained", "T"],
	["expert", "E"],
	["master", "M"],
	["legendary", "L"],
]);
const GENERIC_CLASS_FEATURE_NAMES = new Set([
	"ancestry and background",
	"initial proficiencies",
	"skill feats",
	"skill feat",
	"general feats",
	"general feat",
	"skill increases",
	"skill increase",
	"ability boosts",
	"ability boost",
	"weapon specialization",
	"greater weapon specialization",
	"evasion",
	"improved evasion",
	"juggernaut",
	"resolve",
	"alertness",
	"incredible senses",
	"vigilant senses",
]);
const SUBCLASS_FEATURE_KEYWORDS = [
	"arcane school",
	"arcane thesis",
	"bloodline",
	"cause",
	"conscious mind",
	"deity",
	"doctrine",
	"druidic order",
	"eidolon",
	"gate",
	"hybrid study",
	"innovation",
	"instinct",
	"methodology",
	"muse",
	"mystery",
	"order",
	"patron",
	"racket",
	"research field",
	"style",
	"subconscious mind",
	"thesis",
	"way",
];
const SKILL_NAMES = [
	"Acrobatics",
	"Arcana",
	"Athletics",
	"Crafting",
	"Deception",
	"Diplomacy",
	"Intimidation",
	"Lore",
	"Medicine",
	"Nature",
	"Occultism",
	"Performance",
	"Religion",
	"Society",
	"Stealth",
	"Survival",
	"Thievery",
];

export async function runClassExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const { documents: classDocuments, total } = await fetchAllDocuments({
		query: CLASSES_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const classRecords = [];
	for (const document of classDocuments) {
		const normalized = await normalizeClassDocument(document, sourceRegistry, pageSize, parseFailures);
		if (normalized) {
			classRecords.push(normalized);
		}
	}

	const result = writeClassOutput({
		classRecords,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(
		`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN class entries to ${result.outputDir}`,
	);
}

async function normalizeClassDocument(document, sourceRegistry, pageSize, parseFailures) {
	try {
		const sourceInfo = parseSourceInfo(document);
		const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
		const markdown = preprocessMarkdown(document.markdown ?? "");
		const parsedFeatures = parseClassFeaturesSection(markdown, document.name, sourceInfo.page);
		const subclassDocs = await fetchSubclassDocuments({
			className: document.name,
			markdown,
			featureRows: parsedFeatures.featureRows,
			pageSize,
		});
		return parseClassDocument(document, sourceCode, sourceInfo.page, subclassDocs, sourceRegistry, {
			markdown,
			...parsedFeatures,
		});
	} catch (error) {
		parseFailures.push({
			name: document.name,
			sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
			url: document.url ?? null,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

function parseClassDocument(document, sourceCode, page, subclassDocs, sourceRegistry, parsed = {}) {
	const markdown = parsed.markdown ?? preprocessMarkdown(document.markdown ?? "");
	const flavor = extractClassFlavor(markdown, document.summary);
	const fluff = extractClassFluff(markdown, page);
	const {
		advancement,
		featureRows,
		featureBlocks,
		classFeaturesIntro,
	} = parsed.featureRows ? parsed : parseClassFeaturesSection(markdown, document.name, page);
	const subclassData = parseClassSubclasses({
		className: document.name,
		classSourceCode: sourceCode,
		subclassDocs,
		featureRows,
		featureBlocks,
		sourceRegistry,
	});
	const subclassFeatureRefs = new Set(subclassData.subclasses.flatMap((subclass) => subclass.subclassFeatures ?? []).map((value) => {
		const parts = value.split("|");
		return `${normalizeName(parts[0])}|${parts.at(-1)}`;
	}));
	const classEntry = removeUndefined({
		name: document.name,
		source: sourceCode,
		page,
		keyAbility: cleanInlineText(document.attribute?.[0] ?? ""),
		hp: typeof document.hp === "number" ? document.hp : undefined,
		initialProficiencies: parseInitialProficiencies(document, document.name),
		advancement,
		classFeatures: featureRows.map((row) => {
			const ref = buildClassFeatureRef(row.name, document.name, sourceCode, row.level);
			return subclassFeatureRefs.has(`${normalizeName(row.name)}|${row.level}`)
				? { classFeature: ref, gainSubclassFeature: true }
				: ref;
		}),
		subclasses: subclassData.subclasses.length ? subclassData.subclasses : undefined,
		classFeaturesIntro: classFeaturesIntro.length ? classFeaturesIntro : undefined,
		flavor: flavor.length ? flavor : undefined,
		fluff: fluff.length ? fluff : undefined,
		rarity: document.rarity && document.rarity !== "common" ? cleanInlineText(document.rarity).toLowerCase() : undefined,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});

	return {
		classEntry,
		classFeatureEntries: buildClassFeatureEntries({
			className: document.name,
			classSourceCode: sourceCode,
			page,
			featureRows,
			featureBlocks,
			subclassFeatureEntries: subclassData.subclassFeatureEntries,
		}),
		subclassFeatureEntries: subclassData.subclassFeatureEntries,
	};
}

async function fetchSubclassDocuments({ className, markdown, featureRows, pageSize }) {
	const docsByUrl = new Map();
	const pageNames = extractSubclassPageNames(markdown);

	for (const pageName of pageNames) {
		addSubclassDocuments(docsByUrl, await querySubclassDocuments(buildSubclassPageQuery(pageName), pageSize));
	}

	for (const featureName of selectSubclassRootFeatures(featureRows, className)) {
		for (const query of buildSubclassTypeQueries(className, featureName)) {
			addSubclassDocuments(docsByUrl, await querySubclassDocuments(query, pageSize));
		}
	}

	return [...docsByUrl.values()];
}

async function querySubclassDocuments(query, pageSize) {
	const { documents } = await fetchAllDocuments({
		query,
		pageSize,
	});
	return documents.filter((document) => document.url?.includes("?ID=") && document.category !== "category-page");
}

function addSubclassDocuments(target, documents) {
	for (const document of documents) {
		const key = document.url ?? `${document.name}|${document.type}|${document.primary_source}`;
		if (!target.has(key)) {
			target.set(key, document);
		}
	}
}

function buildSubclassPageQuery(pageName) {
	return `url:/\\\\/${escapeRegExp(pageName).replace(/\\.aspx$/i, "\\.aspx")}\\?ID=.*/ AND NOT category:\"category-page\"`;
}

function selectSubclassRootFeatures(featureRows, className) {
	const candidates = [];
	for (const row of featureRows) {
		if (row.level > 2) {
			continue;
		}

		const normalizedName = normalizeName(row.name);
		if (!normalizedName || isGenericClassFeatureName(normalizedName, className)) {
			continue;
		}

		if (!SUBCLASS_FEATURE_KEYWORDS.some((keyword) => normalizedName.includes(keyword))) {
			continue;
		}

		candidates.push(cleanInlineText(row.name));
	}

	return unique(candidates);
}

function isGenericClassFeatureName(normalizedName, className) {
	if (GENERIC_CLASS_FEATURE_NAMES.has(normalizedName)) {
		return true;
	}

	if (/^\d+(?:st|nd|rd|th)-level spells?$/.test(normalizedName)) {
		return true;
	}

	if (normalizedName === `${normalizeName(className)} feats` || normalizedName === "class feats") {
		return true;
	}

	return false;
}

function buildSubclassTypeQueries(className, featureName) {
	const classLabel = cleanInlineText(className);
	const exactFeature = cleanInlineText(featureName).replace(/[’']/g, "'");
	const baseFeature = deriveSubclassBaseFeatureName(featureName, className);
	const typeVariants = unique([
		exactFeature,
		exactFeature.replace(/[’']/g, ""),
		`${classLabel} ${baseFeature}`.trim(),
		`${classLabel} ${baseFeature}`.replace(/[’']/g, "").trim(),
		baseFeature,
		baseFeature.replace(/[’']/g, ""),
	]);
	const queries = typeVariants.filter(Boolean).map((value) => `type:\"${escapeQueryValue(value)}\"`);
	const category = deriveSubclassCategory(baseFeature);
	if (category) {
		queries.push(`category:${category}`);
	}
	return unique(queries);
}

function deriveSubclassBaseFeatureName(featureName, className) {
	const classLabel = cleanInlineText(className);
	return cleanInlineText(featureName)
		.replace(new RegExp(`^${escapeRegExp(classLabel)}[’']s\\s+`, "i"), "")
		.replace(new RegExp(`^${escapeRegExp(classLabel)}\\s+`, "i"), "")
		.trim();
}

function deriveSubclassCategory(featureName) {
	const compact = normalizeName(featureName).replace(/[^a-z0-9]+/g, "");
	if (!compact) {
		return "";
	}
	if (compact.endsWith("ies")) {
		return `${compact.slice(0, -3)}y`;
	}
	if (compact.endsWith("s") && !compact.endsWith("ss")) {
		return compact.slice(0, -1);
	}
	return compact;
}

function escapeQueryValue(value) {
	return cleanInlineText(value).replace(/"/g, "\\\"");
}

function normalizeSubclassTypeLabel(value) {
	return cleanInlineText(value)
		.replace(/â€™/g, "'")
		.replace(/’/g, "'")
		.replace(/\b([A-Za-z]+)'S\b/g, "$1's");
}

function extractSubclassPageNames(markdown) {
	return [...new Set([...preprocessMarkdown(markdown).matchAll(/\]\(([A-Za-z]+\.aspx)\)/g)].map((match) => match[1]).filter((value) => !["Feats.aspx", "Skills.aspx", "Actions.aspx", "Spells.aspx", "Rules.aspx", "Domains.aspx"].includes(value)))];
}

function extractClassFlavor(markdown, summary) {
	const italicsMatch = markdown.match(/_([\s\S]*?)_/);
	if (italicsMatch) {
		return [cleanParagraph(italicsMatch[1])];
	}
	const cleanedSummary = cleanParagraph(summary ?? "");
	return cleanedSummary ? [cleanedSummary] : [];
}

function extractClassFluff(markdown, page) {
	const roleplayingMatch = markdown.match(/<title level="2">Roleplaying[\s\S]*?<\/title>([\s\S]*?)<title level="2">Initial Proficiencies<\/title>/i);
	if (!roleplayingMatch) {
		return [];
	}
	return parseTitleBlocks(roleplayingMatch[1])
		.filter((block) => block.level >= 3)
		.map((block) => removeUndefined({
			type: `pf2-h${block.level}`,
			page,
			name: cleanInlineText(block.name),
			entries: parseBodyEntries(block.body),
		}))
		.filter((entry) => entry.entries?.length);
}

function parseClassFeaturesSection(markdown, className, page) {
	const sectionMatch = markdown.match(/<title level="2">Class Features<\/title>([\s\S]*)$/i);
	if (!sectionMatch) {
		return { advancement: {}, featureRows: [], featureBlocks: [], classFeaturesIntro: [] };
	}
	const sectionText = sectionMatch[1];
	const tableMatch = sectionText.match(/([\s\S]*?)<table>([\s\S]*?)<\/table>([\s\S]*)$/i);
	if (!tableMatch) {
		return { advancement: {}, featureRows: [], featureBlocks: [], classFeaturesIntro: [] };
	}

	const introEntries = parseBodyEntries(tableMatch[1]);
	const featureBlocks = parseTitleBlocks(tableMatch[3]).filter((block) => block.level === 3);
	const titleMap = createFeatureLookupMap(featureBlocks);

	const featureRows = [];
	for (const rowMatch of tableMatch[2].matchAll(/<tr><td>(\d+)<\/td><td>([\s\S]*?)<\/td><\/tr>/gi)) {
		const level = Number(rowMatch[1]);
		const features = splitFeatureList(cleanInlineText(rowMatch[2]));
		for (const feature of features) {
			featureRows.push({
				level,
				name: canonicalizeClassFeatureName(feature, className, titleMap),
			});
		}
	}

	return {
		advancement: buildAdvancement(featureRows, className),
		featureRows,
		featureBlocks,
		classFeaturesIntro: introEntries.length
			? [{
				type: "pf2-h2",
				page,
				name: "Class Features",
				entries: introEntries,
			}]
			: [],
	};
}

function splitFeatureList(value) {
	return value.split(",").map((part) => cleanInlineText(part)).filter(Boolean);
}

function canonicalizeClassFeatureName(name, className, titleMap) {
	const normalized = normalizeName(name);
	const exact = matchFeatureName(name, titleMap);
	if (exact) {
		return normalizeFeatureDisplayName(exact);
	}

	const specialMap = new Map([
		["ancestry and background", "Ancestry and Background"],
		["initial proficiencies", "Initial Proficiencies"],
		["skill increase", "Skill Increases"],
		["skill increases", "Skill Increases"],
		["ability boosts", "Ability Boosts"],
		["ancestry feat", "Ancestry Feats"],
		["ancestry feats", "Ancestry Feats"],
		["skill feat", "Skill Feats"],
		["skill feats", "Skill Feats"],
		["general feat", "General Feats"],
		["general feats", "General Feats"],
	]);

	if (specialMap.has(normalized)) {
		return normalizeFeatureDisplayName(specialMap.get(normalized));
	}

	if (normalized === `${normalizeName(className)} feat`) {
		return `${normalizeFeatureDisplayName(className)} Feats`;
	}

	return normalizeFeatureDisplayName(smartTitleCase(name));
}

function buildAdvancement(featureRows, className) {
	const advancement = {};
	const advancementMatchers = [
		{ key: "classFeats", test: (name) => normalizeName(name) === `${normalizeName(className)} feats` || normalizeName(name) === "class feats" },
		{ key: "skillFeats", test: (name) => normalizeName(name) === "skill feats" },
		{ key: "generalFeats", test: (name) => normalizeName(name) === "general feats" },
		{ key: "ancestryFeats", test: (name) => normalizeName(name) === "ancestry feats" },
		{ key: "skillIncrease", test: (name) => normalizeName(name) === "skill increases" },
		{ key: "abilityBoosts", test: (name) => normalizeName(name) === "ability boosts" },
	];

	for (const matcher of advancementMatchers) {
		const levels = featureRows.filter((row) => matcher.test(row.name)).map((row) => row.level);
		if (levels.length) {
			advancement[matcher.key] = levels;
		}
	}

	return advancement;
}

function parseInitialProficiencies(document, className) {
	const skills = parseSkillProficiency(document.skill_proficiency ?? []);
	const attacks = parseCategoryProficiencies(document.attack_proficiency ?? []);
	const defenses = parseCategoryProficiencies(document.defense_proficiency ?? []);
	const spells = parseCategoryProficiencies(document.tradition_markdown ? parseTraditionProficiencies(document.tradition_markdown) : []);
	const classDc = parseClassDc(document, className);

	return removeUndefined({
		perception: PROFICIENCY_MAP.get(cleanInlineText(document.perception_proficiency ?? "").toLowerCase()),
		fort: PROFICIENCY_MAP.get(cleanInlineText(document.fortitude_proficiency ?? "").toLowerCase()),
		ref: PROFICIENCY_MAP.get(cleanInlineText(document.reflex_proficiency ?? "").toLowerCase()),
		will: PROFICIENCY_MAP.get(cleanInlineText(document.will_proficiency ?? "").toLowerCase()),
		skills,
		attacks: Object.keys(attacks).length ? attacks : undefined,
		defenses: Object.keys(defenses).length ? defenses : undefined,
		spells: Object.keys(spells).length ? spells : undefined,
		classDc,
	});
}

function parseClassDc(document, className) {
	const text = preprocessMarkdown(document.markdown ?? "");
	const classDcMatch = text.match(/<title level="3">Class DC<\/title>\s*([\s\S]*?)(?=<title level="2">|<title level="3">|$)/i);
	if (!classDcMatch) {
		return undefined;
	}
	const cleaned = cleanParagraph(classDcMatch[1]);
	const profMatch = cleaned.match(/^(Untrained|Trained|Expert|Master|Legendary)\s+in\s+(.+)$/i);
	if (!profMatch) {
		return undefined;
	}
	return {
		prof: PROFICIENCY_MAP.get(profMatch[1].toLowerCase()),
		entry: cleanInlineText(profMatch[2].replace(new RegExp(`^${escapeRegExp(className)}\\s+`, "i"), `${className} `)),
	};
}

function parseSkillProficiency(lines) {
	const out = {};
	let add = undefined;

	for (const rawLine of lines) {
		const line = cleanParagraph(rawLine);
		const match = line.match(/^(Untrained|Trained|Expert|Master|Legendary)\s+in\s+(.+)$/i);
		if (!match) {
			continue;
		}

		const profKey = PROFICIENCY_MAP.get(match[1].toLowerCase()).toLowerCase();
		const rest = cleanInlineText(match[2]);
		const addMatch = rest.match(/^a number of additional skills equal to (\d+) plus your Intelligence modifier$/i);
		if (addMatch) {
			add = Number(addMatch[1]);
			continue;
		}

		const entry = parseSkillEntry(rest);
		out[profKey] = [...(out[profKey] ?? []), entry];
	}

	return removeUndefined({
		...out,
		add,
	});
}

function parseSkillEntry(rest) {
	if (/determined by your/i.test(rest)) {
		return {
			skill: ["Subclass Dependant"],
			entry: rest,
		};
	}
	if (/choice of deity/i.test(rest)) {
		return {
			skill: ["Deity Dependant"],
			entry: rest,
		};
	}
	return {
		skill: [cleanInlineText(rest)],
	};
}

function parseCategoryProficiencies(lines) {
	const out = {};
	for (const rawLine of lines) {
		const line = cleanParagraph(rawLine);
		const match = line.match(/^(Untrained|Trained|Expert|Master|Legendary)\s+in\s+(.+)$/i);
		if (!match) {
			continue;
		}
		const profKey = PROFICIENCY_MAP.get(match[1].toLowerCase()).toLowerCase();
		out[profKey] = [...(out[profKey] ?? []), cleanInlineText(match[2])];
	}
	return out;
}

function parseTraditionProficiencies(markdown) {
	return markdown
		.split(/<br\s*\/?>|\n/gi)
		.map((line) => cleanParagraph(line))
		.filter(Boolean);
}

function parseClassSubclasses({ className, classSourceCode, subclassDocs, featureRows, featureBlocks, sourceRegistry }) {
	if (!subclassDocs.length) {
		return { subclasses: [], subclassFeatureEntries: [] };
	}

	const subclasses = [];
	const subclassFeatureEntries = [];
	for (const document of subclassDocs) {
			const sourceInfo = parseSourceInfo(document);
			const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
			const type = inferSubclassTypeLabel(document.type ?? "", className, featureRows);
			const shortName = deriveSubclassShortName(document.name, className, type);
			const sections = parseSubclassSections({
				document,
				className,
				classSourceCode,
				shortName,
				type,
				featureRows,
				featureBlocks,
			});
			const subclassFeatures = sections.map((section) => buildSubclassFeatureRef({
				name: section.name,
				className,
				classSourceCode,
				shortName,
				subclassSourceCode: sourceCode,
				level: section.level,
			}));
			subclassFeatureEntries.push(...sections.map((section) => removeUndefined({
				name: section.name,
				source: sourceCode,
				page: sourceInfo.page,
				className,
				classSource: classSourceCode,
				subclassShortName: shortName,
				subclassSource: sourceCode,
				level: section.level,
				entries: [{
					type: "pf2-h4",
					name: shortName,
					entries: section.entries,
				}],
			})));

			subclasses.push(removeUndefined({
				name: document.name,
				type,
				shortName,
				source: sourceCode,
				page: sourceInfo.page,
				subclassFeatures: subclassFeatures.length ? subclassFeatures : undefined,
			}));
	}

	return {
		subclasses: subclasses.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
		subclassFeatureEntries,
	};
}

function inferSubclassTypeLabel(rawType, className, featureRows) {
	const normalizedRawType = normalizeName(rawType);
	const rootFeature = selectSubclassRootFeatures(featureRows, className).find((featureName) => {
		const normalizedFeature = normalizeName(featureName);
		return normalizedFeature === normalizedRawType
			|| normalizedFeature.includes(normalizedRawType)
			|| normalizedRawType.includes(normalizedFeature)
			|| sharesFeatureKeyword(featureName, rawType);
	});

	if (rootFeature) {
		return normalizeSubclassTypeLabel(rootFeature);
	}

	return normalizeSubclassTypeLabel(
		cleanInlineText(rawType).replace(new RegExp(`^${escapeRegExp(className)}\\s+`, "i"), ""),
	);
}

function deriveSubclassShortName(name, className, type) {
	const cleaned = cleanInlineText(name)
		.replace(/^Way of the /i, "")
		.replace(new RegExp(`\\b${escapeRegExp(className)}\\b`, "i"), "")
		.replace(new RegExp(`\\b${escapeRegExp(type)}\\b`, "i"), "")
		.replace(/\s{2,}/g, " ")
		.trim();
	return cleaned || cleanInlineText(name);
}

function pickRootSubclassFeature(featureRows, type) {
	const typeWords = getFeatureKeywords(type);
	return featureRows.find((row) => row.level === 1 && typeWords.some((word) => getFeatureKeywords(row.name).includes(word))) ?? null;
}

function isSameFeatureName(left, right) {
	const normalizedLeft = normalizeName(left).replace(/\bability\b/g, "").trim();
	const normalizedRight = normalizeName(right).replace(/\bability\b/g, "").trim();
	return normalizedLeft === normalizedRight
		|| normalizedLeft.includes(normalizedRight)
		|| normalizedRight.includes(normalizedLeft);
}

function sharesFeatureKeyword(left, right) {
	const leftWords = getFeatureKeywords(left);
	const rightWords = getFeatureKeywords(right);
	return leftWords.some((word) => rightWords.includes(word));
}

function getFeatureKeywords(value) {
	return normalizeName(value)
		.replace(/\b(?:class|feat|feats|ability|level|rogue s|gunslinger s)\b/g, " ")
		.split(/\s+/)
		.filter(Boolean);
}

function parseFeatureLevel(value) {
	const match = cleanInlineText(value).match(/Level\s+(\d+)/i);
	return match ? Number(match[1]) : null;
}

function buildClassFeatureRef(name, className, sourceCode, level) {
	return `${normalizeFeatureDisplayName(name)}|${cleanInlineText(className)}|${sourceCode}|${level}`;
}

function buildSubclassFeatureRef({ name, className, classSourceCode, shortName, subclassSourceCode, level }) {
	return `${normalizeFeatureDisplayName(name)}|${cleanInlineText(className)}|${classSourceCode}|${cleanInlineText(shortName)}|${subclassSourceCode}|${level}`;
}

function buildClassFeatureEntries({ className, classSourceCode, page, featureRows, featureBlocks, subclassFeatureEntries }) {
	const subclassRootNames = new Set(subclassFeatureEntries.map((entry) => entry.name));
	const seen = new Set();
	const classFeatures = [];

	for (const row of featureRows) {
		const key = normalizeName(row.name);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);

		const block = findFeatureBlock(featureBlocks, row.name, row.level);
		const entries = block ? parseFeatureBlockEntries(block.body, block.level) : [];
		classFeatures.push(removeUndefined({
			name: normalizeFeatureDisplayName(row.name),
			source: classSourceCode,
			page,
			className,
			classSource: classSourceCode,
			subclasses: subclassRootNames.has(row.name) ? normalizeFeatureDisplayName(row.name) : undefined,
			type: subclassRootNames.has(row.name) ? normalizeFeatureDisplayName(row.name) : undefined,
			level: row.level,
			entries: entries.length ? entries : [`${row.name}.`],
		}));
	}

	return classFeatures;
}

function parseSubclassSections({ document, className, classSourceCode, shortName, type, featureRows, featureBlocks }) {
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const blocks = parseTitleBlocks(markdown);
	const sections = [];

	const rootCandidate = pickRootSubclassFeature(featureRows, type);
	const rootBlock = blocks.find((block) => block.level === 1);
	if (rootCandidate && rootBlock) {
		const rootEntries = parseFeatureBlockEntries(rootBlock.body, rootBlock.level);
		if (rootEntries.length) {
			sections.push({
				name: normalizeFeatureDisplayName(rootCandidate.name),
				level: rootCandidate.level,
				entries: rootEntries,
			});
		}
	}

	for (const block of blocks.filter((entry) => entry.level === 2 && parseFeatureLevel(entry.rightText))) {
		const level = parseFeatureLevel(block.rightText);
		const matchedName = matchFeatureName(block.name, createFeatureLookupMap(featureRows.filter((row) => row.level === level)))
			?? matchFeatureName(block.name, createFeatureLookupMap(featureBlocks))
			?? normalizeFeatureDisplayName(block.name);
		const entries = parseFeatureBlockEntries(block.body, block.level);
		if (!entries.length) {
			continue;
		}
		sections.push({
			name: normalizeFeatureDisplayName(matchedName),
			level,
			entries,
		});
	}

	return sections.filter((section, index, array) => {
		return array.findIndex((candidate) => normalizeName(candidate.name) === normalizeName(section.name) && candidate.level === section.level) === index;
	});
}

function parseFeatureBlockEntries(body, baseLevel) {
	const cleanedBody = body
		.replace(/^\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
	if (!cleanedBody) {
		return [];
	}

	const nestedBlocks = parseTitleBlocks(cleanedBody).filter((block) => block.level > baseLevel);
	if (!nestedBlocks.length) {
		return normalizeSkillTagsInEntries(parseBodyEntries(cleanedBody).filter((entry) => entry !== "---"));
	}

	const firstNested = cleanedBody.indexOf(`<title level="${nestedBlocks[0].level}"`);
	const entries = [
		...parseBodyEntries(firstNested === -1 ? cleanedBody : cleanedBody.slice(0, firstNested)).filter((entry) => entry !== "---"),
	];
	for (const block of nestedBlocks) {
		const nestedEntries = normalizeSkillTagsInEntries(parseBodyEntries(block.body).filter((entry) => entry !== "---"));
		if (!nestedEntries.length) {
			continue;
		}
		entries.push({
			type: `pf2-h${block.level}`,
			name: cleanInlineText(block.name),
			entries: nestedEntries,
		});
	}
	return normalizeSkillTagsInEntries(entries);
}

function createFeatureLookupMap(features) {
	const map = new Map();
	for (const feature of features) {
		const name = cleanInlineText(feature.name ?? feature);
		const keys = getFeatureLookupKeys(name);
		for (const key of keys) {
			if (!map.has(key)) {
				map.set(key, name);
			}
		}
	}
	return map;
}

function getFeatureLookupKeys(value) {
	const normalized = makeFeatureLookupKey(value);
	const singular = normalized.replace(/s$/, "");
	return unique([normalized, singular]).filter(Boolean);
}

function makeFeatureLookupKey(value) {
	return normalizeName(value)
		.replace(/\b\d+d\d+\b/g, "")
		.replace(/\b\d+(?:st|nd|rd|th)?\b/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function matchFeatureName(value, lookupMap) {
	for (const key of getFeatureLookupKeys(value)) {
		if (lookupMap.has(key)) {
			return lookupMap.get(key);
		}
	}
	return null;
}

function findFeatureBlock(featureBlocks, name, level) {
	const candidates = [
		featureBlocks.filter((block) => parseFeatureLevel(block.rightText) === level),
		featureBlocks,
	].filter((group) => group.length);
	for (const candidateGroup of candidates) {
		const matchedName = matchFeatureName(name, createFeatureLookupMap(candidateGroup));
		if (matchedName) {
			return candidateGroup.find((block) => cleanInlineText(block.name) === matchedName) ?? null;
		}
	}
	return null;
}

function smartTitleCase(value) {
	return cleanInlineText(value)
		.split(/\s+/)
		.map((word) => word ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word)
		.join(" ");
}

function normalizeFeatureDisplayName(value) {
	return cleanInlineText(value).replace(/’/g, "'");
}

function normalizeSkillTagsInEntries(entries) {
	return entries.map((entry) => {
		if (typeof entry === "string") {
			return normalizeSkillTags(entry);
		}
		if (!entry || typeof entry !== "object" || !Array.isArray(entry.entries)) {
			return entry;
		}
		return {
			...entry,
			entries: normalizeSkillTagsInEntries(entry.entries),
		};
	});
}

function normalizeSkillTags(value) {
	let normalized = value;
	for (const skillName of SKILL_NAMES) {
		normalized = normalized.replace(new RegExp(`(?<!\\{@skill )\\b${escapeRegExp(skillName)}\\b`, "g"), `{@skill ${skillName}}`);
	}
	return normalized;
}

function writeClassOutput({ classRecords, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const classDir = path.join(outDir, "class");
	cleanOutputFiles(classDir, /^class-.*\.json$/i);

	const duplicates = new Map();
	for (const record of classRecords) {
		const key = normalizeName(record.classEntry.name);
		duplicates.set(key, (duplicates.get(key) ?? 0) + 1);
	}

	const index = {};
	for (const record of classRecords.sort((left, right) => left.classEntry.name.localeCompare(right.classEntry.name, "en", { sensitivity: "base" }))) {
		const { classEntry, classFeatureEntries, subclassFeatureEntries } = record;
		const baseKey = normalizeName(classEntry.name);
		const duplicate = duplicates.get(baseKey) > 1;
		const indexKey = duplicate ? `${baseKey} (${classEntry.source})` : baseKey;
		const fileName = duplicate
			? `class-${toKebabCase(classEntry.name)}-${toKebabCase(classEntry.source)}.json`
			: `class-${toKebabCase(classEntry.name)}.json`;
		index[indexKey] = fileName;
		writeJsonFile(path.join(classDir, fileName), {
			class: [classEntry],
			classFeature: classFeatureEntries,
			subclassFeature: subclassFeatureEntries,
		});
	}

	writeJsonFile(path.join(classDir, "index.json"), index);
	writeMetaFile({
		outDir,
		contentType: "classes",
		total,
		exportedEntries: classRecords.length,
		exportedSources: unique(classRecords.map((entry) => entry.classEntry.source)).length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: classRecords.length + 3,
		recordCount: classRecords.length,
		outputDir: classDir,
	};
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
