import path from "node:path";

import {
	DEFAULT_OUTPUT_DIR,
	DEFAULT_PAGE_SIZE,
	SOURCE_DATA_PATH,
	cleanInlineText,
	cleanOutputFiles,
	cleanParagraph,
	fetchAllDocuments,
	loadSourceRegistry,
	parseActivityMarker,
	parsePositiveInteger,
	parseSourceInfo,
	parseTraitLabels,
	preprocessMarkdown,
	removeUndefined,
	unique,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";
import { parseRichEntries } from "../core/rich-text.mjs";

const ITEMS_QUERY = "url:/\\/Equipment.aspx\\?ID=.*/ OR url:/\\/Armor.aspx\\?ID=.*/ OR url:/\\/Weapons.aspx\\?ID=.*/";
const MATERIAL_TRAITS = new Set(["magical", "invested", "alchemical", "consumable", "focused", "cursed", "artifact", "apex"]);

export async function runItemExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	const { documents, total } = await fetchAllDocuments({
		query: ITEMS_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const items = [];
	const baseitems = [];
	for (const document of documents.filter((doc) => doc.category !== "category-page" && doc.type === "Item")) {
		try {
			const parsed = parseItemDocument(document, sourceRegistry);
			if (parsed.isBaseItem) {
				baseitems.push(parsed.entry);
			} else {
				items.push(parsed.entry);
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

	const result = writeItemOutput({
		items,
		baseitems,
		outDir,
		total,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${result.filesWritten} files with ${result.recordCount} live AoN item entries to ${result.outputDir}`);
}

function parseItemDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const titleInfo = parseItemTitle(markdown);
	const traits = parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? "");
	const header = parseItemHeader(markdown);
	const variants = parseItemVariants(markdown);
	const baseEntries = parseItemMainEntries(markdown);
	const activate = parseActivateBlock(header.activate ?? "", baseEntries);
	const categoryInfo = inferItemCategory(document, traits, variants.length);
	const entry = removeUndefined({
		name: cleanInlineText(document.name ?? "") || titleInfo.name,
		source: sourceCode,
		page: sourceInfo.page,
		equipment: isEquipmentItem(document, traits) ? true : undefined,
		type: categoryInfo.type,
		level: titleInfo.levelText ?? normalizeItemLevel(document.level),
		traits: traits.length ? traits : undefined,
		price: parsePriceValue(document.price, header.price),
		usage: header.usage,
		bulk: normalizeBulk(document.bulk, header.bulk),
		activate,
		hands: normalizeHands(document.hands),
		category: categoryInfo.category,
		subCategory: categoryInfo.subCategory,
		entries: baseEntries.length ? baseEntries : undefined,
		armorData: parseArmorData(document, header),
		weaponData: parseWeaponData(document),
		shieldData: parseShieldData(baseEntries),
		access: header.access,
		generic: variants.length ? "G" : undefined,
		variants: variants.length ? variants : undefined,
		remaster: document.remaster_id || /player core|gm core|monster core|npc core/i.test(document.primary_source ?? "") ? true : undefined,
	});

	return {
		entry,
		isBaseItem: isBaseItemDocument(document, traits, categoryInfo, variants.length),
	};
}

function parseItemTitle(markdown) {
	const titleMatch = markdown.match(/<title[^>]*right="([^"]+)"[\s\S]*?>\s*(?:\[[^\]]+\]\([^)]+\))?([\s\S]*?)<\/title>/i);
	const rightText = cleanInlineText(titleMatch?.[1] ?? "");
	const levelMatch = rightText.match(/(?:Item|Weapon|Armor)\s+(.+)$/i);
	return {
		name: undefined,
		levelText: levelMatch ? normalizeTitleLevel(levelMatch[1]) : undefined,
	};
}

function parseItemHeader(markdown) {
	const column = markdown.match(/<column[^>]*>([\s\S]*?)<\/column>/i)?.[1] ?? "";
	const out = {};
	for (const match of column.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|$))/g)) {
		out[cleanInlineText(match[1]).toLowerCase()] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return removeUndefined({
		access: out.access,
		activate: out.activate,
		bulk: out.bulk,
		price: out.price,
		usage: out.usage,
	});
}

function parseItemMainEntries(markdown) {
	const body = markdown.match(/<\/column>\s*---\s*([\s\S]*)$/i)?.[1] ?? "";
	const firstVariantIndex = body.search(/<title level="2"/i);
	const main = firstVariantIndex === -1 ? body : body.slice(0, firstVariantIndex);
	return parseRichEntries(main);
}

function parseItemVariants(markdown) {
	const body = markdown.match(/<\/column>\s*---\s*([\s\S]*)$/i)?.[1] ?? "";
	const variants = [];
	for (const block of [...body.matchAll(/<title level="2"[^>]*right="([^"]+)"[\s\S]*?>([^<]+)<\/title>\s*<traits>[\s\S]*?<\/traits>\s*<column[^>]*>([\s\S]*?)<\/column>(?:\s*---\s*([\s\S]*?))?(?=(?:<title level="2"|$))/gi)]) {
		const fullName = cleanInlineText(block[2]);
		const variantHeader = parseVariantHeader(block[3]);
		const variantBody = parseRichEntries(block[4] ?? "");
		variants.push(removeUndefined({
			variantType: inferVariantType(fullName),
			name: fullName !== inferBaseName(fullName) ? fullName : undefined,
			level: normalizeTitleLevel(block[1]),
			price: parsePriceText(variantHeader.price),
			bulk: normalizeBulk(undefined, variantHeader.bulk),
			entries: variantBody.length ? variantBody : undefined,
		}));
	}
	return variants;
}

function parseVariantHeader(content) {
	const out = {};
	for (const match of content.matchAll(/\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\*\*[^*]+\*\*|<\/row>|$))/g)) {
		out[cleanInlineText(match[1]).toLowerCase()] = cleanInlineText(match[2].replace(/<\/?[^>]+>/g, " "));
	}
	return {
		price: out.price,
		bulk: out.bulk,
	};
}

function inferItemCategory(document, traits, hasVariants) {
	if (document.category === "weapon") {
		return {
			type: "Item",
			category: "Weapon",
			subCategory: titleCase(document.weapon_category),
		};
	}

	if (document.category === "armor") {
		return {
			type: "Item",
			category: "Armor",
			subCategory: titleCase(document.armor_category),
		};
	}

	if (/material/i.test(document.item_category ?? "")) {
		return {
			type: "Material",
			category: "Material",
		};
	}

	const itemSubcategory = cleanInlineText(document.item_subcategory ?? "");
	const itemCategory = cleanInlineText(document.item_category ?? "");
	if (/potion/i.test(itemSubcategory)) {
		return { type: "Item", category: "Potion" };
	}
	if (/bomb/i.test(itemSubcategory)) {
		return { type: "Item", category: "Bomb" };
	}
	if (/talisman/i.test(itemSubcategory)) {
		return { type: "Item", category: "Talisman" };
	}
	if (/worn/i.test(itemCategory)) {
		return { type: "Item", category: "Worn" };
	}
	if (/shield/i.test(itemCategory)) {
		return { type: "Item", category: "Shield" };
	}
	if (/weapon/i.test(itemCategory)) {
		return { type: "Item", category: "Weapon" };
	}

	return {
		type: "Item",
		category: itemSubcategory ? singularizeCategory(itemSubcategory) : itemCategory || "Item",
	};
}

function parseArmorData(document) {
	if (document.category !== "armor" && !/armor|barding/i.test(document.item_category ?? document.item_subcategory ?? "")) {
		return undefined;
	}
	const data = removeUndefined({
		group: document.armor_group ? cleanInlineText(document.armor_group) : undefined,
		ac: asNumber(document.ac),
		dexCap: asNumber(document.dex_cap),
		str: asNumber(document.strength),
		checkPen: normalizePenalty(document.check_penalty),
		speedPen: normalizeFeetPenalty(document.speed_penalty),
	});
	return Object.keys(data).length ? data : undefined;
}

function parseWeaponData(document) {
	if (document.category !== "weapon" && !/weapon/i.test(document.item_category ?? "")) {
		return undefined;
	}
	const damageType = normalizeDamageType(document.damage_type?.[0]);
	const data = removeUndefined({
		damage: document.damage ? cleanInlineText(document.damage).split(/\s+/)[0] : undefined,
		damageType,
		ammunition: document.ammunition ? cleanInlineText(document.ammunition) : cleanInlineText(document.ammunition_markdown ?? "").replace(/\s+/g, " "),
		reload: asNumber(document.reload),
		range: asNumber(document.range),
		group: document.weapon_group ? cleanInlineText(document.weapon_group) : undefined,
	});
	return Object.keys(data).length ? data : undefined;
}

function parseShieldData(entries) {
	if (!entries.length) {
		return undefined;
	}
	const joined = JSON.stringify(entries);
	const match = joined.match(/Hardness (\d+), HP (\d+), BT (\d+)/i);
	if (!match) {
		return undefined;
	}
	return {
		hardness: Number(match[1]),
		hp: Number(match[2]),
		bt: Number(match[3]),
	};
}

function parseActivateBlock(headerText, entries) {
	const inline = cleanInlineText(headerText);
	if (inline) {
		return parseActivateText(inline);
	}

	for (const entry of entries) {
		if (typeof entry !== "string" || !entry.startsWith("{@b Activate")) {
			continue;
		}
		return parseActivateText(entry.replace("{@b Activate", "Activate"));
	}

	return undefined;
}

function parseActivateText(value) {
	const cleaned = cleanInlineText(value).replace(/^Activate[—-]?/i, "").trim();
	if (!cleaned) {
		return undefined;
	}

	const activityMatch = cleaned.match(/^([^;]+?)(?=(?:envision|command|interact|Strike|$))/i);
	const components = [];
	for (const component of ["envision", "command", "Interact", "Strike"]) {
		if (new RegExp(`\\b${component}\\b`, "i").test(cleaned)) {
			components.push(component === "Strike" ? "{@action Strike}" : component.toLowerCase());
		}
	}

	return removeUndefined({
		activity: activityMatch ? parseActivityMarker(`[[ACTION:${activityMatch[1].trim()}]]`) : undefined,
		components: components.length ? components : undefined,
	});
}

function parsePriceValue(rawPrice, headerPrice) {
	if (typeof rawPrice === "number") {
		return convertCopperToPrice(rawPrice);
	}
	return parsePriceText(headerPrice);
}

function parsePriceText(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	if (/^[-—]+$/.test(cleaned)) {
		return undefined;
	}
	const parts = [...cleaned.matchAll(/(\d[\d,]*)\s*(cp|sp|gp|pp)/gi)];
	if (!parts.length) {
		return { note: cleaned };
	}
	const amount = Number(parts[0][1].replace(/,/g, ""));
	const coin = parts[0][2].toLowerCase();
	const note = cleaned.replace(parts[0][0], "").replace(/^[,;]\s*/, "").trim();
	return removeUndefined({
		amount,
		coin,
		note: note || undefined,
	});
}

function convertCopperToPrice(value) {
	if (value % 1000 === 0) {
		return { amount: value / 1000, coin: "pp" };
	}
	if (value % 100 === 0) {
		return { amount: value / 100, coin: "gp" };
	}
	if (value % 10 === 0) {
		return { amount: value / 10, coin: "sp" };
	}
	return { amount: value, coin: "cp" };
}

function normalizeBulk(rawBulk, headerBulk) {
	const bulk = rawBulk ?? headerBulk;
	if (bulk === undefined || bulk === null || bulk === "") {
		return undefined;
	}
	if (bulk === 0) {
		return "—";
	}
	if (bulk === 0.1) {
		return "L";
	}
	if (typeof bulk === "string") {
		const cleaned = cleanInlineText(bulk).replace(/ft\./gi, "ft.");
		return /^[-—]+$/.test(cleaned) ? undefined : cleaned;
	}
	return bulk;
}

function normalizeHands(value) {
	if (value === undefined || value === null || value === "") {
		return undefined;
	}
	return typeof value === "number" ? value : cleanInlineText(value);
}

function normalizeDamageType(value) {
	const cleaned = cleanInlineText(value);
	if (/bludgeoning/i.test(cleaned)) {
		return "B";
	}
	if (/piercing/i.test(cleaned)) {
		return "P";
	}
	if (/slashing/i.test(cleaned)) {
		return "S";
	}
	if (/modular/i.test(cleaned)) {
		return "modular";
	}
	return cleaned ? cleaned[0]?.toUpperCase() : undefined;
}

function normalizeTitleLevel(value) {
	const cleaned = cleanInlineText(value);
	return /^\d+\+$/.test(cleaned) ? cleaned : asNumber(cleaned) ?? cleaned;
}

function normalizeItemLevel(value) {
	return value === undefined || value === null ? undefined : value;
}

function normalizePenalty(value) {
	const number = asNumber(value);
	return number === null ? undefined : Math.abs(number);
}

function normalizeFeetPenalty(value) {
	const number = asNumber(value);
	return number === null ? undefined : Math.abs(number);
}

function asNumber(value) {
	if (value === undefined || value === null || value === "") {
		return null;
	}
	if (typeof value === "number") {
		return value;
	}
	const match = cleanInlineText(String(value)).match(/-?\d+/);
	return match ? Number(match[0]) : null;
}

function isBaseItemDocument(document, traits, categoryInfo, variantCount) {
	if (variantCount) {
		return false;
	}
	if (document.category === "weapon" || document.category === "armor") {
		return true;
	}
	if (categoryInfo.category === "Shield" && !traits.some((trait) => MATERIAL_TRAITS.has(trait))) {
		return true;
	}
	return false;
}

function isEquipmentItem(document, traits) {
	return document.category === "weapon"
		|| document.category === "armor"
		|| (!traits.some((trait) => MATERIAL_TRAITS.has(trait)) && !/specific magic/i.test(document.item_subcategory ?? ""));
}

function inferVariantType(name) {
	const cleaned = cleanInlineText(name);
	const match = cleaned.match(/\(([^)]+)\)$/);
	return match ? cleanInlineText(match[1]).toLowerCase() : cleaned.toLowerCase();
}

function inferBaseName(name) {
	return cleanInlineText(name).replace(/\s+\([^)]+\)$/, "");
}

function singularizeCategory(value) {
	return cleanInlineText(value)
		.replace(/^Other\s+/i, "")
		.replace(/ Items$/i, "")
		.replace(/s$/i, "");
}

function titleCase(value) {
	return value ? cleanInlineText(value).replace(/\b([a-z])/g, (match) => match.toUpperCase()) : undefined;
}

function writeItemOutput({ items, baseitems, outDir, total, sourceRows, generatedSourceRows, parseFailures }) {
	const itemsDir = path.join(outDir, "items");
	cleanOutputFiles(itemsDir, /^items-.*\.json$/i);

	const grouped = new Map();
	for (const item of items) {
		if (!grouped.has(item.source)) {
			grouped.set(item.source, []);
		}
		grouped.get(item.source).push(item);
	}

	const sourceCodes = [...grouped.keys()].sort((left, right) => left.localeCompare(right, "en", { numeric: true, sensitivity: "base" }));
	const index = {};
	for (const sourceCode of sourceCodes) {
		const fileName = `items-${sourceCode.toLowerCase()}.json`;
		index[sourceCode] = fileName;
		writeJsonFile(path.join(itemsDir, fileName), {
			item: grouped.get(sourceCode).sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
		});
	}

	writeJsonFile(path.join(itemsDir, "index.json"), index);
	writeJsonFile(path.join(itemsDir, "baseitems.json"), {
		baseitem: baseitems.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })),
	});
	writeMetaFile({
		outDir,
		contentType: "items",
		total,
		exportedEntries: items.length + baseitems.length,
		exportedSources: sourceCodes.length,
		sourceRows,
		generatedSourceRows,
		parseFailures,
	});

	return {
		filesWritten: sourceCodes.length + 4,
		recordCount: items.length + baseitems.length,
		outputDir: itemsDir,
	};
}
