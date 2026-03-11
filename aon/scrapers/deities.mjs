import { mkdirSync } from "node:fs";
import path from "node:path";

import {
	AON_SITE_ORIGIN,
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
	replaceAonLinks,
	writeJsonFile,
	writeMetaFile,
	fetchAllDocuments,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const DEITIES_QUERY = "category:deity AND url:/\\/Deities.aspx\\?ID=.*/";

export async function runDeityExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: DEITIES_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const deities = [];
	const deityFluff = [];
	for (const document of documents.filter((entry) => entry.type === "Deity" && entry.category === "deity")) {
		try {
			const parsed = parseDeityDocument(document, sourceRegistry);
			deities.push(parsed.deity);
			if (parsed.fluff) {
				deityFluff.push(parsed.fluff);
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

	writeJsonFile(path.join(outDir, "deities.json"), {
		_meta: {
			internalCopies: ["deity"],
		},
		deity: deities.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeJsonFile(path.join(outDir, "fluff-deities.json"), {
		_meta: {
			internalCopies: ["deityFluff"],
		},
		deityFluff: deityFluff.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeMetaFile({
		outDir,
		contentType: "deities",
		total,
		exportedEntries: deities.length,
		exportedSources: new Set(deities.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${deities.length} live AoN deity entries to ${path.join(outDir, "deities.json")}`);
}

function parseDeityDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const bodyAndHeader = splitDeitySections(markdown);
	const topHeader = parseNamedFields(bodyAndHeader.header);
	const benefits = parseNamedFields(bodyAndHeader.benefits);
	const descriptionEntries = parseRichEntries(bodyAndHeader.description);
	const category = cleanInlineText(document.deity_category ?? topHeader.category);
	const pantheonMembers = parseLinkedNames(topHeader["pantheon members"]);
	const areasOfConcern = parseCsv(document.area_of_concern ?? topHeader["area of concern"]);
	const edicts = parseCsv(document.edict ?? topHeader.edicts);
	const anathema = parseCsv(document.anathema ?? topHeader.anathema);
	const domains = parseReferenceList(document.domain_primary ?? document.domain);
	const alternateDomains = parseReferenceList(document.domain_alternate);
	const spells = parseSpellRanks(document.spell ?? [], document.spell_markdown ?? "");
	const images = parseImages(document.image);
	const alignment = parseAlignment(document.alignment, document.follower_alignment);
	const fluffEntries = descriptionEntries.length
		? [{
			type: "pf2-h2",
			name: cleanInlineText(document.name),
			page: sourceInfo.page,
			source: sourceCode,
			entries: descriptionEntries,
		}]
		: null;

	return {
		deity: removeUndefined({
			name: cleanInlineText(document.name),
			source: sourceCode,
			page: sourceInfo.page,
			remaster: document.remaster_id ? true : undefined,
			category: category || undefined,
			pantheonMembers: pantheonMembers.length ? pantheonMembers : undefined,
			areasOfConcern: areasOfConcern.length ? areasOfConcern : undefined,
			alignment,
			entries: descriptionEntries.length ? descriptionEntries : undefined,
			edicts: edicts.length ? edicts : undefined,
			anathema: anathema.length ? anathema : undefined,
			domains: domains.length ? domains : undefined,
			alternateDomains: alternateDomains.length ? alternateDomains : undefined,
			font: parseCsv(document.divine_font ?? benefits["divine font"]).map((value) => value.toLowerCase()),
			divineSanctification: parseSanctification(document.sanctification_raw ?? document.sanctification ?? benefits["divine sanctification"]),
			divineSkill: parseDivineSkill(document.skill ?? benefits["divine skill"]),
			divineAbility: parseDivineAbility(document.attribute ?? benefits["divine attribute"]),
			spells: Object.keys(spells).length ? spells : undefined,
			favoredWeapon: parseFavoredWeapon(document.favored_weapon ?? benefits["favored weapon"]),
			images: images.length ? images : undefined,
		}),
		fluff: fluffEntries ? {
			name: cleanInlineText(document.name),
			source: sourceCode,
			page: sourceInfo.page,
			entries: fluffEntries,
		} : null,
	};
}

function splitDeitySections(markdown) {
	const devoteeSplit = markdown.split(/<title level="2">Devotee Benefits<\/title>/i);
	const top = devoteeSplit[0] ?? "";
	const benefits = devoteeSplit[1] ?? "";
	const sourceIndex = top.search(/\*\*Source\*\*/i);
	const innerColumnIndex = top.indexOf('<column gap="tiny">', sourceIndex);
	const description = sourceIndex === -1 || innerColumnIndex === -1
		? ""
		: top.slice(sourceIndex, innerColumnIndex)
			.replace(/^\s*\*\*Source\*\*.*?(?:\n|$)/i, "")
			.replace(/<\/?[^>]+>/g, " ")
			.trim();
	const header = innerColumnIndex === -1 ? top : top.slice(innerColumnIndex);
	return {
		description,
		header,
		benefits,
	};
}

function parseNamedFields(content) {
	const out = {};
	for (const match of preprocessMarkdown(content).matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|<\/column>|$))/g)) {
		const key = cleanInlineText(match[1]).replace(/\[([^\]]+)\]/g, "$1").toLowerCase();
		out[key] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return out;
}

function parseCsv(value, splitter = /[,;]\s*/) {
	if (!value) {
		return [];
	}
	return String(value)
		.split(splitter)
		.map((part) => cleanInlineText(part))
		.filter(Boolean);
}

function parseLinkedNames(value) {
	if (!value) {
		return [];
	}
	return String(value)
		.split(",")
		.map((part) => cleanInlineText(part))
		.filter(Boolean);
}

function parseReferenceList(value) {
	if (!value) {
		return [];
	}
	const values = Array.isArray(value) ? value : parseCsv(value);
	return values.map((entry) => cleanInlineText(entry).toLowerCase()).filter(Boolean);
}

function parseSpellRanks(spells, markdown) {
	const out = {};
	const values = Array.isArray(spells) ? spells : [];
	for (const value of values) {
		const match = cleanInlineText(value).match(/^(\d+)(?:st|nd|rd|th)?\s+(.*)$/i);
		if (!match) {
			continue;
		}
		out[match[1]] = [...(out[match[1]] ?? []), cleanInlineText(match[2]).toLowerCase()];
	}
	if (Object.keys(out).length) {
		return out;
	}
	for (const match of preprocessMarkdown(markdown).matchAll(/\[(.*?)\]\([^)]*\)/g)) {
		const text = cleanInlineText(match[1]);
		const rankMatch = text.match(/^(\d+)(?:st|nd|rd|th)?\s+(.*)$/i);
		if (!rankMatch) {
			continue;
		}
		out[rankMatch[1]] = [...(out[rankMatch[1]] ?? []), cleanInlineText(rankMatch[2]).toLowerCase()];
	}
	return out;
}

function parseImages(images) {
	if (!Array.isArray(images) || !images.length) {
		return [];
	}
	return images.map((value) => value.startsWith("http") ? value : `${AON_SITE_ORIGIN}${value}`);
}

function parseAlignment(alignment, followerAlignment) {
	const deityAlignment = normalizeAlignmentList(alignment);
	const follower = normalizeAlignmentList(followerAlignment);
	if (!deityAlignment.length && !follower.length) {
		return undefined;
	}
	return removeUndefined({
		alignment: deityAlignment.length ? deityAlignment : undefined,
		followerAlignment: follower.length ? follower : undefined,
	});
}

function normalizeAlignmentList(value) {
	const values = Array.isArray(value) ? value : parseCsv(value);
	return values.map((entry) => cleanInlineText(entry).toLowerCase()).filter(Boolean);
}

function parseSanctification(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const tags = [];
	if (/\bholy\b/i.test(cleaned)) {
		tags.push("holy");
	}
	if (/\bunholy\b/i.test(cleaned)) {
		tags.push("unholy");
	}
	return removeUndefined({
		entry: cleaned.toLowerCase(),
		sanctification: tags.length ? tags : undefined,
	});
}

function parseDivineSkill(value) {
	const values = Array.isArray(value) ? value : parseCsv(value, "or");
	const skills = values.map((entry) => cleanInlineText(entry).toLowerCase()).filter(Boolean);
	return skills.length ? { skills } : undefined;
}

function parseDivineAbility(value) {
	const values = Array.isArray(value) ? value : parseCsv(value, "or");
	const abilities = values.map((entry) => cleanInlineText(entry).toLowerCase()).filter(Boolean);
	return abilities.length
		? {
			abilities,
			entry: Array.isArray(value) ? value.map((entry) => cleanInlineText(entry)).join(" or ") : cleanInlineText(value),
		}
		: undefined;
}

function parseFavoredWeapon(value) {
	if (!value) {
		return undefined;
	}
	const values = Array.isArray(value) ? value : parseCsv(value, "or");
	const weapons = values.map((entry) => cleanInlineText(entry).toLowerCase()).filter(Boolean);
	return removeUndefined({
		weapons: weapons.length ? weapons : undefined,
		entry: Array.isArray(value) && value.length > 1 ? value.map((entry) => replaceAonLinks(entry)).join(" or ") : undefined,
	});
}
