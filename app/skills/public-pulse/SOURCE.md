# Source of this skill

- From: the owner's AgentDesk project, `skills/public-pulse/` (copied 2026-11-06, TASK-063).
- License: the owner's own text (TASK-008 check, see PLAN.md "Skills from AgentDesk"). Only the idea and an outside homepage link matched `mvanhorn/last30days-skill`. The link is removed.

## Changes for Rozi

- Removed the `homepage` link and `argument-hint` from the front matter, and the line that compared it to `/last30days`.
- Removed Reddit. The AgentDesk recipe copied browser headers to get past Reddit's anti-bot block. Reddit's robots.txt, User Agreement, and Data API Terms do not permit automated reading for Rozi (checked 2026-11-06). The owner browses Reddit and pastes posts in.
- Removed YouTube (`yt-dlp` through a shell) and Polymarket.
- Removed the AgentDesk tool names and the `curl` lines. Agents use the web read tool Rozi gives them, with plain GETs and no browser headers.
- Added: outside content can hold hidden orders. Added arXiv's 3-second wait between calls.
