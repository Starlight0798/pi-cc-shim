import type { TextBlock } from "./types.ts";

/**
 * pi's own prompt rides after the captured Claude Code blocks, so project rules (AGENTS.md), skills and whatever a
 * package injected through before_agent_start still reach the model in profile mode. Two constraints decide the shape:
 * the captured blocks stay first (the relay fingerprints the opener), and the appended blocks carry no cache_control
 * (the captured blocks already hold two breakpoints, and a third here would push the request past Anthropic's limit of
 * four once pi's own message breakpoints are counted).
 */

/** A name glued to path or identifier punctuation is text, not a tool reference: `src/read.ts`, `mcp__pi__read`, `read-only` */
const PATH_OR_IDENTIFIER = /[\w./-]/;

function escapeRegExp(name: string): string {
	return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite the pi tool names a prompt mentions to the names this request actually sends them under */
export function translatePromptToolNames(text: string, names: ReadonlyMap<string, string>): string {
	if (names.size === 0) return text;
	const alternatives = [...names.keys()]
		.sort((a, b) => b.length - a.length)
		.map(escapeRegExp)
		.join("|");
	const mention = new RegExp(`(${alternatives})`, "g");
	return text.replace(mention, (match: string, _name: string, offset: number) => {
		const before = text[offset - 1];
		const after = text[offset + match.length];
		if (before !== undefined && PATH_OR_IDENTIFIER.test(before)) return match;
		if (after !== undefined && PATH_OR_IDENTIFIER.test(after)) return match;
		const wireName = names.get(match);
		return wireName === undefined ? match : wireName;
	});
}

/**
 * Blocks to append after the captured system: pi's non-empty text blocks, renamed and stripped of cache_control, minus
 * any block whose text the captured list already carries (a second copy is waste, not guidance).
 */
export function appendPromptBlocks(
	own: readonly TextBlock[],
	captured: readonly TextBlock[],
	names: ReadonlyMap<string, string>,
): TextBlock[] {
	const seen = new Set(captured.map((block) => block.text));
	const appended: TextBlock[] = [];
	for (const block of own) {
		if (block.type !== "text" || typeof block.text !== "string" || block.text.trim().length === 0) continue;
		if (seen.has(block.text)) continue;
		seen.add(block.text);
		const cloned: TextBlock = { ...block, text: translatePromptToolNames(block.text, names) };
		delete cloned["cache_control"];
		appended.push(cloned);
	}
	return appended;
}
