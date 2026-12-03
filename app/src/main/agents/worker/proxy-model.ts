import { APICallError } from "ai";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import type { SerializedError, WorkerTarget } from "./protocol";

/**
 * A model in the worker that has no key. Each call is sent to main, which runs it on the real model.
 * Only doGenerate is needed: the ApiRunner uses generate, not stream.
 */
export function proxyModel(target: WorkerTarget, rpc: (method: "model.generate" | "model.abort", args: unknown) => Promise<unknown>): LanguageModelV4 {
	let next = 0;
	return {
		specificationVersion: "v4",
		provider: `rozi-proxy.${target.kind}`,
		modelId: target.modelId,
		supportedUrls: {},
		async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
			const callId = ++next;
			const { abortSignal, ...rest } = options;
			if (abortSignal?.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
			const onAbort = () => void rpc("model.abort", { callId }).catch(() => {});
			abortSignal?.addEventListener("abort", onAbort, { once: true });
			try {
				return (await rpc("model.generate", { callId, options: rest })) as LanguageModelV4GenerateResult;
			} finally {
				abortSignal?.removeEventListener("abort", onAbort);
			}
		},
		doStream() {
			throw new Error("Streaming is not used by agent runs.");
		},
	};
}

/** Error -> plain data (main side). */
export function serializeError(err: unknown): SerializedError {
	const e = err as Partial<SerializedError> & { name?: string; message?: string };
	if (APICallError.isInstance(err)) {
		return {
			name: err.name,
			message: err.message,
			statusCode: err.statusCode,
			isRetryable: err.isRetryable,
			responseHeaders: err.responseHeaders,
			responseBody: err.responseBody?.slice(0, 2000),
			url: err.url,
		};
	}
	return { name: e?.name ?? "Error", message: e?.message ?? String(err), statusCode: e?.statusCode };
}

/** Plain data -> Error (worker side). Provider errors become APICallError again, so retries and rate-limit checks still work. */
export function deserializeError(e: SerializedError): Error {
	if (e.statusCode !== undefined || e.name === "AI_APICallError") {
		return new APICallError({
			message: e.message,
			url: e.url ?? "rozi-proxy",
			requestBodyValues: {},
			statusCode: e.statusCode,
			responseHeaders: e.responseHeaders,
			responseBody: e.responseBody,
			isRetryable: e.isRetryable ?? false,
		});
	}
	return Object.assign(new Error(e.message), { name: e.name });
}

/** Strips parts that cannot cross the process line or are not needed (raw bodies). */
export function cleanResult(r: LanguageModelV4GenerateResult): LanguageModelV4GenerateResult {
	const { request, response, ...rest } = r;
	return {
		...rest,
		request: request ? { url: request.url } : undefined,
		response: response ? { id: response.id, timestamp: response.timestamp, modelId: response.modelId, headers: response.headers } : undefined,
	} as LanguageModelV4GenerateResult;
}
