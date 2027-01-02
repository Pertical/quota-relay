# Quota Relay

When Claude, Codex, Antigravity or another agent stops at a usage limit, Quota Relay continues the
same agent after the limit resets. This works as soon as it is installed.

If you have another account or provider with quota left, it can move the task there instead of
waiting. When the first account has quota again, the original agent can review that work.

## What you can do

- **Leave long tasks running.** The reset time is read from the provider's own message, and the
  agent is told to continue once it has passed.
- **See what is waiting.** The Quota Relay screen lists each stopped agent with a countdown and
  when it continues, on desktop and phone, with **Resume now**, **Open** and **Cancel**. Workspaces
  also show a compact status badge in the sidebar, and updates appear immediately.
- **Move to another account.** Pick the providers, models and order, or tap a ready account right on
  the Quota Relay screen. You can also run `/handoff` (optionally `/handoff provider/model`) in any
  idle session, or trigger it from the Command Center. A new agent starts in the same workspace
  with a short brief containing the opening task goal and latest substantive instructions.
- **All nine Paseo languages.** Labels, settings, badges, errors, history details and commands
  follow Paseo's language setting in English, Simplified Chinese, Japanese, Korean, Spanish, French,
  Brazilian Portuguese, Russian and Arabic (with right-to-left layout).
- **Bring the work back.** The original agent reviews the changes, then the replacement is archived.
- **Recover from a dropped connection.** Optionally continue an agent whose turn failed because the
  network went down.

## Setup

Resuming after a limit needs no setup. Everything else is off until you turn it on in the plugin's
settings. It requires Paseo 0.17 or newer.

To switch accounts, turn on **Switch account instead of waiting** and add accounts in the order to
try. They must already be set up as providers in Paseo. Once accounts are added, you can also turn
**Automatic handoffs** on or off right from the Quota Relay screen. Switching spends the other account's quota.

On a phone, Quota Relay is in the sidebar under **Plugins**. Paseo asks you to allow the plugin's
code on each device first.

## Settings

- **Automatic resumes**: the master switch. On by default.
- **Also resume after a connection failure**: tries the same agent again after about 1, 3, 10, then
  30 minutes. Never switches accounts.
- **Switch account instead of waiting** (**Automatic handoffs** on the Quota Relay screen): moves the task to the next account that is not out of quota.
- **Accounts**: the order to try, each with its own model, thinking level and agent mode. An account
  known to be out, or under 5%, is skipped. One without usage data is assumed to have quota.
- **Agent mode** (per account): the permission mode for the new agent, such as Bypass or Auto
  mode, so a handoff can continue without waiting for approval prompts. The provider's default
  applies when none is chosen.
- **Prefer the account with the most quota left**: uses Paseo's usage data instead of list order.
- **Maximum handoffs per task**: how many times one task may move. One by default.
- **Return to the original session after its reset**: has the original agent review the
  replacement's work automatically. You can also press **Return** on any moved task.
- **Let the new agent read the stopped agent's conversation**, **Include the stopped agent's last
  message** and **Extra instructions**: add more to what the new agent is given.

## When it acts

- It sends one continue prompt within about a minute of the stated reset, and tries up to three
  times per stop.
- If quota comes back early, such as a surprise reset, it continues then. It notices from Paseo's usage
  data, or when another agent finishes a new turn on the same account and model. Antigravity's usage
  only updates when you press **Refresh** in Usage.
- A short rate limit with no reset time waits two minutes on the same agent and never switches.
- Billing, credit and context-window stops are ignored.
- If a limit only appears in the agent's own text, it asks you to confirm before doing anything.
- Background helper agents are left alone. Sub-agents are resumed but never replaced.
- If every account is out, or the reset is under 15 minutes away, the task waits.

## What it reads and sends

- It reads no credentials, makes no network calls and runs no processes. It uses the agent timeline
  and usage data Paseo already has.
- A handoff brief goes to the provider you chose. It contains the stopped agent's Paseo id, your
  recent requests, your answers to its questions with each question's last sentence, its folder and
  the paths of files it edited. Key and token shapes in your requests and answers are redacted.
- The stopped agent's own output is not sent unless you turn on one of the two settings for it. With
  **Let the new agent read the stopped agent's conversation**, the new agent is told to read all of
  it, and nothing in it is redacted.
- A return brief goes to the original provider. It contains the replacement's provider and Paseo id,
  the folder and the edited file paths, plus its last message or access to its conversation if you
  turned those settings on.
- Schedules, account reset times, handoff records (up to two weeks) and the last 24 hours of outcomes
  are stored on the daemon, readable by your user only. The redacted requests from a brief are also
  kept in the new agent's Paseo metadata, so a further handoff can pass them on.

## Limits

- Quota cannot be checked in advance, so a resume may arrive early. It counts as a try.
- A handoff starts a new agent from a brief, not the full session, so it may repeat some work. It
  uses the mode chosen for that account, or the new provider's default permission mode.
- After a daemon restart, scheduled resumes start once a Paseo app connects to the daemon.
- It covers the daemon it is installed on. Install it on each host whose agents you want covered; the
  screen then has a host picker.
