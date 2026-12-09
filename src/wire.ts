/**
 * Wire profile: the request shape a relay fingerprint check compares against, captured from one real Claude Code run.
 *
 * A relay that only admits Claude Code traffic can check three independent things; this module carries the answers to all three:
 * headers (user-agent and the x-stainless-* versions), the anthropic-beta list, and the set of tool names.
 * Measured against 4router: the beta list and the tool names must match, while the system prompt, thinking, max_tokens and
 * metadata are not compared, so those stay pi's own.
 */
import type { ShimConfig } from "./config.ts";

export interface WireProfile {
	id: string;
	/** Overrides applied on top of pi's headers; anthropic-beta is included so the SDK forwards the captured list verbatim */
	headers: Readonly<Record<string, string>>;
	/** Must equal headers["anthropic-beta"] as a list: pi-ai usually sends the header from payload.betas */
	betas: readonly string[];
	/** Tool names the relay accepts; every outbound name must be one of these, and a subset is enough */
	toolAllowlist: readonly string[];
}

/** Claude Code 2.1.337 `claude -p` capture against a loopback listener (model claude-sonnet-4-6, sdk-cli entrypoint) */
export const CLAUDE_CODE_2_1_337: WireProfile = {
	id: "claude-code-2.1.337",
	headers: {
		"User-Agent": "claude-cli/2.1.337 (external, sdk-cli)",
		"x-app": "cli",
		"anthropic-beta":
			"claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,effort-2025-11-24",
		"anthropic-dangerous-direct-browser-access": "true",
		"x-stainless-lang": "js",
		"x-stainless-package-version": "0.128.0",
		"x-stainless-runtime": "node",
		"x-stainless-runtime-version": "v26.12.1",
		"x-stainless-timeout": "600",
	},
	betas: [
		"claude-code-20250219",
		"interleaved-thinking-2025-05-14",
		"context-management-2025-06-27",
		"effort-2025-11-24",
	],
	// 2.1.337 no longer offers Glob/Grep as tools, so those names are absent here too
	toolAllowlist: [
		"Agent",
		"Bash",
		"CronCreate",
		"CronDelete",
		"CronList",
		"Edit",
		"EnterWorktree",
		"ExitWorktree",
		"ListAgents",
		"Monitor",
		"NotebookEdit",
		"Read",
		"ReportFindings",
		"ScheduleWakeup",
		"SendMessage",
		"Skill",
		"TaskCreate",
		"TaskGet",
		"TaskList",
		"TaskStop",
		"TaskUpdate",
		"WebFetch",
		"WebSearch",
		"Workflow",
		"Write",
	],
};

const PROFILES: Readonly<Record<string, WireProfile>> = {
	[CLAUDE_CODE_2_1_337.id]: CLAUDE_CODE_2_1_337,
};

export function resolveProfile(id: string): WireProfile | undefined {
	return PROFILES[id];
}

export function profileIds(): string[] {
	return Object.keys(PROFILES);
}

/**
 * pi tool → Claude Code name. Only the name travels; description and input_schema stay pi's, so the model keeps calling
 * a tool whose arguments pi understands. Names are labels for the model, the description carries the meaning.
 */
export const DEFAULT_TOOL_ALIASES: Readonly<Record<string, string>> = {
	read: "Read",
	bash: "Bash",
	write: "Write",
	replace: "Edit",
	replace_match: "NotebookEdit",
	grep: "Monitor",
	web_search: "WebSearch",
	fetch_content: "WebFetch",
	acp_delegate: "Agent",
	acp_delegate_wait: "TaskGet",
	acp_delegate_cancel: "TaskStop",
	acp_status: "TaskList",
	compress: "Workflow",
	decompress: "ExitWorktree",
	search_context: "ListAgents",
	source_check: "ReportFindings",
	get_search_content: "TaskCreate",
	insert: "TaskUpdate",
	copy: "SendMessage",
	move: "ScheduleWakeup",
	undo_last_change: "CronDelete",
	acp_cache: "CronCreate",
	acp_read_original_image: "CronList",
};

export interface AliasTable {
	toWire: ReadonlyMap<string, string>;
	toPi: ReadonlyMap<string, string>;
	/** Tools left out of the request because the allowlist had no free name */
	dropped: readonly string[];
}

/**
 * Assign a distinct allowlisted name to every tool. Preferred names win when still free; the rest take the leftover
 * allowlist slots in order. Both directions come from one pass, so a reply can always be mapped back to the tool pi runs.
 */
export function buildAliasTable(
	piNames: readonly string[],
	allowlist: readonly string[],
	preferred: Readonly<Record<string, string>> = DEFAULT_TOOL_ALIASES,
): AliasTable {
	const toWire = new Map<string, string>();
	const used = new Set<string>();

	const assign = (pi: string, wire: string): void => {
		if (toWire.has(pi) || used.has(wire) || !allowlist.includes(wire)) return;
		toWire.set(pi, wire);
		used.add(wire);
	};

	for (const name of piNames) {
		const wanted = preferred[name];
		if (wanted !== undefined) assign(name, wanted);
	}
	const spare = allowlist.filter((name) => !used.has(name));
	for (const name of piNames) {
		if (toWire.has(name)) continue;
		const next = spare.shift();
		if (next === undefined) break;
		assign(name, next);
	}

	const toPi = new Map<string, string>();
	for (const [pi, wire] of toWire) toPi.set(wire, pi);
	return { toWire, toPi, dropped: piNames.filter((name) => !toWire.has(name)) };
}

export interface EffectiveWire {
	profile: WireProfile;
	headers: Record<string, string>;
	betas: readonly string[];
	preferred: Readonly<Record<string, string>>;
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
	return { ...merged, ...overrides };
}
/**
 * Resolve the configured profile into concrete overrides; a missing profile id yields undefined (no profile rules).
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
	if (!profile) return undefined;
	return {
		profile,
		headers: mergeHeaders(profile.headers, headerOverrides),
		betas: profile.betas,
		preferred: { ...DEFAULT_TOOL_ALIASES, ...config.toolAliases },
	};
}
