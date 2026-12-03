# Source of this skill

- From: `coreyhaines31/marketingskills`, folder `skills/customer-research/`
- Commit: `88c79f6528a9347420e57ceb1fff9a60de651768` (pinned 2026-11-06, TASK-009)
- License: MIT. The full text is in `LICENSE` in this folder. Keep it with these files.
- Not copied: the upstream `evals/evals.json`.

## Changes made for Rozi

Every file was read in full. Outside links, commands, and tool names of other agent products were removed.

Removed SparkToro (paid tool) and Pullpush, 2 outside links, `.agents/`/`.claude/` paths and references to skills Rozi does not bundle. Added: read only public content, follow site terms, no logging in or joining to harvest posts, no anti-bot evasion, no posting or DMs to draw people out.

Reddit (2026-11-06, owner decision after a terms check): Reddit's User Agreement forbids scraping without written consent, robots.txt blocks all (`Disallow: /`), and the Data API Terms need a separate agreement for commercial use. So agents never open reddit.com; the owner browses Reddit and pastes posts in.
