# Windup Pit

Windup Pit has two halves. This page is about the online half, in Windup Dashboard. The pit TV and robot link run on a
computer in the pit, Windows or Mac: see [pit/README.md](../pit/README.md).

## What it does

| Page | Who | What |
|---|---|---|
| Status | Mentors, admins | The pit's last report: robot, next match, checklist, battery, pit test, borrowed tools, who is on shift, today's calls |
| Shifts | Mentors read, admins change | Who is in the pit, and when |
| Checklist and pit computer | Admins | The checklist's items, and the pit computer's key |
| My shifts | Students (Slack sign-in) | Only their own shifts |

## How the halves talk

The pit computer asks every 30 seconds (`POST /api/pit/device/sync`), because nothing on the internet can reach a computer in a
pit. It sends a short summary and gets shifts, names, the checklist and whether calls are on. It keeps the last answer, so the
TV still shows shifts without internet.

| Changed online | Changed in the pit |
|---|---|
| Shifts, checklist items, who can be called | Ticks, batteries, borrowed tools, pit tests, robot data |

Until an admin saves a checklist online, the pit uses its own. After that, the TV can't change the items.

The TV shows first names and last initials, because anyone can see it. Two people who would look the same get full names.

## Call to pit

Someone at the TV picks a name, and the bot posts in one channel and mentions that person. Three things must be on: the app
(`hub.apps.pit`), `pit.send_messages` and `pit.channel`. Limits: one call per person every 2 minutes, 20 calls every 10 minutes, and
only people in `pit.usergroups` (or the roster's groups). Without internet, the TV says it wasn't sent. If the answer gets lost, it
says to check Slack and doesn't try again.

## The pit computer's key

An admin makes it, it is shown once, and only a hash is stored. It can send the summary and call people to the pit; it can't
read or change anything else. **Disconnect** stops it at once. On the pit computer it is in `config.json`, readable by that account only.

## Not built

Packing list, and reminders before a shift.
