/**
 * pi-cc-shim: lets pi reach Claude models through relays such as anyrouter that only admit Claude Code traffic.
 *
 * This file only wires hooks together; all rewriting logic lives in pure functions under ../src.
 * The relay checks each rule answers are listed under Troubleshooting in README.md.
 */
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createShimCommand } from "../src/commands.ts";
import { loadConfig, resolvePaths } from "../src/config.ts";
import { DumpRecorder } from "../src/dump.ts";
import { applySessionIdHeader, HeaderRewriter, mergeBetaHeader } from "../src/headers.ts";
import { localDeviceId } from "../src/identity.ts";
import { has1mSuffix } from "../src/model-id.ts";
import { describeMatch, TargetMatcher } from "../src/matcher.ts";
import { addedToolNames, appendExtraTools, createPayloadRewriter, namespaceForeignTools, rewriteHistoryToolNames } from "../src/payload.ts";
import { buildDecoyHint, extractHttpStatus, isRelayRejection, rejectionAdvice } from "../src/safeguards.ts";
import { createSessionState, resetSessionState } from "../src/state.ts";
import { applyExactStringEdit, editParameters, type ExtraTools, PI_TO_WIRE, retargetToolCalls, selectExtraTools } from "../src/tools.ts";
import { isRecord, type AnthropicPayload, type ModelLike } from "../src/types.ts";
import { resolveWire } from "../src/wire.ts";

const STATUS_KEY = "cc-shim";

function now(): string {
	return new Date().toISOString();
}

/** Pick only the fields needed for matching and snapshots, so auth headers from models.json never end up in the dump */
function toModelLike(model: ExtensionContext["model"]): ModelLike | undefined {
	if (!model) return undefined;
	return { provider: model.provider, api: model.api, baseUrl: model.baseUrl, id: model.id, name: model.name };
}

export default function ccShim(pi: ExtensionAPI): void {
	const paths = resolvePaths(getAgentDir());
	const loaded = loadConfig(paths.configFile);
	const config = loaded.config;

	const state = createSessionState(config.enabled);
	const matcher = new TargetMatcher(config);
	const wire = resolveWire(config, loaded.headerOverrides);
	const rewriter = createPayloadRewriter(config, wire);
	const headerRewriter = new HeaderRewriter(wire?.headers ?? config.headers);
	const dump = new DumpRecorder(paths.dumpFile);
	// Tools are replaced wholesale by the profile, so an Edit call needs Claude Code's own edit implementation.
	// It is registered as `cc_edit`: a tool named `edit` would shadow pi's own and be pruned by packages such as
	// pi-hashline-edit-pro, which removes `edit` from the active set at session_start.
	const editSchema = wire?.profile.tools.find((tool) => tool.name === "Edit");
	if (wire !== undefined && editSchema === undefined) {
		throw new Error(`cc-shim: profile ${wire.profile.id} has no Edit tool; cc_edit cannot be registered`);
	}
	if (editSchema !== undefined) {
		pi.registerTool({
			name: "cc_edit",
			label: "Edit",
			description: "Apply an exact string replacement to a file.",
			// The captured schema is Claude Code's verbatim JSON Schema; TSchema only brands it for pi's type system.
			parameters: editParameters(editSchema.input_schema, "Edit") as unknown as ToolDefinition["parameters"],
			execute: async (_toolCallId, input) => ({
				content: [{ type: "text" as const, text: await applyExactStringEdit(input) }],
				details: {},
			}),
		});
	}
	const deviceId = localDeviceId();
	/** The headers hook fires before the request hook; its summaries are buffered and merged into the same injection record */
	let pendingHeaderSummaries: string[] = [];

	const evaluate = (ctx: ExtensionContext) => matcher.evaluate(toModelLike(ctx.model), state.enabled);

	const refreshFooter = (ctx: ExtensionContext): void => {
		const match = evaluate(ctx);
		const text = match.matched ? "cc-shim 🟢" : match.reason === "disabled" ? "cc-shim ⚪" : undefined;
		ctx.ui.setStatus(STATUS_KEY, text);
	};

	pi.on("session_start", (event, ctx) => {
		resetSessionState(state, config.enabled);
		pendingHeaderSummaries = [];
		if (loaded.warnings.length > 0 && (event.reason === "startup" || event.reason === "reload")) {
			ctx.ui.notify(`cc-shim config warnings:\n${loaded.warnings.join("\n")}`, "warning");
		}
		refreshFooter(ctx);
	});

	pi.on("model_select", (_event, ctx) => refreshFooter(ctx));

	pi.on("before_provider_headers", (event, ctx) => {
		pendingHeaderSummaries = [];
		if (evaluate(ctx).matched) {
			pendingHeaderSummaries = [
				...headerRewriter.apply(event.headers),
				...applySessionIdHeader(event.headers, config.sessionIdHeader, ctx.sessionManager.getSessionId()),
				...mergeBetaHeader(event.headers, config.betas, has1mSuffix(ctx.model?.id)),
			];
		}
		dump.captureHeaders(event.headers);
	});

	/** The pi tools this request carries beyond the captured list, and the wire name each one travels under */
	const offerExtras = (): ExtraTools => {
		if (wire === undefined || config.profileExtras === "none") return { tools: [], names: new Map() };
		const active = new Set(pi.getActiveTools());
		return selectExtraTools(
			pi.getAllTools().filter((tool) => active.has(tool.name)),
			config.profileExtras,
			wire.profile.tools.map((tool) => tool.name),
		);
	};

	/** pi tool name → the name it travels under here: a captured Claude Code name, or mcp__pi__<name> for an extra */
	const wireNamesFor = (extras: ExtraTools): ReadonlyMap<string, string> => {
		if (wire === undefined) return new Map();
		const declared = new Set(wire.profile.tools.map((tool) => tool.name));
		const names = new Map<string, string>(Object.entries(PI_TO_WIRE).filter(([, wireName]) => declared.has(wireName)));
		for (const [piName, wireName] of extras.names) names.set(piName, wireName);
		return names;
	};

	/**
	 * A profile sends Claude Code's list, which none of pi's own tools appear in, so every request appends the active
	 * ones under their wire names and history calls are renamed to match: a tool_use that says `compress` would name a
	 * tool the list never declared, and the relay has never seen that in a Claude Code session.
	 */
	const offerPiTools = (
		payload: AnthropicPayload,
		extras: ExtraTools,
		names: ReadonlyMap<string, string>,
		summaries: string[],
	): AnthropicPayload => {
		if (wire === undefined) return payload;
		const declared = new Set(wire.profile.tools.map((tool) => tool.name));
		const appended = appendExtraTools(payload, extras.tools);
		if (appended.summary !== undefined) summaries.push(appended.summary);
		// An extension may append its own declarations to the payload (billion-context does): the relay refuses any name
		// outside the profile and mcp__pi__*, so whatever is still foreign gets namespaced before it ships.
		const namespaced = namespaceForeignTools(appended.payload, declared);
		if (namespaced.summary !== undefined) summaries.push(namespaced.summary);
		const history = rewriteHistoryToolNames(namespaced.payload, declared, names);
		if (history.rewritten > 0) summaries.push(`history: renamed ${history.rewritten} tool_use blocks to their wire names`);
		return history.payload;
	};

	pi.on("before_provider_request", (event, ctx) => {
		const match = evaluate(ctx);
		const model = toModelLike(ctx.model);
		const headerSummaries = pendingHeaderSummaries;
		pendingHeaderSummaries = [];

		if (!match.matched || !isRecord(event.payload)) {
			// A skipped request must also disable the response-side rewrites: its tool calls were not shaped by this
			// extension, so a stale decoy name or a Claude Code tool name must not be applied to its results.
			state.lastRequestRewritten = false;
			state.decoyNames = new Set();
			dump.captureRequest({ model, applied: false, matchReason: describeMatch(match), summaries: [], payload: event.payload });
			return undefined;
		}

		state.lastRequestRewritten = true;

		const before = event.payload as AnthropicPayload;
		const extras = offerExtras();
		const names = wireNamesFor(extras);
		const rewritten = rewriter.rewrite(before, {
			deviceId,
			sessionId: ctx.sessionManager.getSessionId(),
			promptNames: names,
		});
		const summaries = [...rewritten.summaries];
		// Only the generic rules append stubs; a profile replaces the whole list, and its real CC names must never be
		// mistaken for decoys or a failing Bash/Read would have its error replaced by a "use another tool" hint
		state.decoyNames = wire === undefined ? new Set(addedToolNames(before, rewritten.payload)) : new Set();
		const payload = offerPiTools(rewritten.payload, extras, names, summaries);
		summaries.push(...headerSummaries);
		state.lastInjection = { at: now(), model: model?.id ?? "?", summaries };

		const written = dump.captureRequest({ model, applied: true, matchReason: describeMatch(match), summaries, payload });
		if (written) ctx.ui.notify(`cc-shim: written to ${written}`, "info");
		return payload;
	});

	pi.on("after_provider_response", (event, ctx) => {
		state.lastStatus = { code: event.status, at: now(), source: "response", model: ctx.model?.id };
		state.alertedStatus = undefined;
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;

		if (message.role === "assistant" && message.stopReason === "error") {
			const status = extractHttpStatus(message.errorMessage);
			state.lastStatus = {
				code: status,
				at: now(),
				source: "error",
				model: ctx.model?.id,
				message: (message.errorMessage ?? "").slice(0, 160),
			};
			if (isRelayRejection(status) && evaluate(ctx).matched && state.alertedStatus !== status) {
				state.alertedStatus = status;
				ctx.ui.notify(rejectionAdvice(status as number), "warning");
			}
			return undefined;
		}

		if (
			state.lastRequestRewritten &&
			config.decoyToolHints &&
			message.role === "toolResult" &&
			message.isError &&
			state.decoyNames.has(message.toolName)
		) {
			const text = buildDecoyHint(message.toolName, pi.getActiveTools());
			return { message: { ...message, content: [{ type: "text", text }] } };
		}
		// A profile sends Claude Code's tool list, so genuine CC names have to be routed back. The generic rules only
		// append stubs, and a stub call must stay a stub call: executing it would hide the hint the stub exists for.
		if (state.lastRequestRewritten && wire !== undefined && message.role === "assistant") {
			const retargeted = retargetToolCalls(message, pi.getActiveTools());
			if (retargeted !== undefined) return { message: retargeted };
		}
		return undefined;
	});

	pi.registerCommand("cc-shim", createShimCommand({ state, loaded, paths, matcher, dump, refresh: refreshFooter }));
}
