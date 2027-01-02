# Quota Relay

**Your coding agent hit its usage limit. Quota Relay picks the work back up when the limit resets.**

![An agent hits its limit, waits, and continues after the reset. With account switching on, the task moves to Codex instead.](assets/media/demo.gif)

A [Paseo](https://paseo.sh) plugin for Claude, Codex, Antigravity and other agents.

- **No setup to resume.** It reads the reset time from the provider's message and continues the same
  agent once it has passed.
- **Or don't wait.** Optionally, move the task to another account or provider with quota left. The
  original agent can review the work when it is back.
- **Check it from your phone.** See what is waiting and when it continues, and resume or cancel it.
- **No credentials, network calls or extra processes.** It uses what Paseo already has. Switching
  accounts sends a short brief to the provider you chose; see [Privacy](#privacy).

## Install

```bash
paseo plugin add pertical/quota-relay
```

Or find **Quota Relay** in Paseo's plugin gallery. It requires Paseo 0.17 or newer, with plugins
enabled in **Settings → Plugins**. If it saves you a wait, a star helps others find it. If it misses
a limit, please [open an issue](https://github.com/Pertical/quota-relay/issues) with the provider's
exact message.

## Use

Nothing to set up. When an agent hits a usage limit, it appears in the **Quota Relay** screen
under its project and current session name, with the time it will continue. You can resume it now
or cancel.

To move tasks to another account instead of waiting, open **Settings → Plugins → Quota Relay**, turn on
**Switch account instead of waiting**, and add accounts in the order to try. Once accounts are set
up, you can also turn **Automatic handoffs** on or off right from the **Quota Relay** screen. Each account is
chosen from Paseo's providers and models. Only providers with quota left, or relays that don't
report usage, are offered. Each model shows what is left for it, since some providers meter their
models separately. Each account also has a **Thinking level**, when its model offers a choice, and
a **Mode** (for example Claude's Bypass or Auto mode) so a handoff can keep working without waiting
for permission prompts. Without a chosen mode, the provider's default applies.

When a task has moved, its card under **Handed off** has **Return**, **Open new**, **Original** and **Dismiss**.
**Return** asks the original session to review the replacement's work. Turn on **Return to the
original session after its reset** to do that automatically when the original account has quota
again; the replacement is archived after the original's review turn completes.

You can also move any idle session by hand with `/handoff` (or `/handoff provider/model`), or from
the Command Center with **Hand off this session**. With no accounts listed yet, turning on
**Automatic handoffs** offers one-tap buttons for ready accounts, and `/handoff` picks another
ready account with quota left automatically.

The plugin UI follows Paseo's language setting across all 9 supported languages: English (`en`),
Simplified Chinese (`zh-CN`), Japanese (`ja`), Korean (`ko`), Spanish (`es`), French (`fr`),
Brazilian Portuguese (`pt-BR`), Russian (`ru`), and Arabic (`ar`, with right-to-left layout).
Workspaces with waiting, unconfirmed, or handed-off sessions also show a compact status badge in
the sidebar, updated live over a plugin subscription.

If Paseo's provider list can't be read, the same field accepts the text form: provider ids in
order, with `/model` to pick a model, a thinking level in parentheses after a space, and an agent
mode in square brackets after a space, as in `claude-work [bypassPermissions], codex/gpt-5 (high) [auto]`.

## How it behaves

- **Resume.** The reset time is read from the provider's notice: ISO timestamps, epoch seconds,
  `in 2 hours 10 minutes`, compact durations like `49h49m16s`, and `resets 3pm (Asia/Tokyo)` all
  work. At that time, plus up to a minute of jitter, it sends one continue prompt. Up to three
  tries per stop.
- **Surprise resets.** If quota comes back before the stated reset, the agent continues then. Quota
  Relay notices when Paseo's usage data goes from used up to quota left, or when another agent
  finishes a new turn on the same account and model. Paseo refreshes Antigravity's usage only when
  you press **Refresh** in Usage, so there it relies on that or on another agent's turn.
- **Rate-limit blips.** A bare `429 Too Many Requests` with no reset is not a used-up
  subscription. It waits two minutes on the same agent and never switches accounts.
- **Connection failures.** Off by default. Turn on **Also resume after a connection failure** to
  continue an agent whose turn failed because the network dropped. It waits about 1, 3, 10, then 30
  minutes between tries, stays on the same agent, and asks it to check what already finished. The
  plugin doesn't test the connection; it only waits and tries again. Login, certificate and
  blocked-region errors are left for you, since a retry can't fix them.
- **Switch accounts.** A new agent starts in the same workspace on the next account in your list,
  wrapping around at the end. The order is followed exactly; accounts that are out, or under 5%, are
  skipped, and one Paseo has no usage for is assumed to have quota. If every account is out, or
  the reset is under 15 minutes away, the task waits for its own reset. The new agent gets a short brief: the stopped agent's
  Paseo id, your opening request and latest substantive instructions (skipping bare replies like
  "yes" or "proceed"), answers to its questions, the folder the stopped agent was
  working in, and the files it edited (paths only). It is told to inspect the working tree first.
- **Read the conversation.** Off by default. Turn on **Let the new agent read the stopped agent's
  conversation** to have the brief tell the new agent to read the stopped agent's messages, through
  Paseo's `get_agent_activity` tool or `paseo logs`. The short brief stays as a fallback.
- **Return after reset.** When the stopped account has quota again, the original session can be
  sent back to review what the replacement changed: `git status`, `git diff`, and the replacement's
  edited files. It is told to keep the work that is correct and not redo it. The replacement chain
  is archived only after the original's review turn completes, and only while every replacement is
  idle; archive is a soft delete, so the history stays. Off by default; the **Return** action on a
  handed-off card does the same on demand.
- **Most quota first.** Optionally, pick the eligible account with the most quota left, from
  Paseo's usage data, instead of following list order.
- **Hidden helpers.** Background helper agents are left alone. Sub-agents are resumed but never
  replaced, since their parent owns the task.
- **Remembers.** Schedules, account cooldowns, active handoff records and the last 24 hours of
  outcomes survive restarts.

## Privacy

- **What a handoff sends to the other account:** the stopped agent's Paseo id, your own recent requests and your answers to
  the agent's questions, each with that question's last sentence (with key and token
  shapes redacted), the working directory, the edited file paths, and any extra instructions you
  set. The stopped agent's output is not copied unless you turn on **Include the stopped agent's
  last message** or **Let the new agent read the stopped agent's conversation**, because the new
  agent may be a different vendor. With the second one, the new agent is told to read the
  whole conversation, and nothing in it is redacted. With it off, the id only names the agent.
- **What a return sends to the original account:** that the task moved, the replacement's provider
  and Paseo id, the working directory, and the paths of files it edited. The replacement's output is
  added only with the same **Include the stopped agent's last message** switch.
- **What is stored:** agent ids, titles, provider ids and times, in
  `plugin-data/quota-relay/` under the Paseo home. The folder is owner-only and writes are atomic.
  The plugin's own files hold no conversation text. The redacted requests from a handoff brief
  are kept in the new agent's Paseo metadata, on your machine, so a further handoff can pass them
  on.
- **Only reported stops act on their own.** A connection failure counts only when the failed turn
  itself reports it. A limit-looking sentence in the agent's own text only
  shows a **Confirm** row. Quoted docs or tool output can't send a prompt.
- **One handoff per stopped agent.** Once a task moves, a later turn on the stopped agent is left
  alone. It cannot be resumed beside the replacement, and its next limit cannot start a second
  replacement. A manual **Return** is the exception: it asks the original to review the work.

## Other hosts

Quota Relay runs inside each Paseo daemon, so install it on every daemon whose agents you want
covered. A headless Linux daemon works the same way:

```bash
paseo --host ssh://user@build-box plugin add pertical/quota-relay
```

The daemon runs the hooks and the timer; the app is only the screen. After a daemon restart, a
pending resume waits for the next agent turn or app connection that gives the plugin its SDK
handle (see Limits). When the plugin is installed on several hosts, Paseo shows one Quota Relay
screen with a host picker; each host keeps its own settings, schedule and account cooldowns, and
the screen shows the selected host rather than a merged list. Any paired device can open that
screen and switch hosts.

On a phone, open the sidebar and look under **Plugins**. Paseo asks before it runs a plugin's code in
the app, and asks again on each device after the plugin changes. Until you allow it, Quota Relay does
not appear there.

A single merged fleet view is not implemented. It would need a controller mode that polls the
other hosts through Paseo's hosts API: plugin turn hooks do not cross hosts, so remote detection
would be poll-based and less precise than the per-daemon hook.

## Limits

- Quota can't be checked in advance, so a resume may arrive before the limit has lifted. That
  turn fails and counts as a try.
- A handoff can't carry the provider session. The new agent starts from the brief, not the
  transcript, so it may repeat some work.
- The new agent starts in the workspace root and is told which folder to continue in.
- The new agent uses the mode chosen for that account, or the target provider's default permission
  mode, not the stopped agent's.
- The return prompt is a brief, not the replacement's transcript. It names the edited files, but
  reasoning that stayed in the replacement's conversation is not copied.
- Archiving a replacement preserves its history and the files in the workspace. It stops the
  replacement's runtime, so the plugin waits until it is idle.
- After a daemon restart, scheduled resumes start once a Paseo app is connected to the daemon.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin install /absolute/path/to/quota-relay
paseo plugin reload quota-relay
```

[docs/DESIGN.md](docs/DESIGN.md) makes the case for making fallback a first-class Paseo feature.

MIT.
