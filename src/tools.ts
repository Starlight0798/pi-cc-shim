/**
 * Claude Code tool names → the pi tool that actually runs them.
 *
 * With a wire profile the outbound tools are Claude Code's own definitions, so every call comes back with a Claude Code
 * name and Claude Code arguments. This module maps the names that have a pi equivalent and rewrites those arguments;
 * a name without an equivalent is left alone, so pi answers "unknown tool" instead of quietly doing something else.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./types.ts";

/** Claude Code name → pi tool. Edit runs `cc_edit`, the tool this extension registers from the captured schema. */
const WIRE_TO_PI: Readonly<Record<string, string>> = {
	Read: "read",
	Write: "write",
	Bash: "bash",
	Edit: "cc_edit",
	WebFetch: "fetch_content",
	WebSearch: "web_search",
};

/** The pi tool that runs `wireName`, but only while it is actually available in this session */
export function piToolFor(wireName: string, active: readonly string[]): string | undefined {
	const piName = WIRE_TO_PI[wireName];
	return piName !== undefined && active.includes(piName) ? piName : undefined;
}

function pick(args: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
	const kept: Record<string, unknown> = {};
	for (const key of keys) {
		if (args[key] !== undefined) kept[key] = args[key];
	}
	return kept;
}

/**
 * Claude Code arguments → pi arguments for one wire name. Claude Code sends parameters pi does not have (Read's
 * `offset`, Bash's `description`, Grep's output switches); those are dropped, which is the only lossless choice because
 * pi's schema would reject them.
 */
export function translateArguments(wireName: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
	switch (wireName) {
		case "Read": {
			const { file_path: filePath } = args;
			if (typeof filePath !== "string") return undefined;
			return { path: filePath, ...pick(args, ["offset", "limit"]) };
		}
		case "Write": {
			const { file_path: filePath, content } = args;
			if (typeof filePath !== "string") return undefined;
			return { path: filePath, content };
		}
		case "Bash": {
			const { command } = args;
			if (typeof command !== "string") return undefined;
			return { command, ...pick(args, ["timeout"]) };
		}
		case "WebFetch": {
			const { url } = args;
			if (typeof url !== "string") return undefined;
			return { url, ...pick(args, ["prompt"]) };
		}
		case "WebSearch": {
			const { query } = args;
			return typeof query === "string" ? { query } : undefined;
		}
		default:
			return undefined;
	}
}

/**
 * Rename and re-argument Claude Code tool calls back into pi calls; undefined when nothing changed.
 * `message_end` runs before pi executes the calls, so the rewritten call is what actually runs.
 */
export function retargetToolCalls<T>(message: T, active: readonly string[]): T | undefined {
	if (!isRecord(message) || !Array.isArray(message.content)) return undefined;
	let changed = false;
	const content = message.content.map((block) => {
		if (!isRecord(block) || block.type !== "toolCall" || typeof block.name !== "string") return block;
		const piName = piToolFor(block.name, active);
		if (piName === undefined) return block;
		const args = isRecord(block.arguments) ? block.arguments : {};
		const translated = translateArguments(block.name, args);
		if (piName === block.name && translated === undefined) return block;
		changed = true;
		return { ...block, name: piName, arguments: translated ?? args };
	});
	if (!changed) return undefined;
	return { ...message, content } as T;
}

/** Claude Code's Edit schema with the parameters this implementation handles; a capture that drops one of them fails here */
export function editParameters(toolSchema: unknown, toolName: string): Record<string, unknown> {
	if (!isRecord(toolSchema) || !isRecord(toolSchema.properties)) {
		throw new Error(`cc-shim: ${toolName} input_schema has no properties, so the edit tool cannot reuse it`);
	}
	const parameters = toolSchema.properties;
	for (const required of ["file_path", "old_string", "new_string"]) {
		if (!(required in parameters)) {
			throw new Error(`cc-shim: ${toolName} no longer has the ${required} parameter; the edit tool needs an update`);
		}
	}
	return toolSchema;
}

/** Exact-string edit with Claude Code's contract: a missing or ambiguous match is an error, never a guess */
export async function applyExactStringEdit(input: unknown): Promise<string> {
	if (!isRecord(input)) throw new Error("edit arguments must be an object");
	const { file_path: filePath, old_string: oldString, new_string: newString, replace_all: replaceAll } = input;
	if (typeof filePath !== "string" || typeof oldString !== "string" || typeof newString !== "string") {
		throw new Error("edit needs file_path, old_string and new_string as strings");
	}
	if (oldString.length === 0) throw new Error("old_string must not be empty");
	// pi serializes edits to the same file through one queue; sharing it keeps this tool from interleaving with pi's own edit
	return withFileMutationQueue(resolve(filePath), async () => {
		const source = readFileSync(filePath, "utf8");
		const occurrences = source.split(oldString).length - 1;
		if (occurrences === 0) {
			throw new Error(`old_string was not found in ${filePath}`);
		}
		if (occurrences > 1 && replaceAll !== true) {
			throw new Error(`old_string appears ${occurrences} times in ${filePath}; add more context or pass replace_all: true`);
		}
		const next = replaceLiteral(source, oldString, newString, replaceAll === true);
		writeFileSync(filePath, next);
		const replaced = replaceAll === true ? occurrences : 1;
		return `Edited ${filePath} (${replaced} replacement${replaced > 1 ? "s" : ""})`;
	});
}

/**
 * Replace without String.replace: a string replacement interprets $&, $' and $1, so a new_string containing a dollar
 * sign would be corrupted. indexOf/slice treats both sides as literal text.
 */
function replaceLiteral(source: string, search: string, replacement: string, all: boolean): string {
	if (all) return source.split(search).join(replacement);
	const at = source.indexOf(search);
	return source.slice(0, at) + replacement + source.slice(at + search.length);
}
