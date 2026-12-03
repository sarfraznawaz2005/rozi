# Public job board URLs

Three providers cover most public company career pages. All three are plain JSON GETs with no key, no account, and no special headers. Use the web read tool that Rozi gives you. Try them in this order for a company. A 404 means "not this provider", not a failure.

## 1. Greenhouse

URL: `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs?content=true`

- `content=true` adds the full job text (HTML). Leave it out for a shorter list.
- Reply: `{"jobs":[{"id":..., "title":..., "location":{"name":...}, "absolute_url":..., "updated_at":..., "content": "..." }]}`.
- A 404, or an HTML error page, means a wrong slug or a company not on Greenhouse.

## 2. Lever

URL: `https://api.lever.co/v0/postings/<slug>?mode=json`

- **`[]` (an empty list) is a valid reply.** The slug is real, and there are no open roles now. It is not a failure. Do not retry.
- `{"ok":false,"error":"Document not found"}` with **404** means a wrong slug or a company not on Lever. Try the next provider.
- Reply: a list of `{"id":..., "text": "<title>", "categories": {"location":..., "team":..., "commitment":...}, "hostedUrl":..., "createdAt": <epoch_ms>}`.

## 3. Ashby

URL: `https://api.ashbyhq.com/posting-api/job-board/<slug>`

- Reply: `{"jobs":[{"id":..., "title":..., "department":..., "team":..., "location":..., "employmentType":..., ...}]}`.

## Finding a company's slug

The slug is usually in the company's own careers page URL:

- Greenhouse: `boards.greenhouse.io/<slug>` or `job-boards.greenhouse.io/<slug>`
- Lever: `jobs.lever.co/<slug>`
- Ashby: `jobs.ashbyhq.com/<slug>`

If you do not have the careers page URL, try the plain guess (the company name in lower case, no spaces or punctuation) on all three, in order. Stop at the first 200 reply with real content. If all three give 404, the company uses another provider (for example Workday or iCIMS). Say so. Do not guess further.
