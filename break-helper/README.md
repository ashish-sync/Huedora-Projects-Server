# Break Monitoring

Off by default. To switch it on, set `BREAK_MONITORING_ENABLED=true` in the server's `.env` and restart the server.
Remove the line to switch it off again; nothing else in TYLO ONE changes.

## Set up
1. At the office, a Super Admin opens Break Monitoring and saves the office internet address.
2. In Manage PCs, choose the employee, name their PC and press Add PC to get a code.
3. Copy this folder to that PC (USB stick or shared folder, but run it from the PC itself), double-click `install.cmd`,
   choose Yes when Windows asks, and type the code. Each PC needs its own code; the folder is the same for all.

For a server other than the live one: `install.cmd https://your-test-server`.

`uninstall.cmd` removes the helper. Remove the PC in Manage PCs too.

## What the helper does
A Windows service that tells TYLO ONE when the PC is locked, unlocked, asleep or signed out, and checks in every
30 seconds. It sends nothing else. Its log is `C:\ProgramData\TyloBreakHelper\helper.log`.

Nginx must pass the visitor's real address to the server (`X-Forwarded-For`), and the server's own port must not be
open to the internet. Otherwise the office network check can be fooled.

## Day to day
- A wrongly picked shift: on the Break Monitoring page, press the calendar button beside the person. This works until their shift ends.
- A replaced or reinstalled PC: in Manage PCs, press the key button to get a new code, then run `install.cmd` again.
