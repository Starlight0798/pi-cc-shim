/**
 * Wire profile: the request shape a relay fingerprint check compares against, captured from one real Claude Code run.
 *
 * A relay that only admits Claude Code traffic can check headers (user-agent and the x-stainless-* versions), the
 * anthropic-beta list, the system blocks, the tool definitions, or the aggregate of all of them. Measured against
 * 4router: parts are tolerated on their own, while a request whose system blocks and tools both differ from Claude
 * Code is rejected, so a profile carries the captured system blocks and tools verbatim and replaces pi's.
 *
 * Profiles are data, never code: `node scripts/profile-from-capture.mjs capture.json --id claude-code-2.1.x` writes
 * a new file under profiles/, and that file is all a version bump needs.
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ShimConfig } from "./config.ts";
import { isRecord, type TextBlock, type ToolDefinition } from "./types.ts";

export interface WireProfile {
	readonly id: string;
	/** Claude Code version parsed out of the captured user-agent */
	readonly version: string;
	/** Identity headers applied over pi's own; anthropic-beta is included so the SDK forwards the captured list verbatim */
	readonly headers: Readonly<Record<string, string>>;
	/** Captured system blocks, cache_control included, replacing whatever pi built */
	readonly system: readonly TextBlock[];
	/** Captured tool definitions, verbatim, replacing pi's tools */
	readonly tools: readonly ToolDefinition[];
	/** Tool names the relay accepts, derived from the captured tools */
	readonly toolAllowlist: readonly string[];
}

export interface EffectiveWire {
	readonly profile: WireProfile;
	readonly headers: Record<string, string>;
}

/** profiles/ next to the package root; a capture script writes here */
export const PROFILE_DIR = fileURLToPath(new URL("../profiles/", import.meta.url));

function invalid(path: string, reason: string): never {
	throw new Error(`cc-shim profile ${path}: ${reason}`);
}

function parseProfile(path: string, expectedId: string): WireProfile {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		invalid(path, `not readable JSON (${(error as Error).message})`);
	}
	if (!isRecord(data)) invalid(path, "expected a JSON object");

	const { id, version, headers, system, tools } = data;
	if (id !== expectedId) invalid(path, `id must be "${expectedId}", found ${JSON.stringify(id)}`);
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
		invalid(path, `version must look like 2.1.337, found ${JSON.stringify(version)}`);
	}

	if (!isRecord(headers) || Object.keys(headers).length === 0) invalid(path, "headers must be a non-empty object");
	const headerEntries = Object.entries(headers);
	for (const [name, value] of headerEntries) {
		if (typeof value !== "string") invalid(path, `header ${name} must be a string`);
	}
	if (!headerEntries.some(([name]) => name.toLowerCase() === "user-agent")) invalid(path, "headers need a user-agent");

	if (!Array.isArray(system) || system.length === 0) invalid(path, "system must be a non-empty array");
	for (const block of system) {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
			invalid(path, "every system block must be a text block");
		}
	}

	if (!Array.isArray(tools) || tools.length === 0) invalid(path, "tools must be a non-empty array");
	const names: string[] = [];
	for (const tool of tools) {
		if (!isRecord(tool) || typeof tool.name !== "string" || typeof tool.description !== "string") {
			invalid(path, "every tool needs a name and a description");
		}
		if (!isRecord(tool.input_schema)) invalid(path, `tool ${tool.name} needs an input_schema object`);
		names.push(tool.name);
	}
	if (new Set(names).size !== names.length) invalid(path, "tool names must be unique");

	return {
		id: expectedId,
		version,
		headers: headers as Record<string, string>,
		system: system as TextBlock[],
		tools: tools as ToolDefinition[],
		toolAllowlist: names,
	};
}

/** Every profile in `dir`, sorted by id; a malformed file throws instead of being skipped */
export function loadProfiles(dir: string = PROFILE_DIR): WireProfile[] {
	const files = readdirSync(dir)
		.filter((file) => file.endsWith(".json"))
		.sort();
	return files.map((file) => parseProfile(join(dir, file), basename(file, ".json")));
}

export function resolveProfile(id: string, dir: string = PROFILE_DIR): WireProfile | undefined {
	return loadProfiles(dir).find((profile) => profile.id === id);
}

export function profileIds(dir: string = PROFILE_DIR): string[] {
	return loadProfiles(dir).map((profile) => profile.id);
}

/**
 * Merge user headers over the profile defaults; a user key replaces the default with the same name in any casing, so the
 * merged object never carries two spellings of one header.
 */
function mergeHeaders(
	base: Readonly<Record<string, string>>,
	overrides: Readonly<Record<string, string>>,
): Record<string, string> {
	const overridden = new Set(Object.keys(overrides).map((name) => name.toLowerCase()));
	const merged: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) {
		if (!overridden.has(name.toLowerCase())) merged[name] = value;
	}
	for (const [name, value] of Object.entries(overrides)) merged[name.toLowerCase()] = value;
	return merged;
}

/**
 * Resolve the configured profile into concrete headers; an unknown id yields undefined and the config loader has
 * already warned about it, so no profile rule runs and the extension stays in its generic mode.
 *
 * `headerOverrides` must be the headers the user wrote in the config file, not `config.headers`: that field carries the
 * generic defaults (a 2.1.274 user-agent), and merging those over the profile would send a version the profile is not.
 */
export function resolveWire(
	config: ShimConfig,
	headerOverrides: Readonly<Record<string, string>> = {},
): EffectiveWire | undefined {
	if (config.profile.length === 0) return undefined;
	const profile = resolveProfile(config.profile);
	if (profile === undefined) {
		throw new Error(`cc-shim: profile "${config.profile}" not found under ${PROFILE_DIR} (have: ${profileIds().join(", ")})`);
	}
	return { profile, headers: mergeHeaders(profile.headers, headerOverrides) };
}
