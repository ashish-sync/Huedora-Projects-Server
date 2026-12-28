# Zen on WhatsApp

A client's field person says hello to the WhatsApp Centre number, picks from a menu and checks their own camps. Code: `src/modules/zen/zen.whatsapp.js`. No Meta template is needed, because they write first.

## Who can ask

The sender's WhatsApp number must be in one of these:

- **Client One User Base** (active member). They see the camps their Client One login shows, including the region and city limits and the Visibility Matrix.
- **SPOC number in Client Master.** They see the whole programme.

Anyone else who sends a greeting is asked how Zen can help, and to type their name, company and question. Their message goes to the team, and they are told so once. Zen never says whether a number is registered. If a programme's Client One access is switched off, Zen gives nothing for it.

## People who hide their number

WhatsApp usernames let people hide their number. Meta then sends only its own user ID for them, unless we exchanged messages in the last 30 days or Meta's contact book has them. Tylo One keeps the message and shows "Number hidden". On a greeting or a camp question, Zen asks them to tap WhatsApp's share button, then finds their camps and remembers them. A contact card shared any other way is not trusted, because it can be someone else's.

Keep the contact book switched on (Meta Business Suite, Business settings, Business info).

## Who sees a reply

Every message is kept in WhatsApp Centre. Zen answers camp questions from clients. Anything Zen does not answer alerts, in Tylo One:

1. The colleague who wrote in that conversation in the last 24 hours
2. The coordinators of that camp or client (Client Master, assigned users)
3. If there is nobody in 1 or 2: everyone with WhatsApp Centre "manage" access

The alert shows who wrote, what they said, the camp and the number to call. If they replied to one of our camp messages, it names that camp; otherwise the nearest one. This works even when Zen or sending is switched off. "Ok" and "thanks", reactions and STOP alert nobody.

Health Care Workers and field persons are recognised by their number on a camp from 7 days back to 30 days ahead. On a greeting, a Health Care Worker gets three buttons: **My coming camps** (only their own), **I can't attend** (asks which camp, then alerts the coordinator; the camp itself is not changed) and **Message coordinator**. A field person gets the first and last. Their first message gets one reply saying it was passed on. Doctors' numbers are not stored on camps, so a doctor shows as "not in our lists". Code: `src/modules/campOps/campWhatsAppReplies.js`.

## What they can do

- Any greeting ("Hi", "Hello", "Namaste", "Good morning", "Kem cho", 👋) or "Menu": a menu with **Today's camps**, **Coming camps**, **Find a camp**, **Photos and forms**, **Camp summary** and **Talk to my coordinator**. Only what is switched on for them is listed. A greeting never shows camp details
- **My camps** (typed or tapped): camps from yesterday to the next 7 days, numbered, with a **Choose a camp** list to tap
- A greeting with a question in it ("Hello, status of Dr Mehta camp") is answered at once. A message Zen does not understand gets the menu
- Tap a camp, or type its number: status, Health Care Worker and number, GPS selfie, in and out time, patients screened
- A doctor's name, camp ID city or date (15-01, 15 jan, today, aaj, kal, parso, Saturday, this week): finds camps from 45 days back to 90 days ahead
- "Selfie aaya kya", "HCW kaun hai": answers for the camp just viewed, or today's only camp
- **Photos and forms** (or "in selfie", "out selfie", "DF Dr Mehta", "documents bhejo"): sends the file itself, see below
- **This month** (or "summary", "total", "last month"): camps completed and cancelled, people screened and HCWs on time, compared with the same days of the month before, plus camps waiting for details from the client. Only for logins that have the Client One Dashboard, and only their own camps
- **Ask coordinator** (or "0", "coordinator"), or any request to cancel, reschedule or change a camp: alerts the client's coordinators in Tylo One, with a link to the conversation

Every answer ends with buttons (**My camps**, **Ask coordinator**), so nobody has to remember what to type. Typing always works too.

Zen only reads. Every reply is fixed wording in English, never written by AI. It understands common Hindi and Hinglish words.

## Understanding full sentences (AI, off by default)

With `ZEN_WHATSAPP_AI_ENABLED=true` and Zen's AI key set, a client's typed message that the free word rules cannot understand is sorted by AI into one word: camps, files, summary, coordinator or unclear. Zen does the rest by its rules and sends the usual fixed reply.

- Free rules always come first, so most messages use no AI credits. The AI is never used to write a reply, nor for Health Care Workers, greetings, taps, numbers, short messages the rules already understand, unknown or hidden numbers, or while a colleague is replying.
- Words such as "cancel", "reschedule", "leave", "late" or "call" go to the coordinator without AI.
- Names of doctors, Health Care Workers and clients are replaced by stand-ins and phone numbers removed before the message leaves. No camp details are sent.
- Limits: 5 AI requests an hour per person and `ZEN_WHATSAPP_AI_DAILY_LIMIT` (100) a day for everyone, one try each, and the same message is not sent twice. After that the menu is shown.
- If the AI is busy, unsure or takes over 5 seconds, the menu is shown as before.

Code: `src/modules/zen/zen.whatsapp.read.js`. Try it with sample messages: `node scripts/zen-eval/whatsapp.js`.

## Camp photos and forms

| File | Sent to clients |
|---|---|
| In Selfie, Out Selfie | Yes |
| Doctor Form (DF) | Yes, every page or file uploaded |
| Patient Form (PF) | Only when an admin allows it in WhatsApp Centre, Settings. Off to start, because it has patients' names and health details |
| Anything uploaded as "Other" | Never |

- Only for camps the person can already see, and only when the programme has **Clinic Insights** in Client One.
- "Selfie aaya kya" gets one sentence: received at what time, not received yet, camp not taken place yet, HCW being arranged, or camp cancelled. "Selfie bhejo" sends the photo. If no camp is named, it is the camp just viewed, or today's only camp; otherwise Zen asks which one.
- A file that has not come yet is listed as "Not received yet".
- At most 10 files per request. Each file counts as one reply, both for the 40 an hour and for the free replies from Meta.
- Photos are changed from WebP to JPEG, because WhatsApp does not show WebP, and any hidden location data is removed.
- No public link is made: the file is uploaded to Meta when the message goes out. The conversation shows the file name, and the Activity Log records it.

Code: `src/modules/zen/zen.campFiles.js`, `src/modules/whatsapp/engine/outboundFile.js`.

## Needs reply

When Zen passes a message to the team, the conversation is marked **Needs reply** in WhatsApp Centre with the waiting time. The mark goes away when a colleague writes back, or presses **Mark as answered** after a phone call. The number on the Conversations tab counts these.

## STOP and START

STOP (or a word from the list in Settings) gets one confirmation and ends updates. The person can still write to us. START switches updates on again, also with a confirmation. Zen does not add anything.

## Photos and files

Colleagues open a photo, voice note or PDF inside the conversation. It comes from Meta each time, is not stored in Tylo One, and each view is in the Activity Log. Meta deletes files after some weeks.

## When Zen stays silent

- For 2 hours after a colleague writes in the conversation or the coordinator is asked for, unless the person sends a greeting or "Menu"
- For "ok" and "thanks", photos and voice notes
- After 40 replies to one person in an hour

A tapped button is always answered, even in those 2 hours.

## Switching on

Set the `WHATSAPP_*` keys, turn sending on in WhatsApp Centre, then set `ZEN_WHATSAPP_ENABLED=true` on the server and restart. Coordinators need WhatsApp Centre access to reply. Each number gets 1,000 free replies a month; after that Meta charges for them.
