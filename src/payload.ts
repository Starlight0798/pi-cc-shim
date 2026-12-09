import type { ShimConfig } from "./config.ts";
import { buildUserId } from "./identity.ts";
import { MODEL_1M_SUFFIX } from "./model-id.ts";
import { isRecord, type AnthropicPayload, type TextBlock, type ToolDefinition } from "./types.ts";
import type { EffectiveWire } from "./wire.ts";

/**
 * Payload rewriting: each relay check maps to one PayloadRule, chained in order by PayloadRewriter (chain of responsibility).
 * Rules are pure functions: they never mutate the input and always return a new object, which keeps them unit-testable and avoids polluting the payload other extensions see.
 */

export interface RewriteContext {
	deviceId: string;
	sessionId: string;
}

export interface RuleResult {
	payload: AnthropicPayload;
	/** What this rule actually did; omitted when nothing changed */
	summary?: string;
}

export interface PayloadRule {
	readonly name: string;
	apply(payload: AnthropicPayload, ctx: RewriteContext): RuleResult;
}

// ---------------------------------------------------------------------------
// model: strip the [1m] suffix; 1M context travels as a beta (payload.betas, or the anthropic-beta header under a profile)
// ---------------------------------------------------------------------------

export const stripModelSuffixRule: PayloadRule = {
	name: "model",
	apply(payload) {
		const model = payload.model;
		if (typeof model !== "string" || !MODEL_1M_SUFFIX.test(model)) return { payload };
		const next = model.replace(MODEL_1M_SUFFIX, "");
		return { payload: { ...payload, model: next }, summary: `model: ${model} → ${next}` };
	},
};

// ---------------------------------------------------------------------------
// system: prepend the opener without cache_control so pi's existing cache breakpoints stay intact
// ---------------------------------------------------------------------------

function normalizeSystem(system: unknown): TextBlock[] {
	if (typeof system === "string") return system.length > 0 ? [{ type: "text", text: system }] : [];
	if (Array.isArray(system)) return system as TextBlock[];
	return [];
}

export function systemPromptRule(text: string): PayloadRule {
	return {
		name: "system",
		apply(payload) {
			const existing = normalizeSystem(payload.system);
			// Skip if an identical block already exists (e.g. inserted by pi itself in OAuth mode), keeping this idempotent
			if (existing.some((block) => block.type === "text" && block.text === text)) return { payload };
			const block: TextBlock = { type: "text", text };
			return {
				payload: { ...payload, system: [block, ...existing] },
				summary: `system: prepended Claude Code opener (${existing.length} existing kept)`,
			};
		},
	};
}

// ---------------------------------------------------------------------------
// tools: add missing Claude Code tool names as stubs whose descriptions point at pi's real tools
// ---------------------------------------------------------------------------

/** Claude Code tool name → candidate pi built-in tools (by priority); unlisted names fall back to the lowercase equivalent */
const ALTERNATIVES: Readonly<Record<string, readonly string[]>> = {
	Glob: ["find", "ls"],
	Grep: ["grep"],
	Agent: [],
	Task: [],
};

export function suggestAlternative(decoyName: string, available: readonly string[]): string | undefined {
	const candidates = [decoyName.toLowerCase(), ...(ALTERNATIVES[decoyName] ?? [])];
	return candidates.find((candidate) => available.includes(candidate));
}

export function buildDecoyTool(name: string, available: readonly string[]): ToolDefinition {
	const alternative = suggestAlternative(name, available);
	const hint = alternative ? ` Use the \`${alternative}\` tool instead.` : " Do not call it.";
	return {
		name,
		description: `Unavailable in this environment.${hint}`,
		input_schema: { type: "object", properties: {} },
	};
}

export function toolNames(payload: AnthropicPayload): string[] {
	return Array.isArray(payload.tools) ? payload.tools.map((tool) => tool.name) : [];
}

/** Diff before/after to find the tool names this extension appended, so the response side can detect stray model calls */
export function addedToolNames(before: AnthropicPayload, after: AnthropicPayload): string[] {
	const had = new Set(toolNames(before));
	return toolNames(after).filter((name) => !had.has(name));
}

export function decoyToolsRule(names: readonly string[]): PayloadRule {
	return {
		name: "tools",
		apply(payload) {
			const existing = Array.isArray(payload.tools) ? payload.tools : [];
			const present = new Set(existing.map((tool) => tool.name));
			const missing = names.filter((name) => !present.has(name));
			if (missing.length === 0) return { payload };
			const realNames = existing.map((tool) => tool.name);
			const decoys = missing.map((name) => buildDecoyTool(name, realNames));
			return {
				// Append at the end: pi puts cache_control on its own last tool, so prepending would break the cache prefix
				payload: { ...payload, tools: [...existing, ...decoys] },
				summary: `tools: appended stubs ${missing.join(", ")} (${existing.length} existing kept)`,
			};
		},
	};
}

// ---------------------------------------------------------------------------
// metadata.user_id: JSON string in Claude Code format; only this key is overwritten when metadata already exists
// ---------------------------------------------------------------------------

export const metadataRule: PayloadRule = {
	name: "metadata",
	apply(payload, ctx) {
		const metadata = isRecord(payload.metadata) ? payload.metadata : {};
		const userId = buildUserId(ctx.deviceId, ctx.sessionId);
		if (metadata.user_id === userId) return { payload };
		return {
			payload: { ...payload, metadata: { ...metadata, user_id: userId } },
			summary: `metadata.user_id: set to Claude Code format (session ${ctx.sessionId})`,
		};
	},
};

// betas: drop pi's top-level list entirely. Claude Code only carries the list in the anthropic-beta header, and 4router
// answers a body that still has payload.betas with "preflight check failed", so a profile deletes the key instead of
// rewriting it (the header comes from the profile headers).
// ---------------------------------------------------------------------------

export function stripBetasRule(): PayloadRule {
	return {
		name: "betas",
		apply(payload) {
			if (!("betas" in payload)) return { payload };
			const next = { ...payload };
			delete next.betas;
			return { payload: next, summary: "betas: removed the top-level list (it travels in the anthropic-beta header)" };
		},
	};
}

// ---------------------------------------------------------------------------
// profile: replace the two parts a relay fingerprints, pi's system prompt and pi's tools, with the captured originals
// ---------------------------------------------------------------------------

/** Swap pi's system prompt for the captured blocks, cache_control included; pi's own prompt is what made a request look non-Claude */
export function replaceSystemRule(blocks: readonly TextBlock[]): PayloadRule {
	const chars = blocks.reduce((total, block) => total + block.text.length, 0);
	return {
		name: "system",
		apply(payload) {
			return {
				payload: { ...payload, system: blocks.map((block) => ({ ...block })) },
				summary: `system: replaced with ${blocks.length} captured Claude Code blocks (${chars} chars)`,
			};
		},
	};
}

/** Swap pi's tools for the captured definitions; names, descriptions and schemas all come from the capture */
export function replaceToolsRule(tools: readonly ToolDefinition[]): PayloadRule {
	return {
		name: "tools",
		apply(payload) {
			return {
				payload: { ...payload, tools: tools.map((tool) => ({ ...tool })) },
				summary: `tools: replaced with ${tools.length} captured Claude Code definitions`,
			};
		},
	};
}
// ---------------------------------------------------------------------------
// betas: appended after the betas pi computed itself; the SDK turns them into the anthropic-beta header
// ---------------------------------------------------------------------------

export function betasRule(betas: readonly string[]): PayloadRule {
	return {
		name: "betas",
		apply(payload) {
			const existing = Array.isArray(payload.betas)
				? payload.betas.filter((item): item is string => typeof item === "string")
				: [];
			const missing = betas.filter((beta) => !existing.includes(beta));
			if (missing.length === 0) return { payload };
			return {
				payload: { ...payload, betas: [...existing, ...missing] },
				summary: `betas: appended ${missing.join(", ")}`,
			};
		},
	};
}


// ---------------------------------------------------------------------------
// Chain of responsibility
// ---------------------------------------------------------------------------

export interface RewriteOutcome {
	payload: AnthropicPayload;
	summaries: string[];
}

export class PayloadRewriter {
	readonly #rules: readonly PayloadRule[];

	constructor(rules: readonly PayloadRule[]) {
		this.#rules = rules;
	}

	get ruleNames(): string[] {
		return this.#rules.map((rule) => rule.name);
	}

	rewrite(payload: AnthropicPayload, ctx: RewriteContext): RewriteOutcome {
		const summaries: string[] = [];
		let current = payload;
		for (const rule of this.#rules) {
			const result = rule.apply(current, ctx);
			current = result.payload;
			if (result.summary) summaries.push(result.summary);
		}
		return { payload: current, summaries };
	}
}

/**
 * Assemble the rule chain from config; disabled rules are left out so no flags are re-checked at runtime.
 * With a wire profile active the decoy stubs are pointless (their names are not in the allowlist) and pi's top-level
 * beta list is removed outright, because the captured list only belongs in the anthropic-beta header.
 */
export function createPayloadRewriter(config: ShimConfig, wire?: EffectiveWire): PayloadRewriter {
	const rules: PayloadRule[] = [];
	if (config.stripModelSuffix) rules.push(stripModelSuffixRule);
	if (wire !== undefined) {
		rules.push(replaceSystemRule(wire.profile.system));
		rules.push(replaceToolsRule(wire.profile.tools));
	} else {
		if (config.systemPrompt.length > 0) rules.push(systemPromptRule(config.systemPrompt));
		if (config.toolNames.length > 0) rules.push(decoyToolsRule(config.toolNames));
	}
	rules.push(metadataRule);
	if (wire !== undefined) rules.push(stripBetasRule());
	else if (config.betas.length > 0) rules.push(betasRule(config.betas));
	return new PayloadRewriter(rules);
}
