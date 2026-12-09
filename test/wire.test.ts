import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaultConfig, mergeConfig } from "../src/config.ts";
import {
	applyToolAliases,
	createPayloadRewriter,
	stripBetasRule,
	restoreToolNames,
	toolNames,
} from "../src/payload.ts";
import type { AnthropicPayload, ToolDefinition } from "../src/types.ts";
import { buildAliasTable, CLAUDE_CODE_2_1_337, resolveProfile, resolveWire } from "../src/wire.ts";

const ctx = { deviceId: "d".repeat(64), sessionId: "sess-1" };
const tool = (name: string): ToolDefinition => ({
	name,
	description: `${name} tool`,
	input_schema: { type: "object", properties: {} },
});

describe("buildAliasTable", () => {
	test("优先用首选映射，冲突时按 allowlist 顺序补位", () => {
		const table = buildAliasTable(["read", "bash", "compress"], CLAUDE_CODE_2_1_337.toolAllowlist, {
			read: "Read",
			bash: "Bash",
			compress: "Bash",
		});
		assert.equal(table.toWire.get("read"), "Read");
		assert.equal(table.toWire.get("bash"), "Bash");
		assert.equal(table.toWire.get("compress"), "Agent");
		assert.equal(table.toPi.get("Agent"), "compress");
		assert.deepEqual(table.dropped, []);
	});

	test("名字用尽后多余工具被丢弃并记录", () => {
		const allowlist = ["Read", "Bash"];
		const names = Array.from({ length: 5 }, (_, index) => `tool-${index}`);
		const table = buildAliasTable(names, allowlist, { "tool-1": "Read" });
		assert.equal(table.toWire.get("tool-1"), "Read");
		assert.equal(table.toWire.get("tool-0"), "Bash");
		assert.equal(table.toWire.size, 2);
		assert.deepEqual(table.dropped, ["tool-2", "tool-3", "tool-4"]);
	});

	test("反向映射指向真实 pi 名字，不会串名", () => {
		const table = buildAliasTable(["read", "grep"], CLAUDE_CODE_2_1_337.toolAllowlist, {
			read: "Read",
			grep: "Grep",
		});
		for (const [piName, wireName] of table.toWire) assert.equal(table.toPi.get(wireName), piName);
	});
});

describe("resolveWire", () => {
	test("未配置 profile 时返回 undefined", () => {
		assert.equal(resolveWire(defaultConfig()), undefined);
	});

	test("未知 profile 返回 undefined 并保留在配置里", () => {
		const config = { ...defaultConfig(), profile: "claude-code-9.9.9" };
		assert.equal(resolveProfile(config.profile), undefined);
		assert.equal(resolveWire(config), undefined);
	});

	test("文件里写的 headers 覆盖 profile 默认值，大小写不敏感", () => {
		const config = { ...defaultConfig(), profile: CLAUDE_CODE_2_1_337.id };
		const wire = resolveWire(config, { "user-agent": "custom/1.0" });
		const userAgent = Object.entries(wire!.headers).filter(([name]) => name.toLowerCase() === "user-agent");
		assert.deepEqual(userAgent.map(([, value]) => value), ["custom/1.0"]);
	});

	// 字段默认值里的 user-agent 是通用规则的版本号；它一旦盖掉 profile，发出去的版本就不是 profile 声称的那个
	test("headers 字段的默认值不参与 profile 合并", () => {
		const config = { ...defaultConfig(), profile: CLAUDE_CODE_2_1_337.id };
		assert.equal(config.headers["User-Agent"], "claude-cli/2.1.274 (external, cli)");
		assert.equal(resolveWire(config)?.headers["User-Agent"], CLAUDE_CODE_2_1_337.headers["User-Agent"]);
	});

	test("toolAliases 覆盖内置中文名映射", () => {
		const config = { ...defaultConfig(), profile: CLAUDE_CODE_2_1_337.id, toolAliases: { read: "Bash" } };
		assert.equal(resolveWire(config)?.preferred.read, "Bash");
	});
});

describe("stripBetasRule", () => {
	test("删除顶层 betas 而不是改写", () => {
		const out = stripBetasRule().apply({ betas: ["pi-beta", "a"], model: "m" }, ctx);
		assert.equal("betas" in out.payload, false);
		assert.equal(out.payload.model, "m");
		assert.match(out.summary ?? "", /betas: removed/);
	});

	test("没有 betas 时不产生摘要", () => {
		const out = stripBetasRule().apply({ model: "m" }, ctx);
		assert.equal(out.summary, undefined);
	});
});

describe("applyToolAliases", () => {
	const table = buildAliasTable(["read", "bash", "compress"], CLAUDE_CODE_2_1_337.toolAllowlist, {
		read: "Read",
		bash: "Bash",
		compress: "Agent",
	});

	test("重写工具名并保留 schema，历史 tool_use 与 tool_choice 一起改", () => {
		const schema = { type: "object", properties: {} };
		const payload: AnthropicPayload = {
			tools: [tool("read"), tool("bash"), tool("compress")],
			messages: [
				{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] },
			],
			tool_choice: { type: "tool", name: "bash" },
		};
		const out = applyToolAliases(payload, table);
		assert.deepEqual(toolNames(out.payload).sort(), ["Agent", "Bash", "Read"]);
		const tools = out.payload.tools as ToolDefinition[];
		assert.deepEqual(tools[0]!.input_schema, schema);
		const messages = out.payload.messages as { content: { name?: string }[] }[];
		assert.equal(messages[0]!.content[0]!.name, "Read");
		assert.equal((out.payload.tool_choice as { name: string }).name, "Bash");
		assert.match(out.summaries.join(" "), /tools: 3 renamed/);
	});

	test("没有 allowlist 位置的工具被丢弃并摘要", () => {
		const small = buildAliasTable(["read", "bash"], ["Read"], { read: "Read" });
		const out = applyToolAliases({ tools: [tool("read"), tool("bash")] }, small);
		assert.deepEqual(toolNames(out.payload), ["Read"]);
		assert.match(out.summaries.join(" "), /dropped bash/);
	});
});

describe("restoreToolNames", () => {
	const toPi = new Map([["Read", "read"], ["Bash", "bash"]]);

	test("把回复里的 toolCall 名字改回 pi 名字", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "text", text: "hi" },
				{ type: "toolCall", id: "c1", name: "Read", arguments: { path: "a" } },
			],
		};
		const out = restoreToolNames(message, toPi);
		assert.deepEqual((out as typeof message).content[1], { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } });
	});

	test("没有可映射的名字时返回 undefined，调用方保持原消息", () => {
		assert.equal(restoreToolNames({ role: "assistant", content: [{ type: "toolCall", name: "Other" }] }, toPi), undefined);
		assert.equal(restoreToolNames({ role: "assistant", content: [{ type: "text", text: "x" }] }, toPi), undefined);
	});
});

describe("createPayloadRewriter with a profile", () => {
	test("profile 激活时不追加诱饵工具，顶层 betas 被删除", () => {
		const config = { ...defaultConfig(), profile: CLAUDE_CODE_2_1_337.id, toolNames: ["Glob"] };
		const wire = resolveWire(config)!;
		const out = createPayloadRewriter(config, wire).rewrite({ tools: [tool("read")], betas: ["pi-beta"] }, ctx);
		assert.deepEqual(toolNames(out.payload), ["read"]);
		assert.equal("betas" in out.payload, false);
	});
});

describe("config profile field", () => {
	test("非法类型被拒绝并给出警告", () => {
		const { config, warnings } = mergeConfig({ profile: 42 });
		assert.equal(config.profile, "");
		assert.match(warnings.join(" "), /profile must be a string/);
	});

	test("拼错的 profile 进配置但警告规则不会生效", () => {
		const { config, warnings } = mergeConfig({ profile: "claude-code-2.1.999" });
		assert.equal(config.profile, "claude-code-2.1.999");
		assert.match(warnings.join(" "), /not built in/);
	});

	test("toolAliases 必须是字符串映射", () => {
		const { config, warnings } = mergeConfig({ toolAliases: { read: 1 } });
		assert.deepEqual(config.toolAliases, {});
		assert.match(warnings.join(" "), /toolAliases must be an object of string values/);
	});
});
