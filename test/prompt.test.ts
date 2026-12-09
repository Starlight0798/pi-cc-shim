import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { appendPromptBlocks, translatePromptToolNames } from "../src/prompt.ts";

const captured = [{ type: "text" as const, text: "You are a Claude agent." }];

describe("translatePromptToolNames", () => {
	test("renames every tool mention but not paths, identifiers or read-only", () => {
		const names = new Map([
			["read", "Read"],
			["bash", "Bash"],
			["edit", "Edit"],
		]);
		const text =
			"- read: read a file\n- bash: run shell\nUse read before edit; see src/read.ts, mcp__pi__read and read-only";
		assert.equal(
			translatePromptToolNames(text, names),
			"- Read: Read a file\n- Bash: run shell\nUse Read before Edit; see src/read.ts, mcp__pi__read and read-only",
		);
	});

	test("no mappings leaves the text untouched", () => {
		assert.equal(translatePromptToolNames("`read`", new Map()), "`read`");
	});
});

describe("appendPromptBlocks", () => {
	test("strips cache_control and keeps text blocks only", () => {
		const own = [
			{ type: "text" as const, text: "pi rules", cache_control: { type: "ephemeral" as const } },
			{ type: "text" as const, text: "" },
			{ type: "text" as const, text: "   " },
		];
		const [block] = appendPromptBlocks(own, captured, new Map());
		assert.ok(block);
		assert.equal(block.text, "pi rules");
		assert.equal(block.cache_control, undefined);
	});

	test("does not repeat a block the captured system already carries", () => {
		const own = [{ type: "text" as const, text: "You are a Claude agent." }];
		assert.deepEqual(appendPromptBlocks(own, captured, new Map()), []);
	});
});
