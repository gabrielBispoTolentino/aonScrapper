#!/usr/bin/env node

import path from "node:path";

import { parseArgs } from "./aon/core/shared.mjs";
import { runAncestryExport } from "./aon/scrapers/ancestries.mjs";
import { runActionExport } from "./aon/scrapers/actions.mjs";
import { runAfflictionExport } from "./aon/scrapers/afflictions.mjs";
import { runBackgroundExport } from "./aon/scrapers/backgrounds.mjs";
import { runAbilityExport } from "./aon/scrapers/abilities.mjs";
import { runArchetypeExport } from "./aon/scrapers/archetypes.mjs";
import { runBestiaryExport } from "./aon/scrapers/bestiary.mjs";
import { runClassExport } from "./aon/scrapers/classes.mjs";
import { runCompanionsFamiliarsExport } from "./aon/scrapers/companionsfamiliars.mjs";
import { runConditionExport } from "./aon/scrapers/conditions.mjs";
import { runDeityExport } from "./aon/scrapers/deities.mjs";
import { runDomainExport } from "./aon/scrapers/domains.mjs";
import { runFeatExport } from "./aon/scrapers/feats.mjs";
import { runHazardExport } from "./aon/scrapers/hazards.mjs";
import { runItemExport } from "./aon/scrapers/items.mjs";
import { runOptionalFeatureExport } from "./aon/scrapers/optionalfeatures.mjs";
import { runRitualExport } from "./aon/scrapers/rituals.mjs";
import { runSkillExport } from "./aon/scrapers/skills.mjs";
import { runSpellExport } from "./aon/scrapers/spells.mjs";
import { runTraitExport } from "./aon/scrapers/traits.mjs";
import { runVariantRuleExport } from "./aon/scrapers/variantrules.mjs";
import { runVehicleExport } from "./aon/scrapers/vehicles.mjs";

const EXPORTERS = new Map([
	["actions", runActionExport],
	["afflictions", runAfflictionExport],
	["abilities", runAbilityExport],
	["ancestries", runAncestryExport],
	["archetypes", runArchetypeExport],
	["backgrounds", runBackgroundExport],
	["bestiary", runBestiaryExport],
	["classes", runClassExport],
	["companionsfamiliars", runCompanionsFamiliarsExport],
	["conditions", runConditionExport],
	["deities", runDeityExport],
	["domains", runDomainExport],
	["feats", runFeatExport],
	["hazards", runHazardExport],
	["items", runItemExport],
	["optionalfeatures", runOptionalFeatureExport],
	["rituals", runRitualExport],
	["skills", runSkillExport],
	["spells", runSpellExport],
	["traits", runTraitExport],
	["variantrules", runVariantRuleExport],
	["vehicles", runVehicleExport],
]);
const REPLACE_ALL_CONTENT_TYPES = [
	"actions",
	"afflictions",
	"abilities",
	"ancestries",
	"archetypes",
	"backgrounds",
	"bestiary",
	"classes",
	"companionsfamiliars",
	"conditions",
	"deities",
	"domains",
	"feats",
	"hazards",
	"items",
	"optionalfeatures",
	"rituals",
	"skills",
	"spells",
	"traits",
	"variantrules",
	"vehicles",
];
const DEFAULT_REPLACE_ALL_DIR = path.resolve("aon-parallel-data");

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exitCode = 1;
});

async function main() {
	const { positionals, options } = parseArgs(process.argv.slice(2));
	const [contentType] = positionals;
	if (options.replaceall || options["replace-all"]) {
		await runReplaceAll(options);
		return;
	}

	const exporter = EXPORTERS.get(contentType);

	if (!exporter) {
		printUsage(contentType ? `Unsupported content type: ${contentType}` : null);
		process.exitCode = 1;
		return;
	}

	await exporter(options);
}

async function runReplaceAll(options) {
	const outDir = path.resolve(typeof options.out === "string" ? options.out : DEFAULT_REPLACE_ALL_DIR);
	const sharedOptions = {
		...options,
		out: outDir,
	};
	delete sharedOptions.replaceall;
	delete sharedOptions["replace-all"];

	for (const contentType of REPLACE_ALL_CONTENT_TYPES) {
		console.log(`\n[replaceall] Exporting ${contentType} to ${outDir}`);
		const exporter = EXPORTERS.get(contentType);
		await exporter(sharedOptions);
	}

	console.log(`\n[replaceall] Finished replacing supported scraped data in ${outDir}`);
}

function printUsage(errorMessage) {
	if (errorMessage) {
		console.error(errorMessage);
		console.error("");
	}

	console.error("Usage: node scripts/export-aon-data.mjs <content-type> [--out <path>] [--pageSize <n>] [--limit <n>] [--sources <code,code>]");
	console.error("   or: node scripts/export-aon-data.mjs -replaceall [--out <path>] [--pageSize <n>] [--limit <n>]");
	console.error("");
	console.error("Supported content types: actions, afflictions, abilities, ancestries, archetypes, backgrounds, bestiary, classes, companionsfamiliars, conditions, deities, domains, feats, hazards, items, optionalfeatures, rituals, skills, spells, traits, variantrules, vehicles");
}
