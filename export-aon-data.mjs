#!/usr/bin/env node

import { parseArgs } from "./aon/core/shared.mjs";
import { runAncestryExport } from "./aon/scrapers/ancestries.mjs";
import { runBackgroundExport } from "./aon/scrapers/backgrounds.mjs";
import { runBestiaryExport } from "./aon/scrapers/bestiary.mjs";
import { runClassExport } from "./aon/scrapers/classes.mjs";

const EXPORTERS = new Map([
	["ancestries", runAncestryExport],
	["backgrounds", runBackgroundExport],
	["bestiary", runBestiaryExport],
	["classes", runClassExport],
]);

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exitCode = 1;
});

async function main() {
	const { positionals, options } = parseArgs(process.argv.slice(2));
	const [contentType] = positionals;
	const exporter = EXPORTERS.get(contentType);

	if (!exporter) {
		printUsage(contentType ? `Unsupported content type: ${contentType}` : null);
		process.exitCode = 1;
		return;
	}

	await exporter(options);
}

function printUsage(errorMessage) {
	if (errorMessage) {
		console.error(errorMessage);
		console.error("");
	}

	console.error("Usage: node scripts/export-aon-data.mjs <content-type> [--out <path>] [--pageSize <n>] [--limit <n>] [--sources <code,code>]");
	console.error("");
	console.error("Supported content types: ancestries, backgrounds, bestiary, classes");
}
