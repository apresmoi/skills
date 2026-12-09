---
name: machine-health
description: Check the health and security of the machine this agent runs on (macOS or Linux) - RAM and swap, disk fill, top memory/CPU apps, failed services and containers, recent crashes, disk encryption, firewall, ports open to the network, wifi security, DNS and tunnels, accounts, startup items, pending updates. Use when the user asks to check the machine, RAM, disk, what's eating memory, failing services, open ports, security posture, an inventory or health check, or wants it run on a schedule.
---

# Machine health

One read-only script gathers everything. You read it and judge.

## Run

```bash
bash ~/.claude/skills/machine-health/scripts/check.sh          # ~10 s
bash ~/.claude/skills/machine-health/scripts/check.sh --deep   # + biggest home folders, pending updates (minutes)
```

No sudo. It never prints passwords, keys or wifi secrets. Never add a step that does.
On a remote box: `ssh host bash -s -- --deep < scripts/check.sh`.

## Judge

Flag only what needs action. Rough lines:

- **Memory:** swap above half full, or low free memory with high load, is pressure. Name the apps behind it.
- **Disk:** above 85% warn, above 95% urgent. With `--deep`, name the biggest folders.
- **Services:** custom jobs or containers exiting non-zero are real failures; look at their logs. Mass OS services exiting -9 on macOS is a memory-pressure symptom, not 200 bugs.
- **Crashes:** repeat crashers in 7 days are worth a look; one-offs are noise.
- **Security, high:** disk encryption off; firewall off while services listen on all interfaces; ssh with password or root login; open or WEP wifi; empty passwords; auto-login.
- **Ports:** anything listening on `*` or a LAN address is reachable from the network. Say what owns it and whether it should be localhost only. Localhost listeners are just a count.
- **Startup items:** point out stale ones (leftover, `.held`, backups, dated one-off jobs).

## Report

This format replaces any general reply style (bullets, arrows, word limits) for this skill's reports.

1. Save each run so status can be compared: `check.sh | tee "${XDG_STATE_HOME:-$HOME/.local/state}/machine-health/$(date +%F-%H%M).txt"` (create the folder first). Diff against the previous file to mark items **fixed** or **new**.
2. Before reporting, debug the worst item one level deep (what is behind it, not just that it is high). Example: a leaking system service means find who drives it.
3. Reply with only:
   - One verdict line: `OVERALL  [CRIT] 2/5`.
   - One table, every area included even when fine, worst first:

```
| ID | Area      | Light  | Score | Finding                         | State |
|----|-----------|--------|-------|---------------------------------|-------|
| M1 | Memory    | [CRIT] | #---- | fseventsd 40 GB, swap 98% full  | new   |
| D1 | Disk      | [WARN] | ###-- | 83% used, 313 GB free           | open  |
| S1 | Services  | [ OK ] | ##### | no custom failures              | fixed |
```

   Light: `[ OK ]` score 5-4, `[WARN]` 3, `[CRIT]` 2-1. Score bar: `#` filled, `-` empty, out of 5.
   State: `new`, `open`, `fixed`, `ok`.
   - One last line: `Drill into: M1, D1, ...?` listing the non-OK IDs.
4. Drill down conversationally: when the user names an ID, dig into that one only (cause, evidence, fix options with risk), short, then ask which fix to apply. Never apply fixes that change security settings, kill processes or delete files without the user's ok.

## Drill-down notes

- **Memory:** sum by app including swapped/compressed (`top -l 1 -o mem -stats command,mem,cmprs`), not RSS alone. Look for leaks (a system daemon or menu bar app in GBs), duplicate servers (same command, several ports), and stale dev servers (group by working folder and age).
- **Browsers:** group browser processes by their main instance and `--user-data-dir`. Automation browsers (Playwright, `--remote-debugging-*`, headless) often hide most of the memory. An instance whose parent is launchd (PID 1) is orphaned. Check its owning tool is idle before stopping it.
- **Admin commands:** a chat `!` prompt cannot take a sudo password. On macOS use `osascript -e 'do shell script "CMD" with administrator privileges'`, which shows a password dialog. Only for a fix the user approved.
- **zsh:** a PID list in a plain variable does not split; use an array.

## Run regularly

Use the `schedule` or `loop` skill, or cron/launchd, to run the script daily and save output to a dated file, then compare with the last run and report only what changed or crossed a line.
