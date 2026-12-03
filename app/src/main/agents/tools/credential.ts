import { z } from "zod";
import { CredentialRequest, HANDLE_RE, REQUEST_CREDENTIAL_TOOL } from "@shared/credentials";
import { defineTool, type ToolDef } from "./registry";

/**
 * request_credential (TASK-114): the agent asks the owner for access to one service (an API key, a token, an account
 * name). The run stops at its last checkpoint; the owner sees a form on the Needs You page built from this request,
 * with the agent's name from the saved run. Filled in: main seals the values and the call returns only a handle.
 * Declined: the call is refused with the owner's reason. Passwords, codes, PINs, card and bank fields are refused.
 */
export function requestCredentialTool(): ToolDef<typeof CredentialRequest> {
	return defineTool({
		name: REQUEST_CREDENTIAL_TOOL,
		description:
			'Asks the owner for access to one service: an API key, access token, user name or account ID. Give a short service name (like "fiverr-api"), why you need it, and the fields. You get a handle like cred_..., never the value; pass the handle to the tool that uses the service. Never ask for a website password, a code from SMS or email, a PIN, or card or bank details: the owner signs in to websites directly.',
		input: CredentialRequest,
		approval: "owner",
		timeoutMs: 5_000,
		handler: async (input, ctx) => {
			// Main sends the handle only after it sealed the owner's values for this exact call.
			const handle = ctx.ownerNote?.trim() ?? "";
			if (!HANDLE_RE.test(handle)) throw new Error("No credential was saved for this request.");
			return `The owner gave access to "${input.service}". Your handle is ${handle}. Pass it to the tool that uses ${input.service}. You never see the value.`;
		},
	});
}

/** Dev-only (test hooks): the one service the broker check uses. Main sends the value to a local test server. */
export const TEST_CREDENTIAL_TOOL = "test_credential_echo";
export const TEST_SERVICE = "test-echo";
const TestInput = z.object({ handle: z.string().regex(HANDLE_RE), message: z.string().min(1).max(500) });

export function testCredentialTool(use: (handle: string, service: string, input: unknown) => Promise<string>): ToolDef<typeof TestInput> {
	return defineTool({
		name: TEST_CREDENTIAL_TOOL,
		description: "Dev check only. Sends a message to the local test server with the credential behind a handle.",
		input: TestInput,
		approval: "none",
		timeoutMs: 10_000,
		handler: async (input) => use(input.handle, TEST_SERVICE, { message: input.message }),
	});
}
