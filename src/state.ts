export interface StatusRecord {
	/** HTTP status code; undefined when it cannot be parsed from the error text */
	code?: number;
	at: string;
	/** response = successful response seen by after_provider_response; error = parsed from the assistant error message */
	source: "response" | "error";
	model?: string;
	message?: string;
}

export interface InjectionRecord {
	at: string;
	model: string;
	summaries: string[];
}

/** Session-level state; fully reset whenever session_start fires (/new, /resume, etc.) */
export interface SessionState {
	enabled: boolean;
	lastStatus?: StatusRecord;
	lastInjection?: InjectionRecord;
	/** Stub tool names this extension appended to the last request, used to detect stray model calls */
	decoyNames: ReadonlySet<string>;
	/**
	 * Whether the most recent provider request was rewritten. Response-side rewrites (decoy hints, Claude Code tool
	 * names) only make sense for a request this extension shaped, so a request it skipped must clear this flag.
	 */
	lastRequestRewritten: boolean;
	alertedStatus?: number;
}

export function createSessionState(enabled: boolean): SessionState {
	return { enabled, decoyNames: new Set(), lastRequestRewritten: false };
}

export function resetSessionState(state: SessionState, enabled: boolean): void {
	state.enabled = enabled;
	state.lastStatus = undefined;
	state.lastInjection = undefined;
	state.decoyNames = new Set();
	state.lastRequestRewritten = false;
	state.alertedStatus = undefined;
}
