# Peak Nine — Teamleader Slack bot (Events API / webhook)

Chat with the Teamleader planning connector from Slack. The bot reuses this repo's
MCP server (`dist/index.js`) as its tool source, so every connector tool, including the
planning tools (capacity, reservations, plannable items), is available to it.

Connection: Slack Events API. The bot runs as an HTTP web service; Slack sends events to
`POST /slack/events`, verified with your Signing Secret. Runs on any always-on web host, so
it does not depend on your Mac.

Brain: Claude on the Anthropic API, running a tool-use loop over the Teamleader tools.

## 1. Slack app credentials

1. https://api.slack.com/apps → open your app.
2. **OAuth & Permissions** → **Bot Token Scopes** add: `app_mentions:read`, `chat:write`,
   `im:history`, `im:read`, `im:write`, `files:read` (to read attached PDFs and Word files). Then **Install to Workspace** and copy the
   **Bot User OAuth Token** (`xoxb-...`) → `SLACK_BOT_TOKEN`.
3. **Basic Information → App Credentials → Signing Secret**. Regenerate it (it was exposed in
   a screenshot), then copy the fresh value → `SLACK_SIGNING_SECRET`.
   (You do NOT need the App-Level Token, Client ID/Secret, or Verification Token for this.)

## 2. Anthropic key

https://console.anthropic.com → API Keys → Create Key → `ANTHROPIC_API_KEY`.
Requires billing/credits on the account; bills per use, separate from Cowork.

## 3. Dependencies (already handled)

The bot's dependencies (`@anthropic-ai/sdk`, `@slack/bolt`, `dotenv`) are already pinned in
`package.json`, so the host installs them automatically during the build. No local npm step needed.

## 4. Deploy to an always-on web host

Use a persistent web service (Render, Railway, Fly.io, or your own VPS). Do NOT use
serverless functions: the bot keeps a child process running and does multi-step tool loops,
which don't fit a function timeout.

Example with Render:
1. Push this repo to GitHub, then in Render: **New → Web Service** → connect the repo.
2. **Build command:** `npm install && npm run build`
3. **Start command:** `npm run slackbot`
4. **Environment:** add every variable from `.env.example` (bot token, signing secret,
   Anthropic key, the three Teamleader values, and `SLACK_WRITE_ALLOWLIST`). Do not commit `.env`.
5. Pick an **always-on instance**, not a free tier that sleeps. A sleeping service drops
   Slack's webhook, so the bot would miss messages.
6. Deploy. Render gives you an HTTPS URL like `https://peaknine-bot.onrender.com`.

## 5. Point Slack at the host

1. **Event Subscriptions** → toggle on → **Request URL:** `https://<your-host>/slack/events`.
   Wait for Slack to show **Verified** (Bolt answers the verification automatically).
2. Under **Subscribe to bot events** add `app_mention` and `message.im`. Save.
3. If prompted, reinstall the app.
4. In Slack, invite the bot to a channel (`/invite @your-bot`) or DM it.

Try it:
- "How much free capacity does Jonas have over the next two weeks?"
- "What's the Enabel field mission planned vs its budget?"
- "Plan 2 days for Jonas on the Ethias project next week." (write — allowlisted users only)

## Run locally for testing (optional)

Webhook mode needs a public URL even locally, so use a tunnel (e.g. ngrok):
```bash
cp slackbot/.env.example slackbot/.env   # fill it in
npm run build && npm run slackbot         # starts on PORT (default 3000)
# in another terminal: ngrok http 3000  -> use the https URL + /slack/events as the Request URL
```

## Notes & limits
- Capacity reflects Teamleader planning only and excludes Google Calendar load, so "free"
  can overstate real availability.
- Cost in revenue-vs-cost needs hourly rates you provide; Teamleader has no internal cost
  rate, so the bot won't invent one.
- Write actions are gated by `SLACK_WRITE_ALLOWLIST`. Strongly recommended to set it.
- Don't paste tokens/secrets into chats or screenshots. Store them only as host env vars.

## Modes

One hashtag and one emoji per mode, only at the very start of the message (right after @Pidgi).
`#help`, ❓ or "what can you do" lists them, per person: GTD and Launch only show for those who can use them.

| Mode | Tag | Emoji | What it does |
|---|---|---|---|
| Ask | none | | Normal questions. Writes only after a go. |
| Plan | `#plan` | 🗓️ | One draft plan per thread. Code blocks every write until "push the plan". Sticks to the thread. |
| Coach | `#coach` | 🧭 | One-on-one about your own planning. Code blocks every write. Sticks to the thread. |
| Task | `#task` | 📌 | A card for a Notion board. |
| GTD | `#gtd` | 🎙️ | Follow-ups from a recording (plain "GTD" still works). DM only. |
| Launch | `#launch` | 🚀 | Won deal → Teamleader project. Write list only. |

`#done` switches a sticky mode off, and so does another tag or 12 hours of quiet. Sticky modes are kept in
`<data dir>/modes.json`. Without a tag, board cards only come from an explicit ask ("add this to the
touchdown agenda", "task for Laura: ..."), never from a sentence that just mentions tasks.

## Hours and the 40% margin (founders only)

Every project keeps at least 40% margin; the internal budget is the rest, turned into hours per task.

- Cost rates live in Render, never in the repo: `PIDGI_COST_RATES` = `email=€ per hour` pairs, comma-separated.
  The team average (founders left out) is used at launch, when nobody is assigned yet.
- Launch card: per gate, if the offer's hours at the team average cost more than the internal budget, a
  warning says what margin is left and how many hours the budget covers. Warning only, the launch still works.
- Each task's Teamleader estimate is its hours budget (the launch sets it from the offer).
- `get_project_hours`: per task the budget, hours planned and by whom, hours left, and overruns, plus tracked
  hours on the project. In a founder's DM also planned cost against the internal budget and the margin.
  Everyone else gets hours only. Plan mode starts from it.
- During project setup Pidgi adds an hours-only table to the Notion project page.
- Not yet: tracked time per task (Teamleader gives it per project here) and costs per gate. Proactive alerts
  and hard limits are Epic 3.

## Money stays with the founders

Team members never see budgets, prices, rates, revenue, costs or margins. Code enforces it (`money.ts`), so
it doesn't depend on the model behaving:

- Money is only on for `FINANCE_VIEWERS` (default niels@ and jonas@peaknine.studio), and only in their DM with
  Pidgi. Everywhere else, including a founder asking in a channel:
  - Teamleader money tools (deals, quotations, invoices, products, ...) are refused.
  - Money fields (`{amount, currency}` objects, and fields named budget, price, rate, margin, cost, ...) are
    stripped from every other tool result before the model sees it.
  - Amounts are blanked out of the final answer ("€ (hidden)"), whatever the model wrote.
- Writes to places the team reads (Notion, Slack posts, channel names, bookmarks, calendar invites, Teamleader
  task and note texts) are refused when they contain an amount, also for the founders. Teamleader's own
  budget fields are not touched by this: that's where budgets belong.
- Task and GTD cards: amounts are blanked from drafts posted in channels, and from anything written to a
  board that isn't kept to the founders only.
- `#launch` only works for the founders, in their DM. `#help` hides it for everyone else.
- Dashboard: `DASHBOARD_KEY` is the team's key and shows planning only; the revenue fields are removed from
  its data. `DASHBOARD_FINANCE_KEY` (set it to a different secret) opens the Project finance tab and API cost.
  Without it there is no finance view. Pidgi only hands out the finance link in a founder's DM.

What code can't cover: people who can open the projects, deals or invoices in Teamleader itself, or read this
repository, can still see the money there.

## Own planning only (self-service)

People on `PLANNING_SELF_SERVICE` (comma-separated emails, default `sankhya@peaknine.studio`) may change
their **own** Teamleader planning through Pidgi without being on `SLACK_WRITE_ALLOWLIST`:

- book a reservation, only when it is assigned to themselves (not someone else, not a team)
- move or delete a reservation, only when it is theirs now (Pidgi checks their own reservations, a year
  back to a year ahead), and never hand it to someone else
- everything else that changes Teamleader (deals, projects, other people's planning) stays blocked

Their Slack email is matched to their Teamleader user by email. This is checked in code, not left to
the model. Set `PLANNING_SELF_SERVICE=` (empty) on Render to switch it off for everyone.

## Attachments

Pidgi reads files posted with a message: PDF, Word (.docx) and plain text. It needs the `files:read` bot scope.
- A file on the message itself is always read. A DM with only a file works too: Pidgi says what it is and asks what to do.
- When the message has no file but points at one ("the attached offer", "deze offerte"), Pidgi reads the
  latest file posted earlier in the same thread.
- At most 3 files per message, up to 60,000 characters each (`PIDGI_ATTACHMENT_CHARS`). Longer files are
  cut, and Pidgi is told so.
- Scanned PDFs without a text layer, images, spreadsheets and PowerPoint are not read. Pidgi says so
  instead of guessing.

The reading code is shared with Tendi (`tendi/files.ts`).

## Deal won → Teamleader project

Same flow as the Cowork `deal-won` skill, from Slack:

> @Pidgi make a Teamleader project based on the attached offer
> @Pidgi Recma accepted, launch the project, start 1 December

1. Pidgi finds the deal and the quotation in Teamleader and asks when more than one fits.
2. It reads the gate structure from the attached offer, or from the quotation's lines when there is no file:
   one group per gate, what the client pays per gate, the deliverables and their hours. It copies the
   numbers as written and asks when hours are given in days, when the start date is missing, or when the
   offer and the quotation disagree.
3. It posts a card in the DM (launching only works for Niels and Jonas, in their DM with Pidgi, since the
   card shows money). Code, not the model, works out each gate's internal budget (share set in
   `dealwon.ts`), checks that the gates add up to the quotation total, and warns when they
   don't, when a deliverable has no hours, or when a project for that deal was already made from an earlier card.
4. **✅ Mark won + create project** (with a confirm step, since winning a deal can't be undone):
   - accepts the quotation and marks the deal won (skipped when Teamleader says that's already done)
   - creates the project for the deal's customer
   - links the deal and the quotation
   - assigns Niels (change with `PIDGI_PROJECT_OWNER_ID`)
   - creates one group per gate (fixed price = gate revenue, plus the internal budget) and the deliverable
     tasks inside them (`parent_fixed_price`, hours as estimate)
   - a gate whose scope is still open becomes a €0 / €0 placeholder with one placeholder task
5. The card turns into the result with a link to the project. If a step fails, the run stops, the card
   lists what was done, and **Retry the rest** continues from that step without making a second project.

Who can do what:
- Only people on `SLACK_WRITE_ALLOWLIST` can ask for a card or click it.
- The model can't call `teamleader_win_deal` or `teamleader_accept_quotation` at all. Those two only run
  from the card's button. To mark a deal won without a project, do it in Teamleader.

Cards are saved in Pidgi's data folder (`launches/`). Without a persistent disk, a redeploy forgets open
cards and their button answers that the card has expired.

## Task capture: Slack thread → item on a Notion board

Tag Pidgi in a thread (or right under the messages you mean) and say where it should go:

> @Pidgi turn this into a task for Laura by Friday
> @Pidgi maak hier een taak van voor Sankhya
> @Pidgi zet dit op de touchdown
> @Pidgi talking point for the team sync
> @Pidgi task for Laura https://peak-nine.slack.com/archives/C.../p... (a pasted message link is read instead)

The boards (all in `slackbot/taskboards.ts`):

| Key | Board in Notion | What goes there | Who can use it |
| --- | --- | --- | --- |
| `laura` | 🐝 Laura's Magic Work → Backlog | Laura's tasks | everyone |
| `sankhya` | 🧭 Sankhya's Work Board → Backlog | Sankhya's tasks | everyone |
| `touchdown` | 🏈 Touchdown → ✨ Agenda | topics for the Niels and Jonas one-on-one | Niels and Jonas only |
| `team` | 🚂 Peak Nine Syncs (Internal) → ✏️ Talking Points | topics for the team meeting | everyone |

What happens:
1. Pidgi reads the thread it was tagged in. Tagged at the top level, it reads the last 15 messages
   above and opens the threads under the three most recent ones that have replies.
2. One Claude call distils the item: board, title, a few lines of context, deadline, project, links,
   and on meeting boards who picks it up. The code then checks it against the conversation: a deadline
   is only kept when the words that state it really appear in the thread, links must appear in the
   thread, the project must be an option on that board, the person must be on the team, and the board
   must be one the requester may use. Weekdays come from a calendar table in the prompt, never from the
   model's own arithmetic.
3. Each item is posted as a draft card with pickers (board, deadline, project, and on meeting boards
   who picks it up) and three buttons: ✅ Add to board, ✏️ Edit text, Discard. Nothing is written to
   Notion before ✅.
4. ✅ writes one row with that board's own columns. Context and links go in a column when the board has
   one, otherwise in the page body. The page body always says where it came from, with a link back to
   the Slack thread. The card turns into a link to the new row.

Who fills which person column:
- Laura's and Sankhya's boards: **Owner** = the person who asked (on Laura's board the one filled-in
  Owner was the person who requested the work).
- Touchdown agenda: **Assignee** = whoever the conversation names as picking it up (editable on the card).
- Team sync talking points: **Creator** = the person who asked, **Assignee** = whoever picks it up.

Who can click: the person who asked, plus anyone on `SLACK_WRITE_ALLOWLIST` (everyone if that list is empty).

**Private boards.** The Touchdown agenda (and the rest of the Touchdown page) can only be read by Niels
and Jonas, but anyone on the team may put a topic on it ("put this on the touchdown"). They get the
normal draft card and ✅ Add to board, just no link to the agenda, and a question about it ("what's on
the touchdown?") gets the neutral line below.
👾 Mothership (Niels's Pending Tasks) and the ♟️ Must Win Battle Board are Niels only. Say "put this on my
mothership" to add a task there; it lands in Pending Tasks with Tags = Tasks.

For anyone outside a board's circle, all of this is enforced in code, not left to the model:
- Naming the board ("touchdown", "mothership", "must win battle", "mwb") gets one line,
  "I'm afraid my settings can't help you with that, please discuss with Niels.", before the model or
  the thread is touched. Any answer that still names such a board is replaced by that same line.
- The board isn't offered to the model, isn't in the picker, and ✅ Add to board refuses it
  (Touchdown excepted, since anyone may add to it).
- Pidgi's general Notion tools hide the board and everything under it, at any depth: search leaves it
  out, child pages and databases are left out of page content, and opening, querying or editing is
  refused with the same line. When Notion can't say where a page lives (network error, rate limit),
  Pidgi treats it as private.
- A turn that touched a private board is not kept in a channel's memory (that memory is shared by
  everyone who talks to Pidgi in the channel). In a DM it is.
- Outside a DM, private boards are left out of the board picker and the "I can add things to…" line,
  unless the card is for that board.

What the code can't cover: a draft card or answer posted in a channel is visible to everyone in that
channel, so use a DM with Pidgi for anything sensitive. And people who can open these pages in Notion
itself can still see them there; Pidgi only controls what goes through Pidgi.

A question about tasks ("what tasks does Laura have this week?", "what's on the Touchdown agenda?") is
recognised as a question and goes to Pidgi's normal brain. Pidgi's general Notion tools are blocked from
adding rows to any of these boards, so every new item passes through a draft card.

**Jonas's and Niels's Magic Boards.** 🎹 Jonas's Magic Board and ☕ Niels's Magic Board work like Laura's
and Sankhya's: open to the whole team, same columns. "Task for Jonas" goes to Jonas's board, "task for Niels"
(from someone else) to Niels's board. When Niels asks for himself ("for me", "my board") it still goes to his
private Mothership. Niels's Magic Board shows up inside Mothership as a linked tab, set up in Notion. In GTD,
Jonas's own actions go to Jonas's board; Touchdown is for what Niels and Jonas need to decide together.

**Events list.** Anyone can say "put this on the events list" (or "zet dit evenement op de lijst") in a thread
about an event. The card fills Event name, Start date, End date (only when the dates are really in the
conversation), Link (the first link from the thread), Theme, and Owner = whoever asked. It goes to the
Events database on "Events worth attending"; Pidgi's Notion connection must be added to that database.

**GTD (Niels only, DM only).** Niels's Notion AI meeting notes land in 🎙️ Recordings. In a DM with Pidgi:
- `GTD` takes the newest recording that has content and no GTD yet,
- `GTD GIZ` takes the newest recording whose title or meeting title has those words,
- `GTD <notion link>` takes that recording (only if it is in Recordings),
- `GTD today` (or `GTD vandaag`) takes every recording from today without GTD yet, oldest first, one overview each.

How it works:
1. Pidgi reads the summary, the notes and the full transcript (up to 200,000 characters).
2. Claude makes two passes. The first lists every follow-up. The second rereads the recording, adds what was
   missed, drops duplicates and things that aren't tasks, and flags items that look like an open task already on
   a board (only boards the person asking may read).
3. Every suggestion carries a word-for-word quote from the recording. Pidgi checks that quote in code: no quote
   found, no suggestion. A deadline needs its own quote too.
4. One overview message per recording, grouped per board (Mothership, Jonas's board, Touchdown, Sankhya's and
   Laura's boards), with checkboxes. Likely duplicates start unticked. "✏️ Edit a task" changes title,
   context, board or deadline; "✅ Add selected" writes the ticked ones with the quote and a link to the
   recording; "Discard the rest" closes it. Only the person who ran GTD can use the buttons.
5. The overview shows how many came from each pass, how many were dropped, and the approximate cost of the run.

The recording's GTD checkbox is ticked once its overview is up (Pidgi adds that column if it is missing). If a
pass fails, the recording is not ticked, so `GTD` picks it up again.

Settings (optional, in Render env): `GTD_MODEL` (default `claude-opus-5-5`) and `GTD_EFFORT` (default `high`).
The cost shown is an estimate from token counts and list prices; the Anthropic console has the real figure.

Overviews are stored in Pidgi's data folder (`PIDGI_DATA_DIR`, or `/var/data` on a Render disk). Without a
persistent disk, a redeploy forgets open overviews and their buttons answer "This overview has expired".

Recordings is on Niels's private list, so nobody else can read it through Pidgi. In a channel, GTD
answers that it only works in a DM.

### One-time setup

Slack app (api.slack.com/apps → Pidgi):
1. **OAuth & Permissions → Bot Token Scopes**: add `channels:history`, `groups:history` and `mpim:history`
   (to read channel, private channel and group DM threads). `users:read` and `users:read.email` should already
   be there. Then **Reinstall to Workspace**.
2. **Interactivity & Shortcuts**: switch on, Request URL = the same as Event Subscriptions:
   `https://<pidgi-host>/slack/events`. Save.
3. Pidgi must be a member of the channel it reads (Slack offers to invite it when you tag it).

Notion: add the Pidgi integration (••• → Connections) to 🐝 Laura's Magic Work, 🧭 Sankhya's Work Board,
the ✏️ Talking Points database on Peak Nine Syncs (Internal), the ✨ Agenda database on Touchdown, and
👾 Mothership. Mothership has several data sources, so Pidgi writes to its Pending Tasks data source with
the newer Notion API version (2025-09-03); everything else still uses 2022-06-28.
If `TASK_BOARDS` is set on Render, it replaces the built-in boards, Mothership included.
Without that, ✅ answers with a "no access" message and the draft stays.

Render: nothing new is required. Optional: `TASK_MODEL`, `TASK_BOARDS`, `TASK_TEAM` (see `.env.example`).

Code: `slackbot/taskboards.ts` (boards, team and pure helpers, unit-tested in `test/pidgi-taskboards.test.ts`),
`slackbot/tasks.ts` (Slack, Notion and Claude calls; flow tests in `test/pidgi-tasks-flow.test.ts`) and the
private-board guard in `slackbot/notion.ts` (`test/pidgi-notion-guard.test.ts`). Typecheck with
`npm run slackbot:check`.
