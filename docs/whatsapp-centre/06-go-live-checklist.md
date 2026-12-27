# WhatsApp go-live checklist

Until step 5 is done, test only with the SPOC number the business chose. No other client numbers.

## 1. Release

- [ ] Release the server and screens together
- [ ] Prod: open WhatsApp Centre. No "Test mode" or "Sending is switched off" notice
- [ ] Settings: every line under **Connection to Meta** has a green tick

## 2. Templates (when Meta has finished its review)

- [ ] Send Meta the new wording:
      `node scripts/submit-whatsapp-templates.mjs --site https://tylo.systems --all --skip camp_consent_on_record,camp_consent_link --update --send`
- [ ] Check that none are rejected and that Meta kept the Utility category. Marketing costs more, and Meta limits how many one person gets
- [ ] Wait until the changed ones are approved again

Tylo One updates the template list by itself. **Refresh from Meta** does it at once.

## 3. People

- [ ] Each client in Client Master has Assigned Users with WhatsApp Centre "send" access. They get the alerts
- [ ] At least one person has "manage" access. They get alerts that belong to nobody else
- [ ] Client field persons are in Client One User Base, or are the programme's SPOC

## 4. Test on a real phone

- [ ] "Hi": greeting, camp list and the **Choose a camp** button
- [ ] Tap a camp: status, HCW, GPS selfie and times are right
- [ ] Tap **Ask coordinator**: the coordinator gets an alert, and the conversation shows **Needs reply**
- [ ] Reply from WhatsApp Centre: it arrives, and **Needs reply** goes away
- [ ] Send a photo: it opens in WhatsApp Centre
- [ ] "STOP" and then "START": one confirmation each
- [ ] New message: send one approved template that has a button. The button opens the right page
- [ ] Do the reply step once from a phone

## 5. Open to everyone

- [ ] Tell clients and field persons the number, and that "Hi" starts it
- [ ] Later, as its own decision: `CAMP_WHATSAPP_ENABLED=true` for automatic messages to Health Care Workers, starting with one programme

## 6. Camp One messages (the 18 `camp_` templates)

`CAMP_ONE_MESSAGES_CLIENTS` decides which clients they are on for. Empty means nobody.
Changing either setting needs a restart. `CAMP_WHATSAPP_ENABLED` must stay off.

- [ ] Release with both settings empty. Check that normal work and the feedback page still work
- [ ] Coordinators and their reporting managers have a WhatsApp number in **Phone**
- [ ] Own phones: `CAMP_ONE_MESSAGES_CLIENTS=<test client>` and `CAMP_ONE_MESSAGES_ENABLED=true`. The log on restart names the clients
- [ ] Remove the test camps, so they do not reach billing or reports
- [ ] One real client for a week: its name exactly as on its camps, or its id. Several clients are separated by `;`
- [ ] Everyone: `CAMP_ONE_MESSAGES_CLIENTS=all`, only after the business says yes

When a client is added, bookings and assignments of the last 24 hours, tomorrow's camps and camps completed in the last 3 days are picked up too.

An HCW who types "I can't come" and has camps of other clients as well is not guessed at: Zen or the team answers.

## If something goes wrong

- **Stop only the Camp One messages:** `CAMP_ONE_MESSAGES_ENABLED=false` on the server, then restart. One client: take it out of `CAMP_ONE_MESSAGES_CLIENTS` and restart
- **Stop everything:** WhatsApp Centre, Settings, **Switch sending off**. Messages from people still arrive and still alert the team
- **Stop only Zen:** `ZEN_WHATSAPP_ENABLED=false` on the server, then restart. The team can still reply
- **One message did not arrive:** open the conversation. The reason is shown under the message
