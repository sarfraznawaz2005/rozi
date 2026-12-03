# Listening Sources — Template

Copy this file into your project (for example, as a listening-sources file) and fill in the brackets. The agent reads it when running the [listening workflow](listening.md).

Delete sections you don't use. Keep this short and current — stale sources are worse than no sources.

---

## What We're Listening For

**Brand / product:** [Your product name]
**Category:** [e.g., "AI writing assistant", "Postgres GUI"]
**Goal:** [e.g., "find people switching from Notion", "engage with B2B SaaS founders 50-200 employees"]

## ICP (for scoring)

Used by the [scoring rubric](listening.md#scoring-rubric) to judge ICP fit.

- **Role:** [e.g., "founder, head of marketing, marketing ops lead"]
- **Company stage:** [e.g., "seed to Series B SaaS, 10-200 employees"]
- **Industry:** [e.g., "B2B SaaS, infra, devtools"]
- **Signals they're a fit:** [e.g., "writes about GTM, runs paid ads, recently raised"]

---

## Target Accounts

Engage with **every** post from these accounts when relevant. Keep this list to 20-50 max.

### LinkedIn (owner-browsed)
- [Name] — `[profile link]`
- [Name] — `[profile link]`

### X / Twitter (owner-browsed)
- [@handle]
- [@handle]

### Reddit (the owner checks these; agents do not open Reddit)
- u/[username]
- u/[username]

### Bluesky
- [handle.bsky.social]

### Blogs / Newsletters (RSS)
- [Name] — `[feed link]`
- [Name] — `[feed link]`

### YouTube channels (RSS)
- [Name] — channel ID `UCxxxxxxxx`

---

## Keywords (intent signals)

Search across all platforms. Run these through HN and Bluesky (and give them to the owner for Reddit) on the [daily loop](listening.md#the-daily-triage-loop).

### High-intent (someone shopping or switching)
- `"alternative to [competitor]"`
- `"looking for a [category] tool"`
- `"recommend a [category]"`
- `"switching from [competitor]"`
- `"frustrated with [competitor]"`

### Problem signals (someone in pain)
- `"[category] is so [bad/hard/expensive]"`
- `"why is [category] [problem]"`
- `"hate [pain point]"`

### Brand mentions
- `"[your brand]"`
- `"[your brand misspelling]"`
- `"[your domain]"`

### Competitor mentions (monitor for switching language)
- `"[competitor 1]"`
- `"[competitor 2]"`

---

## Subreddits

Checked on the daily loop.

- r/SaaS
- r/Entrepreneur
- r/[your niche, e.g., "marketing", "devtools"]
- r/[adjacent community]

---

## Saved Searches (manual / owner-browsed)

Saved searches the owner opens to scan by hand.

### LinkedIn saved searches
- [Search name] — `[saved search link]`

### LinkedIn (regular)
- Posts hashtag — `[hashtag feed link]`

### X advanced search
- [Search name] — `[search link, Latest mode]`

---

## Do Not Engage

Save yourself the regret.

- Accounts known for bad-faith dunking: [@handle], [@handle]
- Blocked brands / competitors who'll screenshot: [list]
- Topics to avoid: [politics, [your founder's hot takes], etc.]

---

## Notes for the Agent

- When asked for "today's top 10," output in the format defined in [listening.md](listening.md#the-daily-triage-loop)
- For LinkedIn and X, the owner browses and shares the posts; do not log in or scrape
- For everything else, read the public sources described in [listening.md](listening.md#sources)
- Default lookback: 24h. User can override.
- Never post — output drafts; the user approves and posts manually
