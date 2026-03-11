import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const AON_SITE_ORIGIN = "https://2e.aonprd.com";
export const AON_SEARCH_URL = "https://elasticsearch.aonprd.com/aon-test/_search";
export const DEFAULT_OUTPUT_DIR = path.resolve("aon-live-data");
export const DEFAULT_PAGE_SIZE = 500;
export const SOURCE_DATA_PATH = path.resolve("data", "sources.json");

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

const MOJIBAKE_REPLACEMENTS = [
	["â€™", "'"],
	["â€˜", "'"],
	["â€œ", '"'],
	["â€", '"'],
	["â€“", "-"],
	["â€”", "-"],
	["â€¦", "..."],
	["Ã¢â‚¬â„¢", "'"],
	["Ã¢â‚¬Ëœ", "'"],
	["Ã¢â‚¬Å“", '"'],
	["Ã¢â‚¬ï¿½", '"'],
	["Ã¢â‚¬â€", "-"],
	["Ã¢â‚¬â€œ", "-"],
	["Ã¢â‚¬Â¦", "..."],
	["Ã‚", ""],
	["Ã¢â‚¬Â", '"'],
];

export async function postJson(url, body) {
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

export async function fetchAllDocuments({ query, pageSize = DEFAULT_PAGE_SIZE, limit = null, sort = [{ "id.keyword": { order: "asc" } }] }) {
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
			sort,
			query: {
				bool: {
					must: [
						{
							query_string: {
								query,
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

export function loadSourceRegistry(filePath = SOURCE_DATA_PATH) {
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

function getSourceMatchKeys(name) {
	const cleaned = cleanSourceDisplayName(name);
	const base = stripSourceParentheticalSuffixes(cleaned);
	const subtitle = extractSubtitle(base);
	const candidates = new Set();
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

function cleanSourceDisplayName(name) {
	return fixMojibake(name ?? "").replace(/\s+/g, " ").trim();
}

function normalizeSourceCompactName(name) {
	return cleanSourceDisplayName(name).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function normalizeSourceName(name) {
	return cleanSourceDisplayName(name).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function stripLeadingArticle(value) {
	return value.replace(/^(?:the|a|an)\s+/i, "").trim();
}

function stripSourceParentheticalSuffixes(value) {
	return value.replace(/\s*\((?:hardcover|remastered|deluxe adventure)\)\s*$/i, "").trim();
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

export function parseSourceInfo(document) {
	const sourceMarkdown = document.source_markdown ?? document.markdown ?? "";
	const sourceName = document.primary_source ?? document.source?.[0] ?? "Unknown Source";
	const pageMatch = (document.primary_source_raw ?? document.source_raw?.[0] ?? "").match(/\bpg\.\s*(\d+)/i);
	const sourceIdMatch = sourceMarkdown.match(/\/Sources\.aspx\?ID=(\d+)/i);
	return {
		sourceName: cleanSourceDisplayName(sourceName),
		page: pageMatch ? Number(pageMatch[1]) : null,
		sourceId: sourceIdMatch ? Number(sourceIdMatch[1]) : null,
	};
}

export function isRemasterSource(sourceName = "") {
	const normalized = cleanSourceDisplayName(sourceName).toLowerCase();
	return normalized.includes("player core")
		|| normalized.includes("monster core")
		|| normalized.includes("npc core")
		|| normalized.includes("(remastered)");
}

export function fixMojibake(value) {
	let text = value ?? "";
	for (const [from, to] of MOJIBAKE_REPLACEMENTS) {
		text = text.replaceAll(from, to);
	}
	return text
		.replaceAll("\u00e2\u20ac\u2122", "'")
		.replaceAll("\u00e2\u20ac\u02dc", "'")
		.replaceAll("\u00e2\u20ac\u0153", '"')
		.replaceAll("\u00e2\u20ac\u009d", '"')
		.replaceAll("\u00e2\u20ac\u201c", "-")
		.replaceAll("\u00e2\u20ac\u201d", "-")
		.replaceAll("\u00e2\u20ac\u00a6", "...");
}

function basicClean(value) {
	return fixMojibake(value ?? "").replace(/[_`]/g, "").replace(/\s+/g, " ").trim();
}

function convertAonLink(label, url) {
	const normalizedUrl = url.startsWith("/") ? url : `/${url}`;
	const cleanLabel = basicClean(label);
	if (/^\/Actions\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@action ${cleanLabel}}`;
	}
	if (/^\/Ancestries\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@ancestry ${cleanLabel}}`;
	}
	if (/^\/Backgrounds\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@background ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Classes\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@class ${cleanLabel}}`;
	}
	if (/^\/Conditions\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@condition ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Deities\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@deity ${cleanLabel}}`;
	}
	if (/^\/Equipment\.aspx\?ID=\d+/i.test(normalizedUrl) || /^\/Items\.aspx\?ID=\d+/i.test(normalizedUrl) || /^\/Weapons\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@item ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Feats\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@feat ${cleanLabel}}`;
	}
	if (/^\/Languages\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@language ${cleanLabel}}`;
	}
	if (/^\/Skills\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@skill ${cleanLabel}}`;
	}
	if (/^\/Spells\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@spell ${normalizeName(cleanLabel)}}`;
	}
	if (/^\/Traits\.aspx\?ID=\d+/i.test(normalizedUrl)) {
		return `{@trait ${normalizeName(cleanLabel)}}`;
	}
	return cleanLabel;
}

export function cleanInlineText(value) {
	return basicClean(value).replace(/\[([^\]]+)\]\(((?:\/)?[^)]+)\)/g, "$1").trim();
}

export function cleanParagraph(value) {
	return basicClean(replaceAonLinks(value));
}

export function formatLanguageTag(value) {
	return `{@language ${cleanInlineText(value)}}`;
}

export function replaceAonLinks(value) {
	return fixMojibake(value ?? "").replace(/\[([^\]]+)\]\(((?:\/)?[^)]+)\)/g, (_, label, url) => convertAonLink(label, url));
}

export function normalizeName(value) {
	return cleanInlineText(value).replace(/^_+|_+$/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function normalizeTrait(value) {
	return normalizeName(value);
}

export function parseTraitLabels(traitsBlock) {
	const traits = [];
	for (const match of traitsBlock.matchAll(/<trait label="([^"]+)"/gi)) {
		const trait = normalizeTrait(match[1]);
		if (trait && trait !== "common" && trait !== "no alignment") {
			traits.push(trait);
		}
	}
	return traits;
}

export function preprocessMarkdown(markdown) {
	let text = fixMojibake(markdown ?? "");
	text = text.replace(/\r\n/g, "\n");
	text = text.replace(/<br\s*\/?>/gi, "\n");
	text = text.replace(/<actions string="([^"]+)"\s*\/>/gi, (_, value) => `[[ACTION:${value}]]`);
	text = text.replace(/<image[^>]*\/>/gi, "");
	text = text.replace(/<document[^>]*\/>/gi, "");
	return text;
}

export function stripContainerTags(block) {
	return block
		.replace(/<\/?column[^>]*>/gi, "")
		.replace(/<\/?row[^>]*>/gi, "")
		.replace(/<\/?summary>/gi, "")
		.replace(/<\/?additional-info>/gi, "")
		.trim();
}

export function parseListItems(content) {
	const items = [];
	for (const match of content.matchAll(/<li>([\s\S]*?)<\/li>/gi)) {
		items.push(cleanParagraph(match[1]));
	}
	return items;
}

export function parseBodyEntries(content) {
	const entries = [];
	const working = stripContainerTags(content)
		.replace(/<column gap="tiny">/gi, "")
		.replace(/<\/?aside>/gi, "")
		.trim();
	const parts = working.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
	for (const part of parts) {
		if (/^<ul>/i.test(part)) {
			const items = parseListItems(part);
			if (items.length) {
				entries.push({
					type: "list",
					items,
				});
			}
			continue;
		}
		const cleaned = cleanParagraph(part.replace(/<\/?[^>]+>/g, " "));
		if (cleaned) {
			entries.push(cleaned);
		}
	}
	return entries;
}

export function parseHeadingSections(content, { page = undefined, minLevel = 2 } = {}) {
	const text = preprocessMarkdown(content).trim();
	const titleRegex = /<title level="(\d+)"[^>]*>([\s\S]*?)<\/title>/gi;
	const matches = [...text.matchAll(titleRegex)];
	const sections = [];

	for (let index = 0; index < matches.length; index += 1) {
		const match = matches[index];
		const level = Number(match[1]);
		if (level < minLevel) {
			continue;
		}

		const bodyStart = match.index + match[0].length;
		const bodyEnd = matches[index + 1]?.index ?? text.length;
		const body = text.slice(bodyStart, bodyEnd).trim();
		const entries = parseBodyEntries(body);
		sections.push(removeUndefined({
			type: `pf2-h${level + 1}`,
			name: cleanInlineText(match[2]),
			page,
			entries,
		}));
	}

	return sections;
}

export function parseTitleBlocks(content) {
	const blocks = [];
	const text = preprocessMarkdown(content).trim();
	const titleRegex = /<title level="(\d+)"([^>]*)>([\s\S]*?)<\/title>/gi;
	const matches = [...text.matchAll(titleRegex)];
	for (let index = 0; index < matches.length; index += 1) {
		const match = matches[index];
		const bodyStart = match.index + match[0].length;
		const bodyEnd = matches[index + 1]?.index ?? text.length;
		const levelTextMatch = match[2].match(/right="([^"]+)"/i);
		blocks.push({
			level: Number(match[1]),
			name: cleanInlineText(match[3]),
			rightText: levelTextMatch ? cleanInlineText(levelTextMatch[1]) : "",
			body: text.slice(bodyStart, bodyEnd).trim(),
		});
	}
	return blocks;
}

export function toKebabCase(value) {
	return normalizeName(value).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function parseArgs(args) {
	const positionals = [];
	const options = {};
	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		if (!token.startsWith("-")) {
			positionals.push(token);
			continue;
		}

		const optionName = token.startsWith("--") ? token.slice(2) : token.slice(1);
		const optionValue = args[index + 1];
		if (!optionValue || optionValue.startsWith("-")) {
			options[optionName] = true;
			continue;
		}
		options[optionName] = optionValue;
		index += 1;
	}
	return { positionals, options };
}

export function parsePositiveInteger(value, optionName, fallback) {
	if (value === undefined) {
		return fallback;
	}
	const parsedValue = Number.parseInt(value, 10);
	if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
		throw new Error(`Invalid value for ${optionName}: ${value}`);
	}
	return parsedValue;
}

export function writeJsonFile(filePath, data) {
	writeFileSync(filePath, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

export function cleanOutputFiles(dirPath, filePattern) {
	mkdirSync(dirPath, { recursive: true });
	for (const fileName of readdirSync(dirPath)) {
		if (filePattern.test(fileName)) {
			unlinkSync(path.join(dirPath, fileName));
		}
	}
}

export function writeMetaFile({ outDir, contentType, total, exportedEntries, exportedSources, sourceRows, generatedSourceRows, parseFailures = [] }) {
	writeJsonFile(path.join(outDir, "sources.json"), {
		source: sourceRows,
	});
	writeJsonFile(path.join(outDir, "meta.json"), {
		generatedAt: new Date().toISOString(),
		origin: {
			site: AON_SITE_ORIGIN,
			searchEndpoint: AON_SEARCH_URL,
		},
		contentType,
		totalAvailableEntries: total,
		exportedEntries,
		exportedSources,
		skippedEntries: total - exportedEntries,
		generatedSources: generatedSourceRows,
		parseFailures,
	});
}

export function removeUndefined(value) {
	return Object.fromEntries(Object.entries(value).filter(([, entryValue]) => entryValue !== undefined && entryValue !== null));
}

export function unique(values) {
	return [...new Set(values)];
}

export function stripHtmlTags(value) {
	return cleanParagraph((value ?? "").replace(/<\/?[^>]+>/g, " "));
}

export function parsePageNumber(text) {
	const match = cleanInlineText(text).match(/\b(\d+)\b/);
	return match ? Number(match[1]) : null;
}

export function parseActivityMarker(text) {
	const match = text.match(/\[\[ACTION:([^\]]+)\]\]/);
	if (!match) {
		return null;
	}
	const cleaned = cleanInlineText(match[1]).toLowerCase();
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

export function titleCaseWords(value) {
	return cleanInlineText(value).replace(/\b([a-z])/g, (match) => match.toUpperCase());
}
