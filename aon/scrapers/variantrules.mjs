import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
	AON_SITE_ORIGIN,
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	fetchAllDocuments,
	loadSourceRegistry,
	parsePositiveInteger,
	parseSourceInfo,
	preprocessMarkdown,
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";
import { parseHtmlTable, parseRichEntries } from "../core/rich-text.mjs";

const LOCAL_VARIANT_RULES_PATH = path.resolve("data", "variantrules.json");
const QUERY_NAME_CHUNK_SIZE = 15;
const MANIFEST_SEARCH_NAME_OVERRIDES = new Map([
	[normalizeRuleKey("Rolling Ability Scores"), ["Alternative Method: Rolling Ability Scores"]],
	[normalizeRuleKey("Alternative Ability Boosts"), ["Alternate Ancestry Boosts"]],
	[normalizeRuleKey("Voluntary Flaws"), ["Optional: Voluntary Flaws"]],
]);
const AON_TO_MANIFEST_NAME_OVERRIDES = new Map([
	["Alternative Method: Rolling Ability Scores", "Rolling Ability Scores"],
	["Alternate Ancestry Boosts", "Alternative Ability Boosts"],
	["Optional: Voluntary Flaws", "Voluntary Flaws"],
]);
const DIRECT_RULE_PAGE_FALLBACKS = new Map([
	[makeManifestKey("Story-based Crafting", "TV"), "/Rules.aspx?ID=1957"],
]);

export async function runVariantRuleExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const manifest = loadVariantRuleManifest(limit);
	mkdirSync(outDir, { recursive: true });

	const parseFailures = [];
	const matchedRules = new Map();

	const batchedQueries = chunkArray(getManifestSearchNames(manifest.rows), QUERY_NAME_CHUNK_SIZE)
		.map((names) => buildVariantRuleQuery(names));
	const batchedResults = await Promise.all(batchedQueries.map((query) => fetchAllDocuments({ query, pageSize })));
	collectVariantRuleMatches({
		documents: dedupeDocuments(batchedResults.flatMap((result) => result.documents)),
		sourceRegistry,
		manifest,
		matchedRules,
		parseFailures,
	});

	const nameFallbackRows = manifest.rows.filter((row) => !matchedRules.has(makeManifestKey(row.name, row.source)));
	if (nameFallbackRows.length) {
		const fallbackResults = await Promise.all(
			nameFallbackRows.map((row) => fetchAllDocuments({ query: buildVariantRuleQuery(getSearchNamesForManifestRow(row)), pageSize })),
		);
		collectVariantRuleMatches({
			documents: dedupeDocuments(fallbackResults.flatMap((result) => result.documents)),
			sourceRegistry,
			manifest,
			matchedRules,
			parseFailures,
		});
	}

	const pageFallbackRows = manifest.rows.filter((row) => !matchedRules.has(makeManifestKey(row.name, row.source)));
	if (pageFallbackRows.length) {
		const pageQueries = pageFallbackRows
			.map((row) => buildVariantRulePageQuery(row, manifest.sourceNameByCode))
			.filter(Boolean);
		const pageResults = await Promise.all(pageQueries.map((query) => fetchAllDocuments({ query, pageSize })));
		collectVariantRuleMatches({
			documents: dedupeDocuments(pageResults.flatMap((result) => result.documents)),
			sourceRegistry,
			manifest,
			matchedRules,
			parseFailures,
		});
	}

	const directFallbackRows = manifest.rows.filter((row) => !matchedRules.has(makeManifestKey(row.name, row.source)));
	for (const row of directFallbackRows) {
		try {
			const parsed = await fetchDirectVariantRuleEntry(row);
			if (parsed) {
				matchedRules.set(parsed._manifestKey, parsed);
			}
		} catch (error) {
			parseFailures.push({
				name: row.name,
				sourceName: manifest.sourceNameByCode.get(row.source) ?? row.source,
				url: DIRECT_RULE_PAGE_FALLBACKS.get(makeManifestKey(row.name, row.source)) ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const variantrule = manifest.rows
		.map((row) => matchedRules.get(makeManifestKey(row.name, row.source)))
		.filter(Boolean)
		.map(({ _manifestKey, ...entry }) => entry);

	writeJsonFile(path.join(outDir, "variantrules.json"), { variantrule });
	writeMetaFile({
		outDir,
		contentType: "variantrules",
		total: manifest.rows.length,
		exportedEntries: variantrule.length,
		exportedSources: new Set(variantrule.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${variantrule.length} live AoN variant rule entries to ${path.join(outDir, "variantrules.json")}`);
}

function parseVariantRuleDocument(document, sourceRegistry, manifest) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const rawName = cleanInlineText(document.name);
	const name = resolveManifestRuleName(rawName);
	const manifestRow = manifest.byKey.get(makeManifestKey(name, sourceCode));
	if (!manifestRow) {
		return null;
	}

	return parseVariantRuleContent({
		manifestRow,
		name: manifestRow.name,
		sourceCode,
		page: sourceInfo.page,
		markdown: preprocessMarkdown(document.markdown ?? ""),
	});
}

function parseVariantRuleContent({ manifestRow, name, sourceCode, page, markdown }) {
	const body = extractRuleBody(markdown);
	const minimumHeadingLevel = getMinimumHeadingLevel(body);
	const hasLeadingContent = minimumHeadingLevel === 2 && hasMeaningfulLeadingContent(body, minimumHeadingLevel);

	let entries;
	if (!minimumHeadingLevel) {
		entries = [buildHeadingEntry({
			type: "pf2-h2",
			name,
			source: sourceCode,
			page,
			entries: parseLooseContent(body, { page }),
		})];
	} else if (minimumHeadingLevel >= 3) {
		entries = [buildHeadingEntry({
			type: "pf2-h2",
			name,
			source: sourceCode,
			page,
			entries: parseSectionContent(body, {
				level: minimumHeadingLevel,
				page,
				source: sourceCode,
				includeSourceOnSections: false,
			}),
		})];
	} else if (hasLeadingContent) {
		const wrappedEntries = parseSectionContent(body, {
			level: 2,
			page,
			source: sourceCode,
			includeSourceOnSections: false,
		});
		entries = [buildHeadingEntry({
			type: "pf2-h1",
			name,
			source: sourceCode,
			page,
			entries: addFlavorWrapper(wrappedEntries),
		})];
	} else {
		entries = parseSectionContent(body, {
			level: 2,
			page,
			source: sourceCode,
			includeSourceOnSections: true,
		});
	}

	return removeUndefined({
		_manifestKey: makeManifestKey(manifestRow.name, manifestRow.source),
		name: manifestRow.name,
		source: sourceCode,
		page,
		category: manifestRow.category,
		subCategory: manifestRow.subCategory,
		rarity: manifestRow.rarity,
		otherSources: manifestRow.otherSources,
		entries: entries.length ? entries : undefined,
	});
}

function loadVariantRuleManifest(limit) {
	const rows = JSON.parse(readFileSync(LOCAL_VARIANT_RULES_PATH, "utf8")).variantrule ?? [];
	const slicedRows = limit ? rows.slice(0, limit) : rows;
	const sourceRows = JSON.parse(readFileSync(SOURCE_DATA_PATH, "utf8")).source ?? [];
	return {
		rows: slicedRows,
		byKey: new Map(slicedRows.map((row) => [makeManifestKey(row.name, row.source), row])),
		sourceNameByCode: new Map(sourceRows.filter((row) => row?.source && row?.name).map((row) => [row.source, row.name])),
	};
}

function buildVariantRuleQuery(names) {
	const escapedNames = names.map((name) => `name:"${name.replace(/(["\\])/g, "\\$1")}"`).join(" OR ");
	return `(type:"Rules" OR type:"Sidebar") AND url:/\\/Rules.aspx\\?ID=.*/ AND (${escapedNames})`;
}

function buildVariantRulePageQuery(row, sourceNameByCode) {
	const sourceName = sourceNameByCode.get(row.source);
	if (!sourceName || !row.page) {
		return "";
	}

	const escapedSourceName = sourceName.replace(/(["\\])/g, "\\$1");
	return `(type:"Rules" OR type:"Sidebar") AND url:/\\/Rules.aspx\\?ID=.*/ AND primary_source:"${escapedSourceName}" AND primary_source_raw:"pg. ${row.page}"`;
}

function dedupeDocuments(documents) {
	const deduped = new Map();
	for (const document of documents) {
		const key = [cleanInlineText(document.name), document.primary_source ?? document.source?.[0] ?? "", document.url ?? ""].join("|");
		const current = deduped.get(key);
		const currentLength = (current?.markdown ?? "").length;
		const candidateLength = (document?.markdown ?? "").length;
		if (!current || candidateLength > currentLength) {
			deduped.set(key, document);
		}
	}
	return [...deduped.values()];
}

function collectVariantRuleMatches({ documents, sourceRegistry, manifest, matchedRules, parseFailures }) {
	for (const document of documents.filter((entry) => /\/Rules\.aspx\?ID=\d+/i.test(entry.url ?? ""))) {
		try {
			const parsed = parseVariantRuleDocument(document, sourceRegistry, manifest);
			if (!parsed) {
				continue;
			}

			const current = matchedRules.get(parsed._manifestKey);
			if (!current || scoreVariantRule(parsed) > scoreVariantRule(current)) {
				matchedRules.set(parsed._manifestKey, parsed);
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
}

async function fetchDirectVariantRuleEntry(row) {
	const fallbackPath = DIRECT_RULE_PAGE_FALLBACKS.get(makeManifestKey(row.name, row.source));
	if (!fallbackPath) {
		return null;
	}

	const response = await fetch(new URL(fallbackPath, AON_SITE_ORIGIN));
	if (!response.ok) {
		throw new Error(`AoN direct page request failed: ${response.status} ${response.statusText}`);
	}

	const html = await response.text();
	const pseudoMarkdown = convertRuleHtmlToPseudoMarkdown(html);
	if (!pseudoMarkdown) {
		return null;
	}

	return parseVariantRuleContent({
		manifestRow: row,
		name: row.name,
		sourceCode: row.source,
		page: row.page,
		markdown: pseudoMarkdown,
	});
}

function extractRuleBody(markdown) {
	return markdown
		.replace(/^\s*<title[\s\S]*?<\/title>\s*/i, "")
		.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
		.trim();
}

function getMinimumHeadingLevel(content) {
	const matches = [...preprocessMarkdown(content).matchAll(/<title level="(\d+)"/gi)];
	if (!matches.length) {
		return null;
	}
	return Math.min(...matches.map((match) => Number(match[1])));
}

function hasMeaningfulLeadingContent(content, headingLevel) {
	const titleRegex = new RegExp(`<title level="${headingLevel}"[^>]*>`, "i");
	const titleMatch = titleRegex.exec(content);
	if (!titleMatch) {
		return false;
	}

	const lead = content.slice(0, titleMatch.index);
	const cleanedLead = lead
		.replace(/<\/?(?:row|column|summary|additional-info)[^>]*>/gi, "")
		.replace(/<\/?[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return Boolean(cleanedLead);
}

function parseSectionContent(content, { level, page, source, includeSourceOnSections }) {
	const text = preprocessMarkdown(content).trim();
	const sectionRegex = new RegExp(`<title level="${level}"([^>]*)>([\\s\\S]*?)<\\/title>`, "gi");
	const sectionMatches = [...text.matchAll(sectionRegex)];
	if (!sectionMatches.length) {
		return parseLooseContent(text, { page });
	}

	const entries = [];
	const firstSectionIndex = sectionMatches[0]?.index ?? 0;
	const leading = text.slice(0, firstSectionIndex).trim();
	if (leading) {
		entries.push(...parseLooseContent(leading, { page }));
	}

	for (let index = 0; index < sectionMatches.length; index += 1) {
		const match = sectionMatches[index];
		const sectionBodyStart = match.index + match[0].length;
		const sectionBodyEnd = sectionMatches[index + 1]?.index ?? text.length;
		const sectionBody = text.slice(sectionBodyStart, sectionBodyEnd).trim();
		const sectionEntries = parseSectionContent(sectionBody, {
			level: level + 1,
			page,
			source,
			includeSourceOnSections: false,
		});
		entries.push(buildHeadingEntry({
			type: `pf2-h${level}`,
			name: cleanInlineText(match[2]),
			source: includeSourceOnSections ? source : undefined,
			page: includeSourceOnSections ? page : undefined,
			entries: sectionEntries,
		}));
	}

	return entries;
}

function parseLooseContent(content, { page }) {
	const text = preprocessMarkdown(content).trim();
	if (!text) {
		return [];
	}

	const tokenRegex = /<aside>[\s\S]*?<\/aside>|<table>[\s\S]*?<\/table>/gi;
	const entries = [];
	let lastIndex = 0;

	for (const match of text.matchAll(tokenRegex)) {
		const lead = text.slice(lastIndex, match.index).trim();
		if (lead) {
			entries.push(...parseRichEntries(lead, { page }));
		}

		const token = match[0];
		if (/^<aside>/i.test(token)) {
			const sidebar = parseSidebar(token, { page });
			if (sidebar) {
				entries.push(sidebar);
			}
		} else {
			const table = parseHtmlTable(token, { page });
			if (table) {
				entries.push(table);
			}
		}

		lastIndex = match.index + token.length;
	}

	const tail = text.slice(lastIndex).trim();
	if (tail) {
		entries.push(...parseRichEntries(tail, { page }));
	}

	return entries;
}

function parseSidebar(asideHtml, { page }) {
	const normalized = preprocessMarkdown(asideHtml)
		.replace(/^<aside>\s*/i, "")
		.replace(/\s*<\/aside>$/i, "")
		.trim();
	if (!normalized) {
		return null;
	}

	const titleMatch = normalized.match(/^<title level="(\d+)"[^>]*>([\s\S]*?)<\/title>\s*/i);
	const sidebarName = titleMatch ? cleanInlineText(titleMatch[2]) : undefined;
	const body = titleMatch ? normalized.slice(titleMatch[0].length).trim() : normalized;
	const entries = parseLooseContent(body, { page });
	return buildHeadingEntry({
		type: "pf2-sidebar",
		name: sidebarName,
		page,
		entries,
	});
}

function addFlavorWrapper(entries) {
	if (!entries.length) {
		return entries;
	}

	const leadingEntries = [];
	let firstStructuredIndex = 0;
	while (firstStructuredIndex < entries.length && !isSectionLikeEntry(entries[firstStructuredIndex])) {
		leadingEntries.push(entries[firstStructuredIndex]);
		firstStructuredIndex += 1;
	}

	if (!leadingEntries.length) {
		return entries;
	}

	const rest = entries.slice(firstStructuredIndex);
	return [
		{
			type: "pf2-h1-flavor",
			entries: leadingEntries,
		},
		...rest,
	];
}

function isSectionLikeEntry(entry) {
	return typeof entry === "object" && entry !== null && typeof entry.type === "string";
}

function buildHeadingEntry({ type, name, source, page, entries }) {
	return removeUndefined({
		type,
		name,
		source,
		page,
		entries: entries?.length ? entries : undefined,
	});
}

function convertRuleHtmlToPseudoMarkdown(html) {
	const ruleHtml = extractRootRuleHtml(html);
	if (!ruleHtml) {
		return "";
	}

	return ruleHtml
		.replace(/<h([1-6])[^>]*class="title"[^>]*>\s*(?:<a[^>]*>)?([\s\S]*?)(?:<\/a>)?\s*<\/h\1>/gi, (_, level, label) => `<title level="${level}">${decodeHtmlEntities(label)}</title>`)
		.replace(/<div class="sources">\s*<strong>Source<\/strong>\s*([\s\S]*?)<\/div>/gi, (_, content) => `**Source** ${convertHtmlLinks(content)}`)
		.replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, url, label) => `[${decodeHtmlEntities(label)}](${url})`)
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/?(?:span|u|strong|em|i)[^>]*>/gi, "")
		.replace(/<\/?div(?:\s+class="rule")?[^>]*>/gi, "\n\n")
		.replace(/&nbsp;/gi, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function extractRootRuleHtml(html) {
	const start = html.indexOf('<div class="rule">');
	if (start < 0) {
		return "";
	}

	const divRegex = /<\/?div\b[^>]*>/gi;
	divRegex.lastIndex = start + '<div class="rule">'.length;
	let depth = 1;
	let match;
	while ((match = divRegex.exec(html))) {
		if (/^<div\b/i.test(match[0])) {
			depth += 1;
		} else {
			depth -= 1;
			if (depth === 0) {
				return html.slice(start, match.index + match[0].length);
			}
		}
	}

	return "";
}

function convertHtmlLinks(value) {
	return value.replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, url, label) => `[${decodeHtmlEntities(label)}](${url})`);
}

function decodeHtmlEntities(value) {
	return (value ?? "")
		.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
		.replace(/&quot;/gi, '"')
		.replace(/&apos;/gi, "'")
		.replace(/&rsquo;/gi, "'")
		.replace(/&lsquo;/gi, "'")
		.replace(/&rdquo;/gi, '"')
		.replace(/&ldquo;/gi, '"')
		.replace(/&ndash;/gi, "-")
		.replace(/&mdash;/gi, "-")
		.replace(/&hellip;/gi, "...")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">");
}

function scoreVariantRule(entry) {
	return JSON.stringify(entry.entries ?? []).length;
}

function makeManifestKey(name, source) {
	return `${normalizeRuleKey(name)}|${source}`;
}

function normalizeRuleKey(name) {
	return cleanInlineText(name).toLowerCase();
}

function getSearchNamesForManifestRow(row) {
	const manifestName = cleanInlineText(row.name);
	return [manifestName, ...(MANIFEST_SEARCH_NAME_OVERRIDES.get(normalizeRuleKey(manifestName)) ?? [])];
}

function getManifestSearchNames(rows) {
	return [...new Set(rows.flatMap((row) => getSearchNamesForManifestRow(row)))];
}

function resolveManifestRuleName(name) {
	return AON_TO_MANIFEST_NAME_OVERRIDES.get(cleanInlineText(name)) ?? cleanInlineText(name);
}

function chunkArray(values, size) {
	const chunks = [];
	for (let index = 0; index < values.length; index += size) {
		chunks.push(values.slice(index, index + size));
	}
	return chunks;
}
