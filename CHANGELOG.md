# Changelog

## 0.6.0

### Highlights

- **Catches surprise resets.** When quota comes back before the stated reset — such as a holiday
  reset or a reset card — waiting agents continue early instead of waiting out the original
  window. Detected when Paseo's usage data moves from spent to available, or when another agent
  finishes a new turn on the same account and model. Recent activity notes `"the limit reset
  early"`; each stop continues early at most once.
- **Per-account agent mode.** Each account in the fallback list has a **Mode** selector with the
  provider's permission modes (such as Claude's Bypass, Auto, Accept Edits, Always Ask, and Plan,
  or Codex's Full Access and Auto-review), or `[mode]` in text form (`claude
  [bypassPermissions]`), so handoffs can keep working without waiting for approval prompts.
- **Direct return on replacement limits.** When a replacement hits a subscription limit and the
  original session already has quota back (with **Return after reset** enabled), Quota Relay
  returns straight to the original session instead of starting a redundant second hop onto the
  same provider or making the replacement wait at `maxHops: 1`.
- **Manual `/handoff` and Command Center actions.** Run `/handoff [provider/model]` in any idle
  session (or trigger **Hand off this session** in the Command Center) to move a task on demand,
  even when automatic handoffs are off or no fallback list is configured.
- **All nine Paseo languages with RTL support.** The screen, settings, sidebar labels, workspace
  badges, commands, errors, history details, gallery overviews (`OVERVIEW.*.md`), and
  `assets/media/` previews support English, Simplified Chinese, Japanese, Korean, Spanish, French,
  Brazilian Portuguese, Russian, and Arabic (with right-to-left layout and localized dates/times).
- **Live updates, workspace badges, countdowns, and quick-add.** A `relay.updates` push
  subscription updates waiting counts, sidebar workspace badges, and the Quota Relay screen
  immediately. Cards show relative countdowns, the target account/model, original session titles
  in shared workspaces, and **Open** actions across all sections. An **Automatic handoffs**
  toggle sits directly on the Quota Relay screen with one-tap quick-add buttons when the fallback
  list is empty.
- **Smarter handoff briefs.** Briefs preserve the opening task goal alongside the latest
  substantive instructions (skipping bare replies like `"yes"` or `"proceed"`), scan deeper in
  long timelines, and omit Paseo `[System Error]` echoes.

### Reliability & fixes

- **Multi-meter & model-scoped accuracy.** Kept Antigravity's Gemini and Claude/GPT quotas apart
  so one spent meter no longer hides or shifts the other; stored the stopped model on handoff
  rows for model-aware direct-return checks; matched vendor-prefixed providers such as
  `deepseek-harness-native` and model families (`Flash`, `Spark`, `Fable`); and prevented old
  list-level timestamps or stale provider-stamped/elapsed usage reports from causing false early
  resets or hiding fresh readings.
- **Reset parsing.** Parsed date- and weekday-qualified resets (`resets Jan 6, 10am`, `resets Mon
  10am`), bare `UTC`/`GMT` and fixed offsets (`UTC+8`, `GMT-5`), and reset-prefixed relative
  durations; explicit reset clauses always outrank retry-hint clocks.
- **Handoff & return safety.** Treated timed-out `agents.create` calls as ambiguous instead of
  duplicating replacements; reaped stale pending handoff claims after two minutes; fell through to
  the next eligible account on creation failure; paused replacement resumes while the original is
  actively reviewing; returned multi-hop chains only to the root original session and archived the
  whole chain together; unlocked originals when replacements are archived; prevented completed
  reviews with deferred archival from blocking a new stop; advanced waiting resumes and failed
  review retries on **Clear** and early resets; persisted load-pruned expired cooldowns and jobs
  on the first tick; and stopped turns that began before a limit from clearing cooldowns.
- **Client & settings polish.** Preserved initial values when falling back to manual account
  entry; coalesced autosave flushes with conflict retry and per-host leftover draft restoration
  that immediately populates mounted inputs; dropped an old mode when switching an account's
  provider; avoided double-counting multi-hop chains in workspace badges; and updated copy to
  `Settings → Plugins → Quota Relay`.

## 0.5.2

- **Clearer listing.** The description and overview are rewritten, with a demo, a phone screenshot
  and a Simplified Chinese version. The plugin itself behaves the same as 0.5.1.

## 0.5.1

- **Visible on phones.** In the iOS and Android apps, Quota Relay and its waiting count now show in
  the sidebar's **Plugins** group. They were hidden inside the **More** menu. Desktop is unchanged.

## 0.5.0

- **Switching checks quota properly.** The list order is followed exactly, skipping accounts known to
  be out or nearly out (under 5%). An account Paseo has no usage for is assumed to have quota.
- **Usage is matched to the right account and model.** Providers that meter model lines separately
  are judged by the model that would run, every window that applies counts, and a report named after
  the vendor (`deepseek`) is used for a longer provider id (`deepseek-harness-native`).
- **No more Save button.** Adding, removing, reordering or changing an account saves at once, like the
  switches. Extra instructions save when you stop typing or leave the screen. Before, account changes
  were dropped without a warning unless you found **Save** further down.
- **Choose a thinking level per account.** Each account in the list has a **Thinking level** with the
  levels its model offers. The default stays the model's own. If a model no longer offers the chosen
  level, the new agent starts at the default instead of failing.
- **The account list wraps around.** The last account can now move a task to an earlier one. A task
  returns to the account it just left only when that account is known to have quota again.
- **The new agent can read the stopped agent's conversation.** New setting, off by default. The brief
  tells it how to read it in Paseo. A return brief does the same for the replacement.
- **Briefs name the other agent by its Paseo id** instead of its title. The new agent's name, the
  waiting list and recent activity use the session name you see in Paseo, not "Untitled".
- **Your requests are found in long tasks.** The brief looks further back when one long turn has
  pushed your messages out of the recent timeline. It also includes your answers to Claude's
  questions, each with the question's last sentence.
- **No switch when the reset is close.** If the account resets within 15 minutes, the task waits.
- **Antigravity limits in the middle of work are caught.** Antigravity reports a limit as an ordinary
  reply. It was only trusted when the agent had done nothing else in that turn, and only in one
  wording. Now a turn that ends on either known notice counts. A limit on its Claude and GPT models
  no longer marks its Gemini models as out of quota.
- **Cancelled tasks stay in recent activity**, so they can be told apart from missed ones.
- **A return is not reviewed twice.** If the original agent hits its limit after the review has
  started, the return is closed and the stop is handled like any other. Before, the same review was
  sent again after the reset.

## 0.4.0

- **Resume after a connection failure.** New setting, off by default. When a turn fails because the
  network dropped, the same agent is continued after about 1, 3, 10, then 30 minutes, and is asked to
  check what already finished first. It never switches accounts. Only the error a failed turn
  reports counts, and login, certificate and blocked-region errors are left for you. Tries are
  counted separately from usage limits, and a waiting limit reset is never replaced.

## 0.3.2

- **Accounts out of quota updates after quota resets early.** Recorded cooldowns are now
  reconciled against fresh Paseo usage reports (when `list`, `tick`, `handoff`, or `Return` runs)
  and cleared automatically when a provider completes a real turn without hitting a limit. Each
  card under **Accounts out of quota** also has a **Clear** button for providers with delayed or
  absent usage reports.

## 0.3.1

- **Antigravity quota stops auto-switch and record cooldowns.** Antigravity emits quota stops as a
  completed assistant reply instead of a failed turn. A single exact-matching Antigravity quota
  notice in a turn with no tool calls or reasoning is now treated as a reported stop, so it records
  the cooldown and hands off (or schedules a resume) without waiting for confirmation. Quoted
  notices and turns with other prose, tool calls, or reasoning still require confirmation.
- **Compact Go-style reset durations parse.** Added `m` for minutes and replaced the word boundary
  after duration units so compact strings like `49h49m16s`, `2h30m`, and `1d12h30m15s` (plus
  `within 15m`) parse cleanly while rejecting tokens like `500ms`, `3 months`, and `1st`.
- **Confirm hands off when switching is enabled.** Confirming a limit seen in an agent's message
  now records any stated reset cooldown and routes through the handoff path when auto-switch is on
  and an eligible fallback exists (falling back to scheduling a resume if handoff fails), instead
  of immediately sending the continue prompt to the exhausted agent.

## 0.3.0

- **A background-task turn no longer cancels a scheduled resume.** Paseo copies a failed turn's
  error into the timeline as `[System Error] …` without a turn id. When a background subagent
  finished right after a limit stop, its short follow-up turn read that copy as limit text in the
  agent's reply and replaced the scheduled resume with a confirmation, so nothing was sent at the
  reset. That copy is no longer read as the agent's text, and such text never replaces a pending
  resume.
- **Confirm waits for the stated reset.** Confirming a limit seen in an agent's message used to
  send the continue at once, even hours before the reset, which stopped again and used up a try.
  When the message names a reset still ahead, **Confirm** now schedules the continue for it.
- **Dropped continues are traceable.** When a scheduled continue is dropped because the agent was
  archived, the user wrote to it, the task moved, or it ran out of tries, the reason is logged and
  shown in history as **Cancelled** or **Gave up**.
- History entries leave the list once they are a day old, without waiting for a restart.
- **Handoff to a default model works.** Paseo needs `provider/model` to start an agent; a chain
  entry without a model (or the picker's **Default model**) now resolves the provider's default
  model instead of failing and falling back to a resume. Handoff titles are kept within Paseo's
  200-character limit. Targets Paseo reports as out of quota are skipped.
- **Returns recover.** A review turn that fails is retried after a delay, up to three times, and a
  completed review whose archive was deferred keeps retrying the archive. A review that never
  reports back (a reload mid-review) is treated as failed after six hours. Automatic returns stop
  when the review is cancelled, the tries run out, or the original session was used since the
  handoff; the card says so and **Return** still works. The record of an archived original is
  dropped, and so is the record of a chain whose replacements are all archived. Idle handoff
  records expire after two weeks. An automatic return that cannot check whether the original was
  used waits and retries, and stops after three tries.
- Resume now and the timer can no longer send two continues to one agent. A limit stop that lands
  while a continue is being sent is still scheduled or handed off.
- Dismissing a handoff while its replacement is starting no longer leaves the source blocked.
- The plugin's own prompts, background-task notices and messages from other agents are not taken
  for something the user typed, in briefs or when deciding whether the user replied. A failed
  state read at the stop falls back to the stop time instead of turning that check off.
- Resets in days or weeks are read, the time zone next to the clock time is used, numeric zone names
  such as `Etc/GMT+8` work, and an empty error message with a limit code still counts. The newest
  notice for an account always sets its cooldown, even when it names an earlier reset.
- Usage with no percentage counts as unknown, not spent.
- A state file that cannot be read is retried, and if it still fails a copy is kept before the
  plugin starts empty, so the next save cannot erase waiting resumes. A read error no longer moves a
  valid file aside; oversized files are set aside instead of overwritten; temporary files are cleaned
  up after a failed write.
- A handoff gives up on a provider's model list after five seconds instead of waiting on a hung
  call while it holds the agent.
- Keys and tokens are redacted before a request or title is clipped, so no fragment survives.
- Settings: overlapping saves are refused, a save conflict reloads, unsaved text survives toggles,
  lengths are checked before saving, and **Reset** asks for a second tap. The screen shows when
  settings are loading or unavailable, and reports a failed or refused Cancel.
- **A handed-off task stays handed off.** After a handoff, a later turn on the stopped agent could
  fall through the "already moved" check and replace its handoff record with a pending resume. The
  original then appeared as a resumable session; clicking **Resume now** sent it the continue
  prompt, and its next limit saw no handoff record and started a second replacement. Handoff records
  are now never replaced by a resume row, a durable `quota-relay.handedOffTo` marker on the source
  survives a dismissed record, overlapping turn events can only start one replacement, and
  **Resume now** refuses a source that already moved. Stale resume rows from older versions are
  dropped on the next tick, and the screen never shows one beside its handoff record. Existing
  handoff records get the durable marker backfilled, and a marker-only source cannot be resumed
  from a stale row. Cancelling a scheduled resume keeps a handoff record written by another turn;
  only **Dismiss** removes it. The handoff intent is recorded before the replacement starts, so a
  plugin reload or crash cannot leave the source free to start a second one.
- **Return to the original session after its reset.** A new setting sends the original session back
  when its account has quota again. It gets a review brief naming the replacement's provider, title
  and edited files, and the working directory, so it can keep the replacement's progress and not
  redo it. The replacement chain is archived only after the original's review turn completes, and
  only while every replacement is idle. Archive is a soft delete; the replacement's history and the
  files remain.
- **Return now.** A handed-off card has a **Return** action for doing the same without waiting for
  the reset. It works even when the automatic return setting is off.
- The **Include the stopped agent's last message** switch now also controls whether a return brief
  carries the replacement's last message.
- A tick and a **Return** click can send only one review prompt, and overlapping review
  completions archive the chain once.
- History records **Returned to original** and **Replacement archived**.

## 0.2.0

- The waiting list shows each session's current Paseo name and project instead of a short agent
  id. A session often has no title when it stops at a limit, and Paseo titles it moments later;
  the plugin reads the live name when the list is shown, so renames are reflected, and records it
  when a resume is sent. Waiting sessions are grouped under their project, so several sessions in
  one project stay distinguishable. History rows saved without a name are filled in too.
- Switch-account targets are picked from Paseo's providers and models instead of typed by hand.
  Providers known to be out of quota are filtered out; relays that report no usage stay
  selectable, and existing entries remain visible so they can be replaced.

## 0.1.0

First public release.

- Resumes an agent that stopped at a provider usage limit, at the reset time the provider stated
  (time zones honoured, up to a minute of jitter). A bare rate-limit blip waits two minutes on the
  same agent instead.
- Optionally hands the task to the next account in a configured chain, skipping accounts that are
  still out of quota. The new agent gets a redacted brief: your own requests, the folder the
  stopped agent worked in, and the files it edited (paths only).
- Optionally prefers the account with the most quota left, using Paseo's usage sources.
- Tracks which accounts are cooling and when they reset, and keeps 24 hours of outcomes, shown in
  the plugin screen.
- Leaves background helper agents alone, and resumes sub-agents without replacing them.
- Hands a stopped agent's task off at most once; a later limit on that agent waits instead.
- Hourglass plugin icon.

## Before the first public release

Development history. These iterations were numbered 0.1.0 to 0.6.1 privately; the public
version numbering restarts at 0.1.0 above.

### Icon and merge (privately numbered 0.6.1)

- Plugin icon: a 512x512 hourglass in `assets/icon.png`, set in the manifest; `assets/` ships with
  the package. The 1024px source and the alternative concepts stay in the repository only.
- Repository metadata points at `github.com/Pertical/quota-relay`.
- Merged the icon branch into the 0.6.0 line. No behaviour change.

### Pre-release audit

Fixes from a pre-release audit (privately numbered 0.6.0).

- **Timeline reads work.** Entries are read in Paseo's real `{ item, turnId }` shape. Before
  this, handoff briefs carried no request, limits reported as error items were missed, and
  confirm rows never appeared. Tests now use the real shape.
- **Rate-limit blips never switch accounts.** A bare 429 with no reset waits two minutes on the
  same agent. Only a stated reset or subscription wording ("usage limit", "5-hour limit") can
  start a handoff.
- **Briefs quote your real requests.** The plugin's own continue prompt and earlier briefs are
  skipped, and requests are carried from hop to hop in agent metadata.
- **Briefs name the working folder and the files edited** (paths only), so the new agent
  explores less.
- **Hidden helpers are left alone; sub-agents are resumed but never replaced.**
- Handoffs carry an idempotency key, so a retried hook cannot start two agents.
- One name everywhere: **Quota Relay**. Settings moved to the `quota-relay` id (version 1), so
  earlier settings reset to their defaults. Rarely used knobs (custom prompt, attempts, fallback
  delay, per-tick cap) became fixed defaults.
- Settings: switching options appear only when switching is on, hops is a picker, and the chain
  is checked against the providers on this host.
- The schedule idles cheaply: an empty schedule skips the settings read, and the sidebar polls
  every minute unless something is waiting. The sidebar and screen share one query.
- **Resume now** shows why it was refused. History says "Continue sent" instead of "resumed".

### Renamed to Quota Relay

- Renamed to **Quota Relay** (`quota-relay`). The plugin now does three things — resume, switch
  accounts, spread by headroom — so the old "resume-on-limit" name undersold it.
- State moved to `plugin-data/quota-relay/`. Renaming the plugin id is a breaking change for
  existing installs: remove and reinstall, and copy the three JSON files across if you want the
  old schedules.

### Usage-aware handoff targets

- **Usage-aware target selection.** A new *Prefer the account with the most quota left* setting
  ranks eligible handoff targets by the remaining percentage Paseo's usage sources report,
  instead of chain order. Accounts with unknown usage keep chain order and rank after known ones.
  The chain still decides who is eligible; this only reorders them. Reads are cached for a minute
  and time out after five seconds, so a slow usage source cannot hold up a handoff.
- Documented why one conversation cannot be split across two providers: an agent is bound to one
  provider, so balancing applies to which account the *next* task or handoff uses.

### Hardening after security review

Hardening pass after an independent security review.

- Only a limit the **provider reported** (failed turn with a limit error or code, or an error
  item in the turn) may schedule or hand off. A limit-looking sentence in assistant prose now
  queues a **confirmation** row instead of sending; quoted text cannot act.
- Timeline reads are scoped to one turn and filtered by `turnId`, so a stale notice cannot
  re-arm a resume.
- Ticks are single-flight; post-send updates match the exact row (`agentId + dueAt + pending`),
  so a re-planned row is never marked sent for a send that did not happen.
- A failed send backs off (already) and no longer loses history: history is loaded before append,
  and a failed jobs write is retried rather than silently diverging from memory.
- Corrupt state files are set aside as `*.corrupt-<ts>` instead of being overwritten.
- Reset instants beyond seven days, and implausible epoch numbers, are rejected.
- The handoff brief now redacts key/token shapes, caps the number and total size of excerpts,
  and never substitutes the provider notice for the user's request.
- `resume.now` re-checks enabled/archived/running/user-reply before sending, and errors are
  returned and logged as codes, never raw provider text.
- Logs contain ids and providers only. Tests moved out of the shipped directories.

### Account-aware scheduling and multi-hop handoff

**Correctness**

- A named time zone in a notice (`resets 3pm (Asia/Tokyo)`) is honoured, including the offset in
  effect at the reset across a DST boundary. Previously the zone was parsed and discarded, which
  could wake an agent an hour early or late.
- Handoff bookkeeping is serialised with the job store, so a concurrent tick or cancel can no
  longer drop the row while the replacement agent exists.
- A failed send now counts as an attempt and backs off (5, 15, 45 minutes). Before, a broken
  provider was retried every 30 seconds and never counted against the cap.
- Scheduled resumes are jittered by up to a minute, and one account may send at most
  `maxConcurrentPerAccount` continues per tick, so agents sharing a reset do not wake together.

**Accounts**

- New account cooldown registry: a limit with a known reset marks that provider as cooling until
  then, persisted across restarts.
- The fallback chain skips cooling accounts instead of handing a task to an account that is still
  out of quota.
- The hop guard is a counter in agent metadata, bounded by `maxHops`, instead of a one-hop flag.
  Multi-account ladders such as `claude-work → claude-personal → codex` now work.
- When every account is cooling, the next resume waits for the account's own reset rather than
  retrying on a fixed delay.

**Privacy**

- A handoff brief no longer copies the stopped agent's last message by default. Only your own
  requests travel to the replacement account; the model is told to inspect the working tree
  instead. An opt-in setting restores the previous behaviour.
- Provider errors are clipped before they reach the daemon log.

**Housekeeping**

- The last 24 hours of outcomes are recorded and shown in the screen.
- Sent jobs are pruned after 24 hours, and the store is capped at 100 rows.
- The screen lists cooling accounts, scheduled resumes, handoffs, and recent activity.
- Settings gained **Maximum hops** and **Resumes per account per tick**.

### Account switching

- Auto-switch: on a limit, start a replacement agent in the same workspace on the next account in
  the chain, with a brief built from the user's recent requests and the stopping point.
- Settings screen, chain configuration, extra instructions.

### First working version

- Detect usage limits, read the reset instant, resume the same agent once, with attempts capped.
