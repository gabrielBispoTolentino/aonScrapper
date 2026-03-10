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
	const classes = [];
	for (const document of classDocuments) {
		const normalized = await normalizeClassDocument(document, sourceRegistry, pageSize, parseFailures);
		if (normalized) {
			classes.push(normalized);
		}
	}

	const result = writeClassOutput({
		classes,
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
		classFeaturesIntro,
	} = parsed.featureRows ? parsed : parseClassFeaturesSection(markdown, document.name, page);
	const subclasses = parseClassSubclasses({
		className: document.name,
		classSourceCode: sourceCode,
		subclassDocs,
		featureRows,
		sourceRegistry,
	});
	const subclassFeatureRefs = new Set(subclasses.flatMap((subclass) => subclass.subclassFeatures ?? []).map((value) => {
		const parts = value.split("|");
		return `${normalizeName(parts[0])}|${parts.at(-1)}`;
	}));

	return removeUndefined({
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
		subclasses: subclasses.length ? subclasses : undefined,
		classFeaturesIntro: classFeaturesIntro.length ? classFeaturesIntro : undefined,
		flavor: flavor.length ? flavor : undefined,
		fluff: fluff.length ? fluff : undefined,
		rarity: document.rarity && document.rarity !== "common" ? cleanInlineText(document.rarity).toLowerCase() : undefined,
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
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
		return { advancement: {}, featureRows: [], classFeaturesIntro: [] };
	}
	const sectionText = sectionMatch[1];
	const tableMatch = sectionText.match(/([\s\S]*?)<table>([\s\S]*?)<\/table>([\s\S]*)$/i);
	if (!tableMatch) {
		return { advancement: {}, featureRows: [], classFeaturesIntro: [] };
	}

	const introEntries = parseBodyEntries(tableMatch[1]);
	const titleBlocks = parseTitleBlocks(tableMatch[3]).filter((block) => block.level === 3 && block.rightText);
	const titleMap = new Map(titleBlocks.map((block) => [normalizeName(block.name), cleanInlineText(block.name)]));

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
	if (titleMap.has(normalized)) {
		return titleMap.get(normalized);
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
		return specialMap.get(normalized);
	}

	if (normalized === `${normalizeName(className)} feat`) {
		return `${cleanInlineText(className)} Feats`;
	}

	return cleanInlineText(name).replace(/\b([a-z])/g, (match) => match.toUpperCase());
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

function parseClassSubclasses({ className, classSourceCode, subclassDocs, featureRows, sourceRegistry }) {
	if (!subclassDocs.length) {
		return [];
	}

	return subclassDocs
		.map((document) => {
			const sourceInfo = parseSourceInfo(document);
			const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
			const type = inferSubclassTypeLabel(document.type ?? "", className, featureRows);
			const shortName = deriveSubclassShortName(document.name, className, type);
			const explicitFeatures = parseSubclassExplicitFeatures(document.markdown ?? "", groupFeatureCandidates(featureRows));
			const subclassFeatures = buildSubclassFeatureRefs({
				className,
				classSourceCode,
				subclassSourceCode: sourceCode,
				shortName,
				type,
				featureRows,
				explicitFeatures,
			});

			return removeUndefined({
				name: document.name,
				type,
				shortName,
				source: sourceCode,
				page: sourceInfo.page,
				subclassFeatures: subclassFeatures.length ? subclassFeatures : undefined,
			});
		})
		.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }));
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

function groupFeatureCandidates(featureRows) {
	const map = new Map();
	for (const row of featureRows) {
		if (!map.has(row.level)) {
			map.set(row.level, []);
		}
		map.get(row.level).push(row.name);
	}
	return map;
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

function parseSubclassExplicitFeatures(markdown, candidatesByLevel) {
	const explicit = [];
	const blocks = parseTitleBlocks(markdown);

	for (const block of blocks) {
		const level = parseFeatureLevel(block.rightText);
		if (!level) {
			continue;
		}
		explicit.push({
			name: cleanInlineText(block.name.replace(/\s*\([^)]*Ability\)\s*$/i, "")),
			level,
		});
	}

	for (const bullet of preprocessMarkdown(markdown).matchAll(/-\s*\*\*([^*]+?)\s*\((\d+)(?:st|nd|rd|th)\)\*\*/gi)) {
		explicit.push({
			name: cleanInlineText(bullet[1]),
			level: Number(bullet[2]),
		});
	}

	for (const [level, candidates] of candidatesByLevel.entries()) {
		for (const candidate of candidates) {
			if (new RegExp(`\\*\\*${escapeRegExp(candidate)}\\*\\*`, "i").test(markdown)) {
				explicit.push({
					name: candidate,
					level,
				});
			}
		}
	}

	return explicit;
}

function buildSubclassFeatureRefs({ className, classSourceCode, subclassSourceCode, shortName, type, featureRows, explicitFeatures }) {
	const mapped = [];
	const rootCandidate = pickRootSubclassFeature(featureRows, type);
	if (rootCandidate) {
		mapped.push(rootCandidate);
	}

	const explicitByLevel = new Map();
	for (const feature of explicitFeatures) {
		if (!explicitByLevel.has(feature.level)) {
			explicitByLevel.set(feature.level, []);
		}
		explicitByLevel.get(feature.level).push(feature.name);
	}

	for (const [level, explicitNames] of explicitByLevel.entries()) {
		const levelRows = featureRows.filter((row) => row.level === level);
		const relevantRows = levelRows.filter((row) => explicitNames.some((explicitName) => sharesFeatureKeyword(row.name, explicitName)));

		for (const explicitName of explicitNames) {
			const candidates = relevantRows.length ? relevantRows : levelRows;
			const matched = candidates.find((candidate) => isSameFeatureName(candidate.name, explicitName));
			if (matched) {
				mapped.push(matched);
				continue;
			}

			const unmatched = candidates.filter((candidate) => !mapped.some((mappedRow) => mappedRow.level === candidate.level && mappedRow.name === candidate.name));
			if (unmatched.length === 1 && level !== 1) {
				mapped.push(unmatched[0]);
			}
		}
	}

	return unique(mapped.map((row) => `${row.name}|${row.level}`)).map((key) => {
		const [featureName, levelText] = key.split("|");
		return `${featureName}|${className}|${classSourceCode}|${shortName}|${subclassSourceCode}|${levelText}`;
	});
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
	return `${name}|${className}|${sourceCode}|${level}`;
}

function writeClassOutput({ classes, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const classDir = path.join(outDir, "class");
	cleanOutputFiles(classDir, /^class-.*\.json$/i);

	const duplicates = new Map();
	for (const entry of classes) {
		const key = normalizeName(entry.name);
		duplicates.set(key, (duplicates.get(key) ?? 0) + 1);
	}

	const index = {};
	for (const entry of classes.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }))) {
		const baseKey = normalizeName(entry.name);
		const duplicate = duplicates.get(baseKey) > 1;
		const indexKey = duplicate ? `${baseKey} (${entry.source})` : baseKey;
		const fileName = duplicate
			? `class-${toKebabCase(entry.name)}-${toKebabCase(entry.source)}.json`
			: `class-${toKebabCase(entry.name)}.json`;
		index[indexKey] = fileName;
		writeJsonFile(path.join(classDir, fileName), {
			class: [entry],
		});
	}

	writeJsonFile(path.join(classDir, "index.json"), index);
	writeMetaFile({
		outDir,
		contentType: "classes",
		total,
		exportedEntries: classes.length,
		exportedSources: unique(classes.map((entry) => entry.source)).length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: classes.length + 3,
		recordCount: classes.length,
		outputDir: classDir,
	};
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
