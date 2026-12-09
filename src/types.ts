/**
 * Minimal set of types this extension touches.
 * The payload is pi-ai's serialized Anthropic request; only the fields we read or write are declared, everything else passes through untouched.
 */

export interface TextBlock {
	type: "text";
	text: string;
	cache_control?: unknown;
	[key: string]: unknown;
}

export interface ToolDefinition {
	name: string;
	description?: string;
	input_schema?: unknown;
	[key: string]: unknown;
}

/**
 * How pi's own tools ride along once a profile replaces the tool list with the captured Claude Code definitions:
 * `none` keeps the captured list untouched, `mcp` renames them to mcp__pi__<name> the way a client names MCP tools,
 * `all` keeps the pi names.
 */
export type ProfileExtras = "none" | "mcp" | "all";

export const PROFILE_EXTRAS: readonly ProfileExtras[] = ["none", "mcp", "all"];


/**
 * What happens to pi's own system prompt once a profile replaces the captured one: `append` keeps it after the captured
 * blocks (AGENTS.md, skills and extension guidance still reach the model), `replace` drops it for a pure Claude Code shape.
 */
export type ProfilePrompt = "append" | "replace";

export const PROFILE_PROMPTS: readonly ProfilePrompt[] = ["append", "replace"];
export interface AnthropicPayload {
	model?: string;
	/** pi normally emits an array of blocks; other extensions may turn it into a string, so both must be handled */
	system?: string | TextBlock[];
	tools?: ToolDefinition[];
	messages?: unknown[];
	metadata?: Record<string, unknown>;
	/** pi-ai puts this at the top level of the payload; the SDK turns it into the anthropic-beta header when sending */
	betas?: string[];
	[key: string]: unknown;
}

/** Fields of ctx.model needed for matching and for the dump snapshot */
export interface ModelLike {
	provider: string;
	api: string;
	baseUrl: string;
	id: string;
	name?: string;
}

/** Same as pi's ProviderHeaders: a null value means delete the header */
export type ProviderHeaders = Record<string, string | null>;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
