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

## If something goes wrong

- **Stop everything:** WhatsApp Centre, Settings, **Switch sending off**. Messages from people still arrive and still alert the team
- **Stop only Zen:** `ZEN_WHATSAPP_ENABLED=false` on the server, then restart. The team can still reply
- **One message did not arrive:** open the conversation. The reason is shown under the message
