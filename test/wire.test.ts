import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { createPayloadRewriter, replaceSystemRule } from "../src/payload.ts";
import type { AnthropicPayload } from "../src/types.ts";
import { profileIds, resolveProfile, resolveWire } from "../src/wire.ts";

const PROFILE = "claude-code-2.1.337";
const ctx = { deviceId: "d".repeat(64), sessionId: "sess-1" };

describe("resolveProfile", () => {
	test("从捕获生成的 profile 读出版本、系统块和工具", () => {
		const profile = resolveProfile(PROFILE);
		assert.ok(profile);
		assert.equal(profile.id, PROFILE);
		assert.match(profile.version, /^\d+\.\d+\.\d+$/);
		assert.equal(profile.system.length, 3);
		assert.equal(profile.tools.length, 25);
		assert.deepEqual(
			profile.toolAllowlist,
			profile.tools.map((tool) => tool.name),
		);
		assert.ok(profile.tools.some((tool) => tool.name === "Edit"));
		assert.ok(profile.tools.some((tool) => tool.name === "Read"));
		assert.match(profile.headers["user-agent"] ?? "", /^claude-cli\//);
	});

	test("未知 profile 查不到时返回 undefined，由 resolveWire 拒绝", () => {
		assert.equal(resolveProfile("claude-code-9.9.9"), undefined);
	});

	test("profileIds 列出磁盘上的 profile", () => {
		assert.ok(profileIds().includes(PROFILE));
	});
});

describe("resolveWire", () => {
	test("空 profile 表示不启用", () => {
		assert.equal(resolveWire(defaultConfig()), undefined);
	});

	test("配置了不存在的 profile 时启动直接失败", () => {
		assert.throws(() => resolveWire({ ...defaultConfig(), profile: "claude-code-9.9.9" }), /not found under/);
	});

	test("用户 headers 覆盖捕获值，其余保留", () => {
		const config = { ...defaultConfig(), profile: PROFILE };
		const wire = resolveWire(config, { "User-Agent": "claude-cli/2.1.337 (external, sdk-cli)", "X-Custom": "1" });
		assert.ok(wire);
		assert.equal(wire.headers["user-agent"], "claude-cli/2.1.337 (external, sdk-cli)");
		assert.equal(wire.headers["x-custom"], "1");
		assert.equal(wire.headers["x-app"], "cli");
	});
});

describe("profile payload rules", () => {
	test("profilePrompt: replace 时 system 和 tools 被捕获内容整体替换，pi 自己的提示词和工具不再出现", () => {
		const config = { ...defaultConfig(), profile: PROFILE, profilePrompt: "replace" as const };
		const wire = resolveWire(config);
		assert.ok(wire);
		const payload: AnthropicPayload = {
			model: "claude-sonnet-4-6",
			system: [{ type: "text", text: "You are pi." }],
			tools: [{ name: "read", description: "pi read", input_schema: { type: "object" } }],
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 4096,
			stream: true,
		};
		const out = createPayloadRewriter(config, wire).rewrite(payload, ctx);
		assert.deepEqual(out.payload.system, wire.profile.system);
		assert.deepEqual(out.payload.tools, wire.profile.tools);
		assert.equal(out.payload.betas, undefined);
		assert.equal(out.payload.max_tokens, 4096);
		assert.equal(out.payload.messages, payload.messages);
		assert.ok(out.summaries.some((line) => line.startsWith("system: replaced")));
		assert.ok(out.summaries.some((line) => line.startsWith("tools: replaced")));
	});

	test("无 profile 时仍走通用的提示词和诱饵工具规则", () => {
		const config = defaultConfig();
		const payload: AnthropicPayload = {
			model: "claude-sonnet-4-6",
			system: [{ type: "text", text: "You are pi." }],
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 4096,
			stream: true,
		};
		const out = createPayloadRewriter(config).rewrite(payload, ctx);
		const system = out.payload.system;
		assert.ok(Array.isArray(system));
		const [first] = system;
		assert.ok(first);
		assert.equal(first.text, config.systemPrompt);
		assert.ok((out.payload.tools ?? []).some((tool) => tool.name === "Read"));
	});

	test("replaceSystemRule 不改动传入的捕获数据", () => {
		const blocks = [{ type: "text" as const, text: "captured" }];
		const rule = replaceSystemRule(blocks);
		const out = rule.apply({ model: "m", messages: [], max_tokens: 1, stream: true }, ctx);
		assert.deepEqual(out.payload.system, blocks);
		assert.notEqual(out.payload.system?.[0], blocks[0]);
	});
});
