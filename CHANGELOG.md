# Changelog

## 0.3.1 (2026-12-31)

- Open roles from Personio job boards (`<company>.jobs.personio.de` or `.jobs.personio.com`), read from the board's public XML feed with the same rules as the other boards: only a board the company's own site links to, and only postings published in the last 60 days. Each posting links to its own page and lists every office it names. A closed or unknown board (404) gives nothing. Thanks to @wiks-sq for checking the feed on live boards (#32).
- Dependencies: `nodemailer` 11.4.1 (malformed addresses are refused instead of repaired; the sender line Outlevo builds reads the same), `mailparser` 3.15.17 (bundles the domutils fix for CVE-2026-145164 and CVE-2026-145165), `imapflow` 2.15.3, `@modelcontextprotocol/sdk` 1.32.3, `@anthropic-ai/sdk` 1.20.0, `undici` 8.14.1.

## 0.3.0 (2026-12-16)

- Runs on the plan you already pay for, with no API key: `model.provider` is now `auto` by default (your `ANTHROPIC_API_KEY` if set, else Claude Code on your Claude plan, else Codex on your ChatGPT plan). With Claude Code, `start` finds companies by itself too: the search gets Claude Code's web search tool and nothing else. A config that names a provider keeps it.
- `CLAUDE.md`: open Claude Code in an empty folder and say "set up Outlevo for <your site>".
- `outlevo mcp`: a local MCP server over stdio for Claude Desktop, Codex or any MCP client. Tools `status`, `list_companies`, `company`, `list_drafts`, `draft`, `replies` and `revise_draft`, each answering with a short markdown card and the raw fields. Read and draft only: nothing can approve, send, reject, suppress, stop or resume. `revise_draft` uses the same rewrite and checks as `outlevo rewrite`, and the result waits for approval. Text from pages and replies is shown as quoted text. New dependency: `@modelcontextprotocol/sdk` (and `zod`).
- A second subscription provider: the OpenAI Codex command-line tool, `outlevo config set model.provider codex-cli`. Runs `codex exec` read-only in an empty private folder, no web search, with the same daily ceiling on model calls.
- Open roles from Recruitee (`<company>.recruitee.com`) and Workable (`apply.workable.com/<account>`) job boards, with the same rules as Greenhouse, Lever and Ashby: only a board the company's own site links to, carrying its name, and only postings with a publication date in the last 60 days. A Recruitee posting may link to the company's own careers domain. SmartRecruiters is not supported: its API's robots.txt allows no crawler but LinkedIn's.
- Opt-out phrases in Dutch, Swedish, Danish, Czech and Ukrainian. In Russian, "отпишусь" ("I'll write back") no longer counts as a request to stop.
- `outlevo check -` reads the email from stdin: `pbpaste | outlevo check -`.
- `outlevo companies import` says which column the domains came from (`domain`, `website`, `url`, ...).
- Meetings booked through SavvyCal count, from `savvycal.com` and only with a sender your mail provider verified.
- Dependencies: `@anthropic-ai/sdk` 1.6.0, `imapflow` 2.11.0, `mailparser` 3.14.2, `nodemailer` 10.4.0, `undici` 8.12.4.

## 0.2.0 (2026-11-09)

- `outlevo enrich <list.csv>`: researches the companies of your own list from their own sites and writes `list.enriched.csv` with your columns first, then whether each fits, why (with its quote and source), who to write to and the status. Contacts come only from a page that names them or from your own Hunter key. It prints an estimate of model calls and asks before it goes ahead (`--yes` skips the question), never pays twice for a company already researched, and respects `model.max_calls_per_day`. Name your site with `--website` if there was no `outlevo start` here.
- `--ask "question"` on `start` and `enrich`, repeatable up to 10 times: your own question answered for each company from its pages, with a quote and its source, or `not found`. An answer is kept only if its quote is on the page it names. In `enrich` the answers are CSV columns; in `start` they are in the pack's `index.html`, `companies.csv` and `emails/`.
- A list may name its website column `domain`, `website`, `url`, `site`, `company_domain`, `company_website` and a few more, in `companies import` and `--won`/`--lost` as well.

## 0.1.1

Published on npm: `npx outlevo start https://yourcompany.com`. The repository moved to the Outlevo organization.

- The local model tool is now the provider `local-cli`: `outlevo config set model.provider local-cli`. Change a config that used the old name.
- An example sales pack made from a fictional company, at https://outlevo.github.io/outlevo-community/.
- The README opens with one line, a demo GIF and a quick start that copies and runs.
- The package always builds before it is packed, so it never ships an old `dist`.

## 0.1.0

The first version: give it your website, get your sales pack.

**The sales pack**
- `outlevo start` reads your site, works out who to sell to, finds companies, researches them and writes three emails each, with every claim tied to a quote on the page it names.
- The ICP can come from up to 15 companies you won and 15 you lost.
- `outlevo rewrite` and `outlevo drop` change the pack in words.
- A connection note and a follow-up per company to send by hand from your own LinkedIn (`linkedin.md`). Nothing touches LinkedIn.

**Signals**
- Open roles from the Greenhouse, Lever or Ashby board a company's own site links to.
- SEC Form D filings, counted only when the issuer's name is the company's and its address or phone is on the company's own pages.
- `outlevo signals import`: posts you found yourself, which the first email and note can open on.

**From approved email to meeting**
- Contacts from your Hunter key or your own list, addressed to the people closest to your buyers.
- Sends only what you approve, from your own mailbox, with a ceiling of 50 a day.
- Reads replies, stops on an opt-out or a bounce, drafts answers with your booking link, and counts meetings from proven booking emails.
- `outlevo dashboard`: a local page with the funnel, the queue and what your model calls add up to.

**Outlevo Cloud, if you want it:** `outlevo cloud` finds contacts or hands a campaign over.
