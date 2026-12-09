/**
 * pi marks a 1M-context model with a trailing [1m] / [1M] that no relay accepts on the wire.
 * The suffix is stripped from `model`; the context window it implies travels as a beta instead.
 */

export const MODEL_1M_SUFFIX = /\[1m\]$/i;

export function has1mSuffix(modelId: string | undefined): boolean {
	return modelId !== undefined && MODEL_1M_SUFFIX.test(modelId);
}
