import { z } from "zod";
import { SITE_ID_RE, SiteView } from "../browser/sites";
import { defineChannel, NoInput } from "./channels";

/** Websites on the Credentials page (TASK-118): the owner signs in to each site in its own browser profile. */
const Site = z.object({ id: z.string().regex(SITE_ID_RE) });

export const browserChannels = {
	list: defineChannel("browser:sites:list", NoInput, z.array(SiteView)),
	/** Opens normal Chrome on the site's profile at its sign-in page. Returns when the window is open. */
	signIn: defineChannel("browser:sites:signIn", Site, SiteView),
	/** Checks the site's account page now: signed in or out. */
	check: defineChannel("browser:sites:check", Site, SiteView),
};

export const browserEvents = { changed: "browser:changed" } as const;
