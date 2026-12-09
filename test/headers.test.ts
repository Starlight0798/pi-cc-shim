import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { applySessionIdHeader, getHeader, HeaderRewriter, mergeBetaHeader, setHeader } from "../src/headers.ts";
import type { ProviderHeaders } from "../src/types.ts";

describe("setHeader", () => {
	test("新增与同名覆盖", () => {
		const headers: ProviderHeaders = { "x-app": "old" };
		setHeader(headers, "x-app", "cli");
		setHeader(headers, "User-Agent", "ua");
		assert.deepEqual(headers, { "x-app": "cli", "User-Agent": "ua" });
	});

	test("大小写不同的旧键置 null（pi 约定 null = 删除）而不是残留", () => {
		const headers: ProviderHeaders = { "user-agent": "codex-tui/0.1", "USER-AGENT": "x" };
		setHeader(headers, "User-Agent", "claude-cli/2.1.274 (external, cli)");
		assert.deepEqual(headers, {
			"user-agent": null,
			"USER-AGENT": null,
			"User-Agent": "claude-cli/2.1.274 (external, cli)",
		});
	});

	test("getHeader 大小写不敏感且跳过 null", () => {
		assert.equal(getHeader({ "user-agent": null, "User-Agent": "ua" }, "USER-agent"), "ua");
		assert.equal(getHeader({}, "x"), undefined);
	});
});

describe("applySessionIdHeader", () => {
	test("缺失时写入并返回摘要", () => {
		const headers: ProviderHeaders = {};
		assert.deepEqual(applySessionIdHeader(headers, "x-claude-code-session-id", "s1"), [
			'x-claude-code-session-id: set to "s1"',
		]);
		assert.equal(headers["x-claude-code-session-id"], "s1");
	});

	test("大小写不同的旧值被覆盖，旧写法置 null", () => {
		const headers: ProviderHeaders = { "X-Claude-Code-Session-Id": "old" };
		assert.deepEqual(applySessionIdHeader(headers, "x-claude-code-session-id", "s2"), [
			'x-claude-code-session-id: "old" → "s2"',
		]);
		assert.deepEqual(headers, { "X-Claude-Code-Session-Id": null, "x-claude-code-session-id": "s2" });
	});

	test("值相同不重复写入", () => {
		const headers: ProviderHeaders = { "x-claude-code-session-id": "s3" };
		assert.deepEqual(applySessionIdHeader(headers, "x-claude-code-session-id", "s3"), [
			'x-claude-code-session-id: already "s3"',
		]);
	});

	test("名字为空表示关闭该规则", () => {
		const headers: ProviderHeaders = {};
		assert.deepEqual(applySessionIdHeader(headers, "", "s4"), []);
		assert.deepEqual(headers, {});
	});
});

describe("HeaderRewriter", () => {
	const rewriter = new HeaderRewriter({ "User-Agent": "ua", "x-app": "cli" });

	test("原地改写并返回摘要", () => {
		const headers: ProviderHeaders = { "user-agent": "pi/0.85", "x-app": "cli", "x-api-key": "k" };
		const summaries = rewriter.apply(headers);
		assert.equal(headers["User-Agent"], "ua");
		assert.equal(headers["user-agent"], null);
		assert.equal(headers["x-api-key"], "k", "不动鉴权头");
		assert.deepEqual(summaries, ['User-Agent: "pi/0.85" → "ua"', 'x-app: already "cli"']);
	});

	test("空对象也能写入", () => {
		const headers: ProviderHeaders = {};
		const summaries = rewriter.apply(headers);
		assert.deepEqual(headers, { "User-Agent": "ua", "x-app": "cli" });
		assert.deepEqual(summaries, ['User-Agent: set to "ua"', 'x-app: set to "cli"']);
	});
});

describe("mergeBetaHeader", () => {
	test("把配置里的 beta 并进 profile 的 anthropic-beta 头，保留原有顺序", () => {
		const headers: ProviderHeaders = { "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14" };
		const summaries = mergeBetaHeader(headers, ["context-1m-2025-08-07"], false);
		assert.equal(getHeader(headers, "anthropic-beta"), "claude-code-20250219,interleaved-thinking-2025-05-14,context-1m-2025-08-07");
		assert.deepEqual(summaries, ["anthropic-beta: added context-1m-2025-08-07"]);
	});

	test("1M 模型即使 betas 为空也补上 context-1m", () => {
		const headers: ProviderHeaders = { "anthropic-beta": "claude-code-20250219" };
		mergeBetaHeader(headers, [], true);
		assert.equal(getHeader(headers, "anthropic-beta"), "claude-code-20250219,context-1m-2025-08-07");
	});

	test("已有的 beta 不重复，且摘要如实说明", () => {
		const headers: ProviderHeaders = { "anthropic-beta": "context-1m-2025-08-07" };
		const summaries = mergeBetaHeader(headers, ["context-1m-2025-08-07"], true);
		assert.equal(getHeader(headers, "anthropic-beta"), "context-1m-2025-08-07");
		assert.deepEqual(summaries, ["anthropic-beta: already carries context-1m-2025-08-07"]);
	});

	test("没有要补的 beta 时不动头", () => {
		const headers: ProviderHeaders = { "anthropic-beta": "x" };
		assert.deepEqual(mergeBetaHeader(headers, [], false), []);
		assert.equal(getHeader(headers, "anthropic-beta"), "x");
	});
});
