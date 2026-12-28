# Quota Relay

Keeps work moving when a subscription runs out. When an agent stops at a usage limit, Quota Relay
continues the same agent after the reset the provider stated. If you have another account with
quota left, it can move the task there instead of waiting. When the original account comes back,
it can return that session to review the replacement's work and then archive the replacement.

## How it works

Quota Relay reads the turn that stopped from the agent timeline Paseo already has. It recognises
short provider limit notices and reads the reset time from them, including compact durations such
as `49h49m16s` and named time zones. Billing, credit and context-window stops are ignored, as is a
notice quoted in a code block. Antigravity reports a limit as an ordinary reply; it is recognised
when the turn ends on that exact notice, including in the middle of work. Confirming an inferred
limit switches accounts when switching is enabled and an eligible fallback exists, or waits for the
stated reset otherwise. At the reset, plus up to a minute of jitter, it sends one continue prompt.
It tries up to three times per stop.

A bare rate limit, such as a 429 with no reset time, is treated as a short blip: the same agent
continues after two minutes, and the task never moves to another account.

A turn that failed because the network dropped can be continued too, when you turn that on. The same
agent is tried after about 1, 3, 10, then 30 minutes and asked to check what already finished.

When a task moves, the stopped agent keeps a handoff record until it is dismissed, reclaimed, or
left untouched for two weeks, plus a marker in its Paseo metadata. A later turn on that agent cannot resume it beside the
replacement or start a second replacement. When the stopped account has quota again, **Return to
the original session after its reset** sends the original a review brief naming the replacement's
edited files. After the original's review turn completes, the replacement chain is archived.
Archive is a soft delete and waits until every replacement is idle; a deferred archive is retried.
A review that fails is retried up to three times. Automatic returns stop when the review is
cancelled, when those tries run out, or when you have used the original session since the handoff;
the record of an archived original is dropped. The **Return** action on a handed-off card does the
same on demand and works in every case.

## Setup

Nothing is required to resume after a limit. The Quota Relay screen lists waiting agents by
project and current session name, with **Resume now** and **Cancel**, and accounts out of quota
with **Clear**. Cooldowns also clear automatically once Paseo reports fresh quota again (for
example after a reset card) or after a turn completes without a limit.

To switch accounts, open the plugin's settings, turn on **Switch account instead of waiting**, and
add accounts in the order to try. Each account is picked from Paseo's providers and models. Only
providers with quota left, or relays that do not report usage, are offered.

## Settings

- **Automatic resumes**: the master switch.
- **Also resume after a connection failure**: continue an agent whose turn failed because the
  network dropped. Never switches accounts. Off by default.
- **Switch account instead of waiting**: start a new agent on the next account that is not out of
  quota. This spends that account's tokens.
- **Accounts**: the order to try, picked from Paseo's providers and models. A provider known to be
  out of quota is skipped; one without usage data is assumed to have quota. Each account can have its own
  thinking level, from the levels its model offers.
- **Maximum handoffs per task**: how many times one task may move.
- **Return to the original session after its reset**: send the original session back to review the
  replacement when its account has quota again, then archive the replacement chain. Off by default.
- **Prefer the account with the most quota left**: pick by Paseo's usage data instead of list order.
- **Let the new agent read the stopped agent's conversation**: tell the new agent to read
  the stopped agent's messages in Paseo. Off by default: the new agent may be another
  vendor, and the conversation is not redacted. A return brief does the same for the replacement.
- **Include the stopped agent's last message**: off by default. It also controls whether a return
  brief includes the replacement's last message.
- **Extra instructions**: added to every handoff brief.

## What it reads and sends

- It reads no credentials, makes no network calls and runs no processes. Quota is only inferred
  from what the provider said in the conversation and from Paseo's own usage data.
- A handoff brief goes to the agent provider you chose. It contains the stopped agent's Paseo id, your recent requests, your
  answers to its questions with each question's last sentence (with
  key and token shapes redacted), the stopped agent's folder and the paths of files it edited.
  The stopped agent's own output is not included, and the new agent is not told to read its
  conversation, unless you turn those on.
- A return brief goes back to the original agent provider. It contains the replacement's provider
  and Paseo id, the folder, and the paths of files it edited. The replacement's output is added only
  when you turn on **Include the stopped agent's last message**.
- Schedules, account cooldowns, handoff records (kept up to two weeks) and the last 24 hours of
  outcomes (agent ids, titles, providers and times) are stored on the daemon, readable by your user only. When a task is handed off, the
  redacted requests from its brief are kept in the new agent's Paseo metadata, so a further
  handoff can pass them on. The stopped agent also gets a handoff marker in its Paseo metadata, so
  a later turn cannot revive it beside the replacement. Nothing is stored anywhere else.
- Background helper agents are left alone. Sub-agents are resumed but never replaced.

## Other hosts

The plugin runs inside each Paseo daemon. Install it on every daemon whose agents you want covered,
including a headless Linux daemon. The daemon runs the hooks and the timer; the app is only the
screen. Each host keeps its own schedule, account cooldowns and settings. When it is installed on
several hosts, the Paseo app shows one Quota Relay screen with a host picker; a paired device can
switch hosts but does not see a merged list. A single fleet controller is not implemented: plugin
turn hooks do not cross hosts, so it would poll the other hosts instead.

## Limits

- Quota cannot be checked in advance, so a resume may arrive early. It counts as a try.
- A handoff cannot move the provider session, so the new agent may repeat some work.
- The new agent starts in the workspace root and is told which folder to continue in. It uses the
  target provider's default permission mode.
- A return brief cannot move the replacement's conversation back. Reasoning that stayed in that
  conversation is not copied; the working tree and the edited-file paths are.
- Archiving a replacement preserves its history and the workspace files. It stops the
  replacement's runtime, so it waits for the replacement to be idle.
- After a daemon restart, scheduled resumes start once a Paseo app connects to the daemon.
