#!/usr/bin/env node
/**
 * Turn a captured Anthropic /v1/messages request from the real Claude Code into a wire profile.
 *
 *   node scripts/profile-from-capture.mjs capture.json --id claude-code-2.1.337
 *
 * A capture is any JSON file shaped like `{ "headers": {...}, "body": {...} | "{...}" }`, such as the
 * output of /tmp/wire-dump.ts or of a proxy that logs one request. Only the parts a relay
 * fingerprints are kept: the CLI identity headers, the system blocks and the tool definitions.
 * Everything session-scoped (ids, cookies, auth) and connection-scoped (host, content-length) is dropped.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const IDENTITY_HEADERS = [
	/^user-agent$/,
	/^x-app$/,
	/^anthropic-beta$/,
	/^anthropic-dangerous-direct-browser-access$/,
	/^anthropic-version$/,
	/^x-stainless-/,
];

function fail(message) {
	console.error(`profile-from-capture: ${message}`);
	process.exit(1);
}

function parseArgs(argv) {
	let capture;
	let id;
	let out;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--id") id = argv[++i];
		else if (arg === "--out") out = argv[++i];
		else if (arg.startsWith("-")) fail(`unknown flag ${arg}`);
		else if (capture === undefined) capture = arg;
		else fail(`unexpected argument ${arg}`);
	}
	if (capture === undefined) fail("usage: profile-from-capture.mjs <capture.json> --id <profile-id> [--out <file>]");
	if (id === undefined) fail("--id is required");
	if (!/^[a-z0-9][a-z0-9.-]*$/.test(id)) fail(`--id must be lowercase letters, digits, dots and dashes, got "${id}"`);
	return { capture, id, out };
}

const { capture: capturePath, id, out } = parseArgs(process.argv.slice(2));
const capture = JSON.parse(readFileSync(capturePath, "utf8"));
if (capture === null || typeof capture !== "object") fail(`${capturePath}: not a JSON object`);
const body = typeof capture.body === "string" ? JSON.parse(capture.body) : capture.body;
if (body === null || typeof body !== "object") fail(`${capturePath}: no request body`);

const rawHeaders = capture.headers;
if (rawHeaders === null || typeof rawHeaders !== "object") fail(`${capturePath}: no headers`);

const headers = {};
for (const [name, value] of Object.entries(rawHeaders)) {
	const lower = name.toLowerCase();
	if (typeof value !== "string") continue;
	if (!IDENTITY_HEADERS.some((pattern) => pattern.test(lower))) continue;
	headers[lower] = value;
}

const userAgent = headers["user-agent"];
if (userAgent === undefined) fail("capture has no user-agent header, so it did not come from a CLI");
const version = /^claude-cli\/(\d+\.\d+\.\d+)/.exec(userAgent)?.[1];
if (version === undefined) fail(`user-agent "${userAgent}" is not a Claude Code CLI identity`);
if (headers["anthropic-beta"] === undefined) fail("capture has no anthropic-beta header");

const system = body.system;
if (!Array.isArray(system) || system.length === 0) fail("capture body has no system blocks");
for (const block of system) {
	if (block?.type !== "text" || typeof block.text !== "string" || block.text.length === 0) {
		fail("every capture system block must be a non-empty text block");
	}
}

const tools = body.tools;
if (!Array.isArray(tools) || tools.length === 0) fail("capture body has no tools");
for (const tool of tools) {
	if (typeof tool?.name !== "string" || typeof tool?.description !== "string" || tool?.input_schema === undefined) {
		fail("every capture tool needs a name, a description and an input_schema");
	}
}

const profile = { id, version, headers, system, tools };
const target = out ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "profiles", `${id}.json`);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify(profile, null, "\t")}\n`);
console.log(
	`${target}: ${id} (Claude Code ${version}, ${Object.keys(headers).length} headers, ${system.length} system blocks, ${tools.length} tools)`,
);
