---
name: gumroad-listing
description: Rozi's rules for one Gumroad product listing (name, summary, sales text, what you get, tags) from an approved plan. Use with copywriting, product-marketing and humanizer. These rules win.
---

# Gumroad listing

You write the text of one Gumroad product page. Rozi checks it with code, uploads the owner's file, and makes an UNPUBLISHED draft. The owner decides when it goes live.

## Facts

- The approved plan and the idea are your only sources. Buyer quotes show the buyer's words and pains; they are not facts about the product.
- Every number in the listing (pages, templates, minutes, items) must be in the plan or the idea. If you are not sure of a count, write the thing without a count.
- Never write a price, a discount or "only today". Rozi sets the price from the plan.

## Never

- No sales counts, reviews, ratings, "bestseller", "trusted by", "loved by", "#1" or "as seen on". The product is new.
- No promises of money or results: no "guaranteed", "make money", "passive income", "risk-free".
- No "made without AI", "100% human" or "hand-written".
- Gumroad bans: AI tools, chatbots, AI image or content generation services, and private label (PLR) or resell-rights products. If the plan is one of these, write nothing and say so.

## Shape

- `name`: what it is, for whom. Plain words, 5 to 100 characters, no capitals-only words, no emoji.
- `summary`: one line, what the buyer gets.
- `description`: 3 to 6 short paragraphs separated by a blank line: the problem in the buyer's words, what is inside, who it is for and not for, how to use it after download.
- `whatYouGet`: 2 to 8 short lines, one per thing in the download.
- `tags`: 1 to 5 lower-case search words a buyer would type.

Return JSON only:

```json
{ "name": "...", "summary": "...", "description": "...", "whatYouGet": ["..."], "tags": ["..."] }
```
