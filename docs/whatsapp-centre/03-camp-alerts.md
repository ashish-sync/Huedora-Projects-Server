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

## The new messages

The rules above are being replaced by the new Camp One messages (`campOneMessages.js` has the timetable, `campCoordinatorAlerts.js` the alerts). Their own switch is `CAMP_ONE_MESSAGES_ENABLED`. While `CAMP_WHATSAPP_ENABLED` is also on, the new messages to contact persons and HCWs do not start.

Camps from a bulk booking get no messages: an uploaded file, or a paste, email or WhatsApp message that added two or more camps (`bulkBooking` on the camp). Coordinators are still alerted about them. An HCW who was already told about such a camp is still told when it is off.

### Replies to the new messages

Code: `campOneReplies.js`, and `campHcwBackout.js` for "I can't come". They run before Zen and work even when Zen is off.

| Reply | What happens |
|---|---|
| Cannot attend, or an HCW's text such as "I can't come" or "nahi aa paungi" | Noted on the camp, urgent alert to the coordinator with the HCW's own words, and a reply to the HCW |
| Running late | Urgent alert to the coordinator, once, and a reply to the HCW |
| Ask coordinator, Need help | The coordinator is asked to reply in WhatsApp Centre |

- The HCW stays on the camp. The coordinator assigns someone else, cancels, or presses "Still coming" on the camp.
- Until then the contact person gets no HCW messages (2 and 4) and the HCW gets no reminders.
- Within 3 hours of the start, the coordinator's reporting manager is alerted when nothing is settled after 15 minutes. Admins are alerted when there is no manager.
- An HCW with several camps is asked which one. The coordinator is told at once that they tapped it.
- Only clear texts in English, Hindi or Hindi in English letters count. Anything else goes to the coordinator as an ordinary message.

### Message 7 and the feedback form

Code: `campFeedbackMessages.js` (which version, and when), `campFeedback.js` (the answers), `campFeedback.routes.js` (the public form at `/f/:token`).

- Goes from 10 am IST on the day after the camp, for camps marked complete by then. A camp marked complete later is not asked about. Camps completed before this was built, and imported ones, are never asked about.
- One request for each camp, also when one contact person had several.
- When a problem was recorded, the coordinator is alerted 5 minutes after Mark Complete, so they can call before the request goes.
- The coordinator is asked to choose "No problem" or "Had a problem" on the camp when it is Non-Chargeable or Partial, or the HCW left more than 30 minutes early, and no escalation is recorded. At 12 noon on the day after the camp the message goes without their answer.
- The link works for 7 days and takes one answer. Any 1 or 2 stars alerts the coordinator and their reporting manager, in Tylo One and on WhatsApp, between 8 am and 9 pm.
- At 9 am each coordinator gets one alert in Tylo One with how many of their camps from yesterday are not marked complete.
- When a doctor's latest feedback has any 1 or 2 stars, their camps still to come are marked in the list and on the camp, and the coordinator is alerted. A better answer later clears it. Doctors are matched within one client by name and legacy code, or by name and city when a code is missing.
- Answers show on the camp, and in Camp One, Client Feedback, with an Excel download. Admin and Super Admin only.

## Switching on

1. Set the `WHATSAPP_*` keys on the server (see `.env.example`).
2. In WhatsApp Centre, sync templates and check they show as approved. Turn sending on.
3. Set `CAMP_WHATSAPP_ENABLED=true` on the server and restart.

A message whose template is not approved yet is simply not sent, and the server log says which ones are waiting. Sent messages appear in WhatsApp Centre.
