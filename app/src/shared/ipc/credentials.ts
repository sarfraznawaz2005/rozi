import { z } from "zod";
import { CredentialInfo } from "../credentials";
import { defineChannel, NoInput, Ok } from "./channels";

/**
 * Credentials page and form (TASK-114). Values go one way only: from the form to main, on `submit`. No channel
 * ever returns a value.
 */
export const credentialsChannels = {
	list: defineChannel("credentials:list", NoInput, z.array(CredentialInfo)),
	/** The owner fills in the form of a waiting request (a Needs You item). Main reads the fields from the saved call. */
	submit: defineChannel("credentials:submit", z.object({ itemId: z.string().min(1).max(200), values: z.record(z.string().max(40), z.string().max(4000)) }), Ok),
	remove: defineChannel("credentials:remove", z.object({ id: z.string().min(1).max(60) }), Ok),
};

export const credentialsEvents = { changed: "credentials:changed" } as const;
