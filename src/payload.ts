import type { ShimConfig } from "./config.ts";
import { buildUserId } from "./identity.ts";
import { MODEL_1M_SUFFIX } from "./model-id.ts";
import { isRecord, type AnthropicPayload, type TextBlock, type ToolDefinition } from "./types.ts";
import { EXTRA_TOOL_PREFIX, wireHistoryArguments } from "./tools.ts";
import { appendPromptBlocks } from "./prompt.ts";
import type { EffectiveWire } from "./wire.ts";

/**
 * Payload rewriting: each relay check maps to one PayloadRule, chained in order by PayloadRewriter (chain of responsibility).
 * Rules are pure functions: they never mutate the input and always return a new object, which keeps them unit-testable and avoids polluting the payload other extensions see.
 */

export interface RewriteContext {
	deviceId: string;
	sessionId: string;
	/** pi tool name → the name this request sends it under; the appended prompt renames the tools it mentions */
	promptNames?: ReadonlyMap<string, string>;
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

/**
 * Keep the captured blocks first and append pi's own prompt behind them: the relay fingerprints the opener, while
 * AGENTS.md, skills and extension guidance only exist in pi's prompt. Tool names in that text are renamed to the wire
 * names, so the model is never told to call a tool this request does not carry.
 */
export function appendSystemRule(captured: readonly TextBlock[]): PayloadRule {
	return {
		name: "system",
		apply(payload, ctx) {
			const own = normalizeSystem(payload.system);
			const appended = appendPromptBlocks(own, captured, ctx.promptNames ?? new Map());
			if (appended.length === 0) return { payload };
			const chars = appended.reduce((total, block) => total + block.text.length, 0);
			return {
				payload: { ...payload, system: [...captured.map((block) => ({ ...block })), ...appended] },
				summary: `system: kept ${captured.length} captured Claude Code blocks and appended pi's prompt (${appended.length} blocks, ${chars} chars)`,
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
// extras: pi's own tools ride along the captured list, renamed so the model can call them
// ---------------------------------------------------------------------------

/**
 * Append the pi tools the captured list has no Claude Code name for. A name already in the list is a wiring error:
 * the model would see one tool twice and the relay gets a list it has never been sent.
 */
export function appendExtraTools(payload: AnthropicPayload, extras: readonly ToolDefinition[]): RuleResult {
	if (extras.length === 0) return { payload };
	const existing = Array.isArray(payload.tools) ? payload.tools : [];
	const present = new Set(existing.map((tool) => tool.name));
	for (const tool of extras) {
		if (present.has(tool.name)) throw new Error(`cc-shim: tool ${tool.name} would be sent twice`);
	}
	return {
		payload: { ...payload, tools: [...existing, ...extras.map((tool) => ({ ...tool }))] },
		summary: `tools: appended pi tools ${extras.map((tool) => tool.name).join(", ")}`,
	};
}

/**
 * The relay only accepts the captured Claude Code names plus `mcp__pi__*`; an extension that injects its own tool
 * declarations into the payload (billion-context adds `compress`, `acp_status`, …) would otherwise ship a bare name and
 * get the whole request refused as a third-party client. Namespacing keeps the tool reachable: pi strips the prefix
 * back off before executing, so the call lands where it did before a profile was on.
 */
export function namespaceForeignTools(payload: AnthropicPayload, declared: ReadonlySet<string>): RuleResult {
	const tools = payload.tools;
	if (!Array.isArray(tools)) return { payload };
	let prefixed = 0;
	const next = tools.map((tool) => {
		if (declared.has(tool.name) || tool.name.startsWith(EXTRA_TOOL_PREFIX)) return tool;
		prefixed += 1;
		return { ...tool, name: `${EXTRA_TOOL_PREFIX}${tool.name}` };
	});
	return prefixed === 0 ? { payload } : { payload: { ...payload, tools: next }, summary: `tools: namespaced ${prefixed} injected tool(s) as ${EXTRA_TOOL_PREFIX}*` };
}

/**
 * History still calls tools by the name pi ran them under (read, compress) while the wire list now carries Claude Code
 * names (Read) and mcp__pi__<name>: a tool_use the relay has never seen in that position. A name the captured list
 * declares is left alone; everything else resolves through `names`, or as an injected tool under the pi prefix.
 * Only the messages whose tool_use actually changes are cloned.
 */
export function rewriteHistoryToolNames(
	payload: AnthropicPayload,
	declared: ReadonlySet<string>,
	names: ReadonlyMap<string, string>,
): { payload: AnthropicPayload; rewritten: number } {
	if (!Array.isArray(payload.messages)) return { payload, rewritten: 0 };
	let rewritten = 0;
	const messages = payload.messages.map((message) => {
		if (!isRecord(message) || !Array.isArray(message.content)) return message;
		let changed = false;
		const content = message.content.map((block) => {
			if (!isRecord(block) || block.type !== "tool_use" || typeof block.name !== "string") return block;
			if (declared.has(block.name) || block.name.startsWith(EXTRA_TOOL_PREFIX)) return block;
			const wireName = names.get(block.name) ?? `${EXTRA_TOOL_PREFIX}${block.name}`;
			if (wireName === block.name) return block;
			// A name this extension mapped has pi-shaped arguments (Read's path, Bash's seconds); rewrite them into the
			// Claude Code shape so the model's own past calls stay valid under the declared schema. An injected extra
			// keeps its arguments: its wire schema is the pi tool's own.
			const input =
				names.has(block.name) && isRecord(block.input) ? wireHistoryArguments(block.name, block.input) : undefined;
			changed = true;
			rewritten += 1;
			return { ...block, name: wireName, ...(input === undefined ? {} : { input }) };
		});
		return changed ? { ...message, content } : message;
	});
	return rewritten === 0 ? { payload, rewritten: 0 } : { payload: { ...payload, messages }, rewritten };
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
		rules.push(config.profilePrompt === "append" ? appendSystemRule(wire.profile.system) : replaceSystemRule(wire.profile.system));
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
