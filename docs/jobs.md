# Scheduled jobs

A job writes to a session, or starts a chat, when something sets it off. There
are two kinds:

- A **timer** fires once at a time, every so many minutes, or on a 5-field cron
  expression in the server's local time.
- A **hook** runs a shell command every so many minutes and fires on its result:
  `success` (exit code 0), `failure` (any other exit code) or `change` (its
  output differs from the last check's; the first check only records it).

## Setting one up

Open **Scheduled jobs** in the desktop sidebar, or Settings > Manage on the
phone, whose Now tab also lists the next jobs due and those in trouble. The panel lists every project's jobs with their next time, last check and
runs, and can pause, resume, run or delete them.

Agents have three tools: `job_create`, `job_list` and `job_update` (which also
pauses and removes). Every native chat has them, writing persona subagents and
coding-agent runs too; read-only runs only list. The abilities for a workflow
state are `job:read` and `job:write`. "Tell me when the build finishes" is a
hook on a command that checks the build, with a message to the same chat.

## What firing does

- **Message:** the prompt goes to a session. A busy session gets it after its
  turn; an unloaded one is loaded first.
- **Chat:** a new main chat starts in the job's project, with the project's
  folder and tools, on the job's connection or the starred one.

The prompt arrives under a line naming the job and why it fired, so the agent
does not take it for something the user just typed. A hook also passes on what
its command printed.

## Rules

- A hook that comes true fires once and is finished. With **repeat** it keeps
  watching, and fires again only after its condition was false in between.
- A job is skipped while its last message still waits in the queue, while the
  chat it started last is running, and while the task it writes to is paused.
- After five failures in a row (the check cannot run, or the action fails) the
  job is paused with the reason.
- After downtime, a one-time job that came due fires late. A repeating one goes
  on with its next slot and makes up for none it missed.
- A project's sessions see and change that project's jobs; a session in General
  sees every project's.
- There may be 100 live jobs, 20 made by one session. A check runs for at most
  10 minutes.

## Permissions

When an agent creates a hook, its command passes the
[permission gate](native-permissions.md) as a `shell_exec` call, so a rule may
refuse it or ask you. Later checks run unattended. Before each one the server
reads the rules again, and a rule that denies the command by then pauses the
job. Jobs you create yourself in the panel skip the first step, not the second.

## Storage and API

Jobs are kept in `~/.synagent/jobs.json` (`SYNDATIS_JOBS_FILE`). One server of an
installation runs them, the holder of `jobs.lock`; `SYNDATIS_JOBS_DISABLED=1`
keeps a server from running any.

All routes require authentication: `GET` and `POST /api/jobs`, `PATCH` and
`DELETE /api/jobs/:id`, and `POST /api/jobs/:id/run`.
