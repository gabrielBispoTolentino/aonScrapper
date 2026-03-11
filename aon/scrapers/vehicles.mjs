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
	removeUndefined,
	writeJsonFile,
	writeMetaFile,
} from "../core/shared.mjs";

const VEHICLES_QUERY = "category:vehicle AND url:/\\/Vehicles.aspx\\?ID=.*/";

export async function runVehicleExport(options = {}) {
	const outDir = path.resolve(options.out ?? DEFAULT_OUTPUT_DIR);
	const pageSize = parsePositiveInteger(options.pageSize, "--pageSize", DEFAULT_PAGE_SIZE);
	const limit = options.limit ? parsePositiveInteger(options.limit, "--limit") : null;

	const sourceRegistry = loadSourceRegistry(SOURCE_DATA_PATH);
	mkdirSync(outDir, { recursive: true });
	const { documents, total } = await fetchAllDocuments({
		query: VEHICLES_QUERY,
		pageSize,
		limit,
	});

	const parseFailures = [];
	const vehicles = [];
	for (const document of documents.filter((entry) => entry.type === "Vehicle" && entry.category === "vehicle")) {
		try {
			vehicles.push(parseVehicleDocument(document, sourceRegistry));
		} catch (error) {
			parseFailures.push({
				name: document.name,
				sourceName: document.primary_source ?? document.source?.[0] ?? "Unknown Source",
				url: document.url ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	writeJsonFile(path.join(outDir, "vehicles.json"), {
		vehicle: vehicles.sort(sortByNameSourcePage),
	});
	writeMetaFile({
		outDir,
		contentType: "vehicles",
		total,
		exportedEntries: vehicles.length,
		exportedSources: new Set(vehicles.map((entry) => entry.source)).size,
		sourceRows: sourceRegistry.getRows(),
		generatedSourceRows: sourceRegistry.getGeneratedRows(),
		parseFailures,
	});

	console.log(`Wrote ${vehicles.length} live AoN vehicle entries to ${path.join(outDir, "vehicles.json")}`);
}

function parseVehicleDocument(document, sourceRegistry) {
	const sourceInfo = parseSourceInfo(document);
	const sourceCode = sourceRegistry.resolve(sourceInfo.sourceName);
	const markdown = preprocessMarkdown(document.markdown ?? "");
	const traits = [
		...(document.rarity && document.rarity !== "common" ? [cleanInlineText(document.rarity).toLowerCase()] : []),
		...((document.size ?? []).map((value) => cleanInlineText(value).toLowerCase())),
		...parseTraitLabels(markdown.match(/<traits>([\s\S]*?)<\/traits>/i)?.[1] ?? ""),
	];
	const columns = [...markdown.matchAll(/<column gap="tiny">([\s\S]*?)<\/column>/gi)].map((match) => match[1].trim());
	const movementColumn = columns.at(-1) ?? "";
	const abilities = parseVehicleAbilities(movementColumn);

	return removeUndefined({
		name: cleanInlineText(document.name),
		source: sourceCode,
		page: sourceInfo.page,
		level: typeof document.level === "number" ? document.level : undefined,
		traits: [...new Set(traits)].filter(Boolean),
		price: parsePriceValue(document.price, document.price_raw),
		entries: extractVehicleDescription(markdown),
		space: parseSpace(document.space),
		crew: parseCrew(document.crew),
		passengers: asNumber(document.passengers),
		pilotingCheck: parsePilotingChecks(document.piloting_check_markdown ?? document.piloting_check),
		defenses: parseVehicleDefenses(document),
		weaknesses: parseAmountEntries(document.weakness_raw),
		speed: parseVehicleSpeeds(document.speed_raw ?? document.speed_markdown),
		collision: parseCollision(movementColumn),
		abilities: abilities.length ? { bot: abilities } : undefined,
		passengersNote: parsePassengersNote(document.passengers_raw),
		remaster: isRemasterSource(document.primary_source) ? true : undefined,
	});
}

function extractVehicleDescription(markdown) {
	const segments = markdown.split(/\n---\n/).map((value) => value.trim()).filter(Boolean);
	const out = [];
	for (const segment of segments) {
		if (/^<title/i.test(segment) || /^<traits>/i.test(segment) || /^<column gap="tiny">/i.test(segment)) {
			continue;
		}
		const cleaned = cleanParagraph(segment.replace(/<\/?[^>]+>/g, " "));
		if (cleaned) {
			out.push(cleaned);
		}
	}
	return out.length ? out : undefined;
}

function parseSpace(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const out = {};
	for (const match of cleaned.matchAll(/(\d+)\s+feet\s+(long|wide|high)/gi)) {
		out[match[2].toLowerCase()] = {
			number: Number(match[1]),
			unit: "feet",
		};
	}
	return Object.keys(out).length ? out : undefined;
}

function parseCrew(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	return cleaned
		.split(/\s*,\s*/)
		.map((part) => {
			const match = part.match(/^(\d+)\s+(.+)$/);
			if (!match) {
				return null;
			}
			const rawType = cleanInlineText(match[2]);
			const type = rawType
				.replace(/^other\s+/i, "")
				.replace(/s$/i, "")
				.toLowerCase();
			return removeUndefined({
				type,
				number: Number(match[1]),
				entry: /^other\s+/i.test(rawType) || /s$/i.test(rawType) ? rawType : undefined,
			});
		})
		.filter(Boolean);
}

function parsePilotingChecks(value) {
	const cleaned = value ?? "";
	if (!cleaned) {
		return undefined;
	}
	const matches = [...cleaned.matchAll(/\[([^\]]+)\]\([^)]*\)\s*\(DC\s*(\d+)\)/gi)]
		.map((match) => ({
			skill: cleanInlineText(match[1]),
			dc: Number(match[2]),
		}));
	return matches.length ? matches : undefined;
}

function parseVehicleDefenses(document) {
	const out = removeUndefined({
		ac: document.ac !== undefined ? { default: Number(document.ac) } : undefined,
		savingThrows: document.fortitude_save !== undefined ? { fort: Number(document.fortitude_save) } : undefined,
		hardness: document.hardness !== undefined ? { default: Number(document.hardness) } : undefined,
		hp: document.hp !== undefined ? { default: Number(document.hp) } : undefined,
		bt: parseBrokenThreshold(document.text),
		immunities: parseSimpleList(document.immunity_markdown ?? document.immunity?.[0]),
		resistances: parseResistanceList(document.resistance_raw ?? document.resistance_markdown),
	});
	return Object.keys(out).length ? out : undefined;
}

function parseBrokenThreshold(text) {
	const match = cleanInlineText(text).match(/\bBT\s*(\d+)/i);
	return match ? { default: Number(match[1]) } : undefined;
}

function parseSimpleList(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const items = cleaned.split(/\s*,\s*/).map((part) => cleanInlineText(part).toLowerCase()).filter(Boolean);
	return items.length ? items : undefined;
}

function parseAmountEntries(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	return cleaned.split(/\s*,\s*/).map((part) => {
		const match = part.match(/^(\d+)\s+([A-Za-z ]+?)(?:\s+(until broken))?$/i);
		if (!match) {
			return { name: cleaned.toLowerCase() };
		}
		return removeUndefined({
			name: cleanInlineText(match[2]).toLowerCase(),
			amount: Number(match[1]),
			note: match[3] ? cleanInlineText(match[3]).toLowerCase() : undefined,
		});
	});
}

function parseResistanceList(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	return cleaned.split(/\s*,\s*/).map((part) => cleanInlineText(part).toLowerCase()).filter(Boolean);
}

function parseVehicleSpeeds(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	return splitOutsideParentheses(cleaned, ",").map((part) => {
		const match = part.match(/^(?:(\w+)\s+)?(\d+)\s+feet(?:\s+\(([^)]+)\))?$/i);
		if (match) {
			return removeUndefined({
				type: match[1] ? cleanInlineText(match[1]).toLowerCase() : "walk",
				speed: Number(match[2]),
				note: match[3] ? cleanParagraph(match[3]).toLowerCase() : undefined,
			});
		}
		return {
			type: "special",
			entry: cleaned,
		};
	});
}

function parseCollision(content) {
	const cleaned = cleanInlineText(content);
	const match = cleaned.match(/\bCollision\b\s*([0-9d+ -]+(?:\s+and\s+[0-9d+ -]+)?(?:\s+[A-Za-z]+)?)\s*\(DC\s*(\d+)\)/i);
	return match ? {
		damage: annotateDice(match[1].trim()),
		dc: Number(match[2]),
	} : undefined;
}

function parseVehicleAbilities(content) {
	const cleaned = content
		.replace(/^\s*\*\*Speed\*\*[\s\S]*?(?=\n\s*\*\*Collision\*\*|\*\*Collision\*\*)/i, "")
		.replace(/^\s*\*\*Collision\*\*[\s\S]*?(?=(?:\s+\*\*[^*]+\*\*|$))/i, "")
		.replace(/\s+\*\*/g, "\n**")
		.trim();
	if (!cleaned) {
		return [];
	}

	const out = [];
	for (const match of cleaned.matchAll(/(?:^|\n)\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\*\*[^*]+\*\*|$))/g)) {
		let text = match[2].trim();
		const activityMatch = text.match(/^(\[\[ACTION:[^\]]+\]\])\s*([\s\S]*)$/);
		const activity = activityMatch ? parseActivityMarker(activityMatch[1]) ?? undefined : undefined;
		text = activityMatch ? activityMatch[2].trim() : text;

		const traitMatch = text.match(/^\(([^()]+)\)\s*([\s\S]*)$/);
		const maybeTraits = traitMatch?.[1]?.split(/\s*,\s*/).map((value) => cleanInlineText(value).toLowerCase()).filter(Boolean) ?? [];
		const traits = traitMatch && maybeTraits.every((value) => /^[a-z-]+$/.test(value)) ? maybeTraits : undefined;
		const body = traits ? traitMatch[2].trim() : text;
		const frequency = extractLabeledField("Frequency", body);
		const trigger = extractLabeledField("Trigger", frequency.rest);
		const requirements = extractLabeledField("Requirements", trigger.rest);

		out.push(removeUndefined({
			name: cleanInlineText(match[1]),
			activity,
			traits,
			frequency: parseFrequency(frequency.value),
			trigger: trigger.value,
			requirements: requirements.value,
			entries: [cleanParagraph(requirements.rest)],
		}));
	}
	return out.filter((entry) => entry.entries?.length);
}

function extractLabeledField(label, text) {
	const regex = new RegExp(`\\*\\*${label}\\*\\*\\s*([\\s\\S]*?)(?=(?:\\s*\\*\\*(?:Frequency|Trigger|Requirements)\\*\\*|$))`, "i");
	const match = text.match(regex);
	if (!match) {
		return {
			value: undefined,
			rest: text,
		};
	}
	return {
		value: cleanParagraph(match[1]),
		rest: text.replace(match[0], "").trim(),
	};
}

function parseFrequency(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const match = cleaned.match(/once per (\d+)\s+(\w+)/i);
	if (match) {
		return {
			number: 1,
			interval: Number(match[1]),
			unit: singularize(match[2]),
		};
	}
	return { special: cleaned };
}

function parsePassengersNote(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned || /^\d+$/.test(cleaned)) {
		return undefined;
	}
	return cleaned;
}

function parsePriceValue(rawPrice, headerPrice) {
	const parsedHeaderPrice = parsePriceText(headerPrice);
	if (parsedHeaderPrice) {
		return parsedHeaderPrice;
	}
	if (typeof rawPrice === "number") {
		return convertCopperToPrice(rawPrice);
	}
	return undefined;
}

function parsePriceText(value) {
	const cleaned = cleanInlineText(value);
	if (!cleaned) {
		return undefined;
	}
	const match = cleaned.match(/(\d[\d,]*)\s*(cp|sp|gp|pp)/i);
	return match ? {
		amount: Number(match[1].replace(/,/g, "")),
		coin: match[2].toLowerCase(),
	} : undefined;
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

function annotateDice(value) {
	return cleanInlineText(value).replace(/\b(\d+d\d+(?:[+-]\d+)?)\b/gi, "{@dice $1}");
}

function singularize(value) {
	return cleanInlineText(value).toLowerCase().replace(/s$/, "");
}

function asNumber(value) {
	if (typeof value === "number") {
		return value;
	}
	const match = cleanInlineText(value).match(/\d+/);
	return match ? Number(match[0]) : undefined;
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

function sortByNameSourcePage(left, right) {
	return left.name.localeCompare(right.name, "en", { sensitivity: "base" })
		|| left.source.localeCompare(right.source, "en", { sensitivity: "base" })
		|| (left.page ?? 0) - (right.page ?? 0);
}
