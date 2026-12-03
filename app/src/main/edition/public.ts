/**
 * Public build: no Claude subscription. Same exports as personal.ts, typed against it,
 * but nothing here imports the Claude Agent SDK.
 */
import type * as Personal from "./personal";

const NOT_HERE = "The Claude subscription is not part of this build of Rozi. Use an API key provider.";

export const SUBSCRIPTION_AVAILABLE: typeof Personal.SUBSCRIPTION_AVAILABLE = false;

export const subscriptionAdapter: typeof Personal.subscriptionAdapter = () => {
	throw new Error(NOT_HERE);
};

export const claudeCliFound: typeof Personal.claudeCliFound = () => false;

export const subscriptionRunner: typeof Personal.subscriptionRunner = () => {
	throw new Error(NOT_HERE);
};
