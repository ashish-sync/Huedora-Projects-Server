# Camp messages to Health Care Workers

Automatic WhatsApp messages to the HCW assigned to a camp. Code: `src/modules/campOps/campWhatsAppAlerts.js`.

| Message | When | Template |
|---|---|---|
| Camp details with Activity Form link | 5 minutes or more after assignment | `camp_assigned` |
| Reminder | From 5 pm the day before the camp | `camp_reminder` |
| One schedule instead of single reminders | From 5 pm the day before, for an HCW with two or more camps that day | `camp_day_plan` |
| Changed details | 5 minutes after the last edit, if the date, time or address differs from what the HCW was last sent | `camp_changed` |
| Cancelled | 5 minutes after the camp is cancelled or refused | `camp_cancelled` |
| Activity form pending | 2 hours after the camp ends, if not submitted | `camp_report_pending` |

Checked every 5 minutes. Changes and cancellations go between 6 am and 10 pm IST, the rest between 8 am and 9 pm.

- Each message is sent once. Changing the worker, or moving the camp and assigning again, sends new details.
- When a camp is moved and the same worker is not assigned again within 30 minutes, they are told the old date is cancelled, if they had been sent it.
- Events older than 24 hours are never announced, so switching this on does not message old camps.
- No reminder within 4 hours of the assignment being made.
- Held back: camps waiting for gap approval, started camps, and camps with a missing doctor, time or address. A missing contact person shows as "Not given".
- The "Open camp" button works only on the site named in the approved template (Prod). QA and local cannot send messages that have it.
- People who replied STOP are not messaged.
- Not covered: a worker replaced by another on a camp that still goes ahead, and messages to the FMR.

Wording and samples for Meta: [04-messages-for-approval.md](04-messages-for-approval.md).

## Switching on

1. Set the `WHATSAPP_*` keys on the server (see `.env.example`).
2. In WhatsApp Centre, sync templates and check they show as approved. Turn sending on.
3. Set `CAMP_WHATSAPP_ENABLED=true` on the server and restart.

A message whose template is not approved yet is simply not sent, and the server log says which ones are waiting. Sent messages appear in WhatsApp Centre.
