import type { ProviderHeaders } from "./types.ts";

/**
 * Case-insensitively override one request header.
 *
 * event.headers may already contain the same name with different casing (from models.json headers or pi's attribution headers).
 * pi-ai then merges with Object.assign (case-sensitive) and the SDK normalizes case-insensitively;
 * only by explicitly setting the other spellings to null (pi's convention: null = delete) can we guarantee ours is the only value left.
 */
export function setHeader(headers: ProviderHeaders, name: string, value: string): void {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key !== name && key.toLowerCase() === lower) headers[key] = null;
	}
	headers[name] = value;
}

export function getHeader(headers: ProviderHeaders, name: string): string | undefined {
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower && value !== null) return value;
	}
	return undefined;
}

/**
 * Claude Code identifies the session with a header whose value is the same UUID it puts in metadata.user_id.session_id.
 * The value is per session, so it cannot come from the static overrides in the config file.
 * Returns the change summary, or nothing when the field is set to an empty name (rule off).
 */
export function applySessionIdHeader(headers: ProviderHeaders, name: string, sessionId: string): string[] {
	if (name.length === 0) return [];
	const before = getHeader(headers, name);
	setHeader(headers, name, sessionId);
	if (before === undefined) return [`${name}: set to "${sessionId}"`];
	if (before === sessionId) return [`${name}: already "${sessionId}"`];
	return [`${name}: "${before}" → "${sessionId}"`];
}

/** The beta that unlocks a 1M context window; Claude Code sends it per model, pi sends it for every [1m] model */
export const CONTEXT_1M_BETA = "context-1m-2025-08-07";

/**
 * Claude Code carries its beta list only in the anthropic-beta header. A profile replaces that header and deletes
 * payload.betas, so the betas pi itself would have sent (config `betas`, plus the 1M one for a [1m] model) are merged
 * into the captured list here instead of being dropped silently.
 */
export function mergeBetaHeader(headers: ProviderHeaders, betas: readonly string[], oneMillionModel: boolean): string[] {
	const wanted =
		oneMillionModel && !betas.includes(CONTEXT_1M_BETA) ? [...betas, CONTEXT_1M_BETA] : [...betas];
	if (wanted.length === 0) return [];
	const name = "anthropic-beta";
	const current = (getHeader(headers, name) ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value.length > 0);
	const missing = wanted.filter((beta) => !current.includes(beta));
	if (missing.length === 0) return [`${name}: already carries ${wanted.join(", ")}`];
	setHeader(headers, name, [...current, ...missing].join(","));
	return [`${name}: added ${missing.join(", ")}`];
}

export class HeaderRewriter {
	readonly #overrides: Readonly<Record<string, string>>;

	constructor(overrides: Readonly<Record<string, string>>) {
		this.#overrides = overrides;
	}

	/** Mutates in place (pi ignores this hook's return value); returns a change summary per header */
	apply(headers: ProviderHeaders): string[] {
		const summaries: string[] = [];
		for (const [name, value] of Object.entries(this.#overrides)) {
			const before = getHeader(headers, name);
			setHeader(headers, name, value);
			if (before === undefined) summaries.push(`${name}: set to "${value}"`);
			else if (before === value) summaries.push(`${name}: already "${value}"`);
			else summaries.push(`${name}: "${before}" → "${value}"`);
		}
		return summaries;
	}
}
