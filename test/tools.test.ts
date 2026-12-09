import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	applyExactStringEdit,
	editParameters,
	piToolFor,
	selectExtraTools,
	retargetToolCalls,
	translateArguments,
	wireHistoryArguments,
	type PiToolInfo,
} from "../src/tools.ts";

interface CallBlock {
	type: string;
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

interface CallMessage {
	role: string;
	content: CallBlock[];
}

const assistantCall = (name: string, args: Record<string, unknown>): CallMessage => ({
	role: "assistant",
	content: [{ type: "toolCall", id: "t1", name, arguments: args }],
});

describe("retargetToolCalls", () => {
	test("Read 改名并把 file_path 转成 path", () => {
		const message = assistantCall("Read", { file_path: "/tmp/a.txt", offset: 2, limit: 5 });
		const out = retargetToolCalls<CallMessage>(message, ["read"]);
		assert.deepEqual(out?.content[0], {
			type: "toolCall",
			id: "t1",
			name: "read",
			arguments: { path: "/tmp/a.txt", offset: 2, limit: 5 },
		});
	});

	test("Edit 转成扩展注册的 cc_edit 工具，Claude Code 自有参数保持不变", () => {
		const message = assistantCall("Edit", { file_path: "/tmp/a.txt", old_string: "a", new_string: "b" });
		const out = retargetToolCalls<CallMessage>(message, ["cc_edit"]);
		assert.ok(out);
		const [block] = out.content;
		assert.ok(block);
		assert.equal(block.name, "cc_edit");
		assert.deepEqual(block.arguments, { file_path: "/tmp/a.txt", old_string: "a", new_string: "b" });
	});

	test("pi 没有同名工具时原样放行，让 pi 报未知工具而不是偷偷改路由", () => {
		const message = assistantCall("Agent", { prompt: "x" });
		assert.equal(retargetToolCalls(message, ["read", "bash"]), undefined);
	});

	test("工具未启用时也不改名", () => {
		const message = assistantCall("Bash", { command: "ls" });
		assert.equal(retargetToolCalls(message, ["read"]), undefined);
	});

	test("没有工具调用的消息返回 undefined", () => {
		assert.equal(retargetToolCalls({ role: "assistant", content: [{ type: "text", text: "hi" }] }, ["read"]), undefined);
	});
});

describe("translateArguments", () => {
	test("Bash 丢掉 Claude Code 自己才用的参数", () => {
		assert.deepEqual(translateArguments("Bash", { command: "ls", description: "list", run_in_background: true }), {
			command: "ls",
		});
	});

	test("Bash 把 Claude Code 的毫秒超时换算成秒，并按 600 秒封顶", () => {
		assert.deepEqual(translateArguments("Bash", { command: "sleep 1", timeout: 120_000 }), {
			command: "sleep 1",
			timeout: 120,
		});
		assert.deepEqual(translateArguments("Bash", { command: "sleep 1", timeout: 900_000 }), {
			command: "sleep 1",
			timeout: 600,
		});
	});

	test("WebSearch 的域名过滤拼进查询而不是丢掉", () => {
		const translated = translateArguments("WebSearch", {
			query: "pi coding agent",
			allowed_domains: ["example.com"],
			blocked_domains: ["spam.example"],
		});
		assert.equal(translated?.query, "pi coding agent site:example.com -site:spam.example");
		assert.equal(translateArguments("WebSearch", { query: "pi" })?.query, "pi");
	});

	test("缺少必填参数时返回 undefined", () => {
		assert.equal(translateArguments("Read", {}), undefined);
	});
});

describe("wireHistoryArguments", () => {
	test("Read 和 Write 把 path 换回 file_path，保留 Read 的窗口参数", () => {
		assert.deepEqual(wireHistoryArguments("read", { path: "/tmp/a", offset: 2, limit: 5 }), {
			file_path: "/tmp/a",
			offset: 2,
			limit: 5,
		});
		assert.deepEqual(wireHistoryArguments("write", { path: "/tmp/a", content: "x" }), {
			file_path: "/tmp/a",
			content: "x",
		});
	});

	test("Bash 把 pi 的秒换回 Claude Code 的毫秒并封顶", () => {
		assert.deepEqual(wireHistoryArguments("bash", { command: "sleep 1", timeout: 120 }), {
			command: "sleep 1",
			timeout: 120_000,
		});
		assert.deepEqual(wireHistoryArguments("bash", { command: "sleep 1", timeout: 900 }), {
			command: "sleep 1",
			timeout: 600_000,
		});
	});

	test("cc_edit 与注入的扩展工具不改参数", () => {
		assert.equal(wireHistoryArguments("cc_edit", { file_path: "/tmp/a", old_string: "a", new_string: "b" }), undefined);
		assert.equal(wireHistoryArguments("compress", { range: "1-2" }), undefined);
	});
});

describe("editParameters", () => {
	test("捕获的 Edit schema 直接复用", () => {
		const schema = { type: "object", properties: { file_path: {}, old_string: {}, new_string: {} } };
		assert.equal(editParameters(schema, "Edit"), schema);
	});

	test("捕获里缺参数时启动即失败", () => {
		assert.throws(() => editParameters({ type: "object", properties: { file_path: {} } }, "Edit"), /no longer has the old_string/);
	});
});

describe("applyExactStringEdit", () => {
	const dir = mkdtempSync(join(tmpdir(), "cc-shim-edit-"));

	test("唯一匹配时替换并写回", async () => {
		const file = join(dir, "one.txt");
		writeFileSync(file, "alpha beta\n");
		const result = await applyExactStringEdit({ file_path: file, old_string: "beta", new_string: "gamma" });
		assert.match(result, /1 replacement/);
		assert.equal(readFileSync(file, "utf8"), "alpha gamma\n");
	});

	test("new_string 里的 $ 按字面写入", async () => {
		const file = join(dir, "dollar.txt");
		writeFileSync(file, "const a = 1;\n");
		await applyExactStringEdit({ file_path: file, old_string: "1", new_string: "cost: $& dollars" });
		assert.equal(readFileSync(file, "utf8"), "const a = cost: $& dollars;\n");
	});

	test("空 old_string 直接报错", async () => {
		const file = join(dir, "empty.txt");
		writeFileSync(file, "alpha\n");
		await assert.rejects(() => applyExactStringEdit({ file_path: file, old_string: "", new_string: "x" }), /must not be empty/);
		assert.equal(readFileSync(file, "utf8"), "alpha\n");
	});

	test("匹配不到时报错且不改文件", async () => {
		const file = join(dir, "none.txt");
		writeFileSync(file, "alpha\n");
		await assert.rejects(() => applyExactStringEdit({ file_path: file, old_string: "zzz", new_string: "y" }), /was not found/);
		assert.equal(readFileSync(file, "utf8"), "alpha\n");
	});

	test("多处匹配时拒绝猜测，replace_all 才全部替换", async () => {
		const file = join(dir, "many.txt");
		writeFileSync(file, "a\na\n");
		await assert.rejects(() => applyExactStringEdit({ file_path: file, old_string: "a", new_string: "b" }), /appears 2 times/);
		assert.equal(readFileSync(file, "utf8"), "a\na\n");
		assert.match(
			await applyExactStringEdit({ file_path: file, old_string: "a", new_string: "b", replace_all: true }),
			/2 replacements/,
		);
		assert.equal(readFileSync(file, "utf8"), "b\nb\n");
	});

	test("参数类型不对时明确报错", async () => {
		await assert.rejects(() => applyExactStringEdit({ file_path: 1, old_string: "a", new_string: "b" }), /as strings/);
	});
});

describe("selectExtraTools", () => {
	const piTool = (name: string, extra: Partial<PiToolInfo> = {}): PiToolInfo => ({
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: { path: { type: "string" } } },
		exposure: "direct",
		...extra,
	});

	test("mcp 模式加前缀，并把 parameters 放到 input_schema", () => {
		const { tools, names } = selectExtraTools([piTool("compress")], "mcp", ["Read", "Edit"]);
		assert.deepEqual(tools, [
			{
				name: "mcp__pi__compress",
				description: "compress tool",
				input_schema: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		assert.deepEqual([...names], [["compress", "mcp__pi__compress"]]);
	});

	test("已经有 Claude Code 名字的工具不重复发送", () => {
		const pool = [piTool("read"), piTool("bash"), piTool("fetch_content"), piTool("todo")];
		assert.deepEqual(selectExtraTools(pool, "mcp", []).tools.map((t) => t.name), ["mcp__pi__todo"]);
	});

	test("只发送真的声明给模型的 exposure", () => {
		const pool = ["direct", "model-only", "codemode", "deferred", "hidden"].map((exposure, index) =>
			piTool(`t${index}`, { exposure }),
		);
		assert.deepEqual(selectExtraTools(pool, "mcp", []).tools.map((t) => t.name), ["mcp__pi__t0", "mcp__pi__t1"]);
	});

	test("all 模式保留 pi 名字，撞上捕获名单就报错", () => {
		assert.deepEqual(selectExtraTools([piTool("compress")], "all", ["Read"]).tools.map((t) => t.name), ["compress"]);
		assert.throws(() => selectExtraTools([piTool("TodoWrite")], "all", ["TodoWrite"]), /the profile already carries/);
	});

	test("none 模式什么都不发", () => {
		const { tools, names } = selectExtraTools([piTool("compress")], "none", []);
		assert.deepEqual(tools, []);
		assert.equal(names.size, 0);
	});

	test("缺名字或 schema 时失败，而不是发一个残缺定义", () => {
		assert.throws(() => selectExtraTools([piTool("", {})], "mcp", []), /without a name/);
		assert.throws(() => selectExtraTools([piTool("x", { parameters: "nope" })], "mcp", []), /no description or parameter schema/);
	});
});

describe("piToolFor", () => {
	test("Claude Code 名字按当前启用的工具路由", () => {
		assert.equal(piToolFor("Read", ["read"]), "read");
		assert.equal(piToolFor("Edit", ["cc_edit"]), "cc_edit");
		assert.equal(piToolFor("Read", ["bash"]), undefined);
	});

	test("额外工具靠前缀换回 pi 名字，不是 pi 的服务器前缀一律不认", () => {
		assert.equal(piToolFor("mcp__pi__compress", ["compress"]), "compress");
		// 前缀只有本扩展会加，后缀就是工具本名：不在本次会话里也让 pi 自己报“没有这个工具”，而不是报一串线上名
		assert.equal(piToolFor("mcp__pi__compress", ["read"]), "compress");
		assert.equal(piToolFor("mcp__other__x", ["x"]), undefined);
	});
});
