# WhatsApp messages ready for Meta approval

For every message choose category **Utility**, language **English** (`en`), no header and no footer. Paste the name and body exactly. Samples go in the order of the blanks. Where a message has a **Button** (type: Visit website; dynamic when the address ends in `{{1}}`, with `abc123` as its sample) or a **Quick reply**, add it with the same label. Where a message has both, the website button comes first.

Before you start: replace `https://YOUR-TYLO-ONE-ADDRESS` with the live Tylo One address.

- Meta reviews within about 24 hours. If one is approved as **Marketing**, do not use it; ask for a review.
- Meta archives templates unused for 12 months and then deletes them. Any that are deleted must be submitted again before use.
- To submit them together, use `scripts/submit-whatsapp-templates.mjs` instead of pasting (see below).
- Never put test results, a patient's name or a medical condition in a blank.
- Never ask for an ID card, PAN, Aadhaar or bank document in a message or a blank. Meta does not allow it.
- Report what happened and stop there. Lines that invite a new booking, a renewal or a visit to the app make Meta treat the message as Marketing.

## Submit first

### 1. `camp_assigned`

To: HCW. Automatic sending: built, switched off.

```text
*New Camp Assigned*
*Programme:* {{1}}
*Doctor Name:* Dr. {{2}}
*Clinic Date:* {{3}}
*Clinic Timing:* {{4}}
*Clinic Address:* {{5}}
*Contact Person:* {{6}}
*Contact Number:* {{7}}

If you cannot attend, tap *Cannot attend* and your coordinator will be told.
```

Button: `Open camp` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}
Quick reply: `Cannot attend`

Samples:

1. INTAS Aleron
2. Rao
3. Friday, 15-01-2027
4. 10:30 AM – 1:30 PM
5. 12 MG Road, Pune
6. Vikram Shah
7. 98765 43210

### 2. `camp_reminder`

To: HCW. Automatic sending: built, switched off.

```text
*Camp Reminder*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Clinic Timing:* {{3}}
*Clinic Address:* {{4}}
*Contact Number:* {{5}}

Please arrive on time. If you cannot attend, tap *Cannot attend* and your coordinator will be told.
```

Button: `Open camp` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}
Quick reply: `Cannot attend`

Samples:

1. Rao
2. Friday, 15-01-2027
3. 10:30 AM – 1:30 PM
4. 12 MG Road, Pune
5. 98765 43210

### 3. `camp_consent_link`

To: Doctor, FMR, patient. Automatic sending: built, not released.

```text
A health camp needs your consent: {{1}}. Please read the details and respond here: {{2}}. If you do not know about this camp, please ignore this message.
```

Samples:

1. City Clinic, Friday, 15-01-2027
2. https://YOUR-TYLO-ONE-ADDRESS/consent/abc123

### 4. `camp_changed`

To: HCW. Automatic sending: built, switched off.

```text
*Camp Details Changed*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Clinic Timing:* {{3}}
*Clinic Address:* {{4}}

Please follow these new details.
```

Button: `Open camp` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}

Samples:

1. Rao
2. Friday, 15-01-2027
3. 11:00 AM – 2:00 PM
4. 12 MG Road, Pune

### 5. `camp_cancelled`

To: HCW. Automatic sending: built, switched off.

```text
*Camp Cancelled*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}

Please do not travel for this camp.
```

Samples:

1. Rao
2. Friday, 15-01-2027

### 6. `camp_report_pending`

To: HCW. Automatic sending: built, switched off.

```text
*Activity Form Pending*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}

Please fill in the form today.
```

Button: `Fill form` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}

Samples:

1. Rao
2. Friday, 15-01-2027

### 7. `camp_hcw_confirmed`

To: FMR, doctor. Automatic sending: not built.

```text
*Camp Confirmed*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Clinic Timing:* {{3}}
*HCW Name:* {{4}}
*HCW Number:* {{5}}

Please save these details for the camp day.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. 10:30 AM
4. Asha Patil
5. 98765 43210

### 8. `payment_processed`

To: HCW. Automatic sending: not built.

```text
*Payment Processed*
*Amount:* Rs {{1}}
*Camp Date:* {{2}}
*Reference Number:* {{3}}

Tell your coordinator if the amount is not correct.
```

Samples:

1. 1,500
2. Friday, 15-01-2027
3. PAY-000123

### 9. `approval_pending`

To: Manager. Automatic sending: not built.

```text
*Approval Needed*
*Request:* {{1}}
*Raised By:* {{2}}

Please review it today.
```

Button: `Review request` opens https://YOUR-TYLO-ONE-ADDRESS/request-one

Samples:

1. REQ-000123
2. Rahul Verma

## Requests, agreements, devices, weather and vendor bills

### 10. `camp_request_received`

To: Requester. Automatic sending: not built.

```text
*Camp Request Received*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Request:* {{3}}

We will update you after the review.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. CMP-000123

### 11. `camp_request_approved`

To: Requester. Automatic sending: not built.

```text
*Camp Request Approved*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Request:* {{3}}

We will send the HCW details next.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. CMP-000123

### 12. `camp_request_info_needed`

To: Requester. Automatic sending: not built.

```text
*Camp Request: Details Needed*
*Request:* {{1}}
*Missing Details:* {{2}}

Please reply here with these details.
```

Quick reply: `Ask coordinator`

Samples:

1. CMP-000123
2. Clinic address

### 13. `agreement_pending`

To: HCW, vendor. Not used: Document One sends `document_update` for every document.

```text
*Agreement Ready to Sign*
*Agreement:* {{1}}

Please read and sign your agreement with Tylo Care.
```

Button: `Read and sign` opens https://YOUR-TYLO-ONE-ADDRESS/s/{{1}}

Samples:

1. AGR-000123

### 14. `verification_pending`

To: Person being verified. Automatic sending: not built.

```text
*Please Confirm Your Equipment*
*Complete By:* {{1}}

Tell us about the Tylo Care equipment that is with you. It takes only a few minutes.
```

Button: `Confirm equipment` opens https://YOUR-TYLO-ONE-ADDRESS/v/{{1}}

Samples:

1. Friday, 15-01-2027

### 15. `device_dispatched`

To: HCW, device holder. Automatic sending: not built.

```text
*Device on the Way*
*Device:* {{1}}
*Expected On:* {{2}}
*Tracking Number:* {{3}}

Please check it on arrival and report any damage to your coordinator.
```

Samples:

1. BMD-0012
2. Friday, 15-01-2027
3. TRK123456

### 16. `device_return_due`

To: Device holder. Automatic sending: not built.

```text
*Device Return Due*
*Device:* {{1}}
*Return By:* {{2}}

Please contact your coordinator to arrange the return.
```

Samples:

1. BMD-0012
2. Friday, 15-01-2027

### 17. `camp_weather_alert`

To: Coordinator, HCW. Automatic sending: not built.

```text
*Bad Weather Expected*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Forecast:* {{3}}

Please plan your travel safely. Tell your coordinator if you cannot attend.
```

Samples:

1. Rao
2. Friday, 15-01-2027
3. Heavy rain

### 18. `vendor_bill_update`

To: Vendor. Automatic sending: not built.

```text
*Bill Status Changed*
*Bill:* {{1}}
*Bill Date:* {{2}}
*New Status:* {{3}}

Contact the Tylo Care finance team if you have any questions.
```

Samples:

1. INV-0045
2. Friday, 15-01-2027
3. Verified

## Camp One and Sab Theek

### 19. `camp_worker_released`

To: HCW replaced on a camp. Automatic sending: not built.

```text
*Camp Removed from Your List*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}

You are no longer assigned to this camp. Please do not travel for it.
```

Samples:

1. Rao
2. Friday, 15-01-2027

### 20. `camp_worker_changed`

To: FMR, doctor. Automatic sending: not built.

```text
*HCW Changed for Your Camp*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*New HCW Name:* {{3}}
*HCW Number:* {{4}}

The camp date and time stay the same.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. Neha More
4. 98765 43210

### 21. `camp_updated_client`

To: FMR, doctor. Automatic sending: not built.

```text
*Camp Details Changed*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Clinic Timing:* {{3}}
*Clinic Address:* {{4}}

Please tell us if anything is not correct.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. 11:00 AM
4. 12 MG Road, Pune

### 22. `camp_cancelled_client`

To: FMR, doctor. Automatic sending: not built.

```text
*Camp Cancelled*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Reason:* {{3}}

Reply here if you have a question about this camp.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. Doctor not available

### 23. `camp_request_declined`

To: Requester. Automatic sending: not built.

```text
*Camp Request Not Accepted*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Request:* {{3}}
*Reason:* {{4}}

Reply here if you have a question about this request.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. CMP-000123
4. Short notice

### 24. `camp_completed_client`

To: FMR. Automatic sending: not built.

```text
*Camp Completed*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*People Screened:* {{3}}

Tell us if you need any further details.
```

Quick reply: `Ask coordinator`

Samples:

1. Rao
2. Friday, 15-01-2027
3. 42

### 25. `camp_worker_not_arrived`

To: Coordinator. Automatic sending: not built.

```text
*HCW Arrival Selfie Missing*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Clinic Timing:* {{3}}
*HCW Name:* {{4}}
*HCW Number:* {{5}}

Please call the Health Care Worker now.
```

Button: `Open Sab Theek` opens https://YOUR-TYLO-ONE-ADDRESS/sab-theek

Samples:

1. Rao
2. Friday, 15-01-2027
3. 10:30 AM
4. Asha Patil
5. 98765 43210

### 26. `camp_worker_needed`

To: Coordinator. Automatic sending: not built.

```text
*HCW Needed for Camp*
*Doctor Name:* Dr. {{1}}
*Clinic Date:* {{2}}
*Clinic Timing:* {{3}}

Please assign a Health Care Worker now.
```

Button: `Assign HCW` opens https://YOUR-TYLO-ONE-ADDRESS/camp-one

Samples:

1. Rao
2. Friday, 15-01-2027
3. 10:30 AM

### 27. `camp_day_summary`

To: Manager. Automatic sending: not built.

```text
*Camp Summary*
*Date:* {{1}}
*Camps Planned:* {{2}}
*Without HCW:* {{3}}
*Requests to Review:* {{4}}

Please check the open items today.
```

Button: `Open Camp One` opens https://YOUR-TYLO-ONE-ADDRESS/camp-one

Samples:

1. Friday, 15-01-2027
2. 24
3. 2
4. 5

## Request One and approvals

### 28. `request_approved`

To: Staff. Automatic sending: not built.

```text
*Request Approved*
*Request:* {{1}}
*For:* {{2}}

You can follow its progress in Tylo One.
```

Button: `View request` opens https://YOUR-TYLO-ONE-ADDRESS/request-one

Samples:

1. REQ-000123
2. BMD device

### 29. `request_declined`

To: Staff. Automatic sending: not built.

```text
*Request Not Approved*
*Request:* {{1}}
*For:* {{2}}
*Reason:* {{3}}

You can see the details or raise it again in Tylo One.
```

Button: `View request` opens https://YOUR-TYLO-ONE-ADDRESS/request-one

Samples:

1. REQ-000123
2. BMD device
3. Stock available at branch

### 30. `request_assigned`

To: Staff. Automatic sending: not built.

```text
*Request Assigned to You*
*Request:* {{1}}
*For:* {{2}}

Please open it and start work.
```

Button: `Open request` opens https://YOUR-TYLO-ONE-ADDRESS/request-one

Samples:

1. REQ-000123
2. BMD device

### 31. `request_status_update`

To: Staff. Automatic sending: not built.

```text
*Request Status Changed*
*Request:* {{1}}
*For:* {{2}}
*New Status:* {{3}}

You can see the details in Tylo One.
```

Button: `View request` opens https://YOUR-TYLO-ONE-ADDRESS/request-one

Samples:

1. REQ-000123
2. BMD device
3. Completed

### 32. `approvals_summary`

To: Manager. Automatic sending: not built.

```text
*Approvals Waiting for You*
*Waiting:* {{1}}
*Oldest Since:* {{2}}

Please review them today.
```

Button: `Review approvals` opens https://YOUR-TYLO-ONE-ADDRESS/notifications

Samples:

1. 3
2. Friday, 15-01-2027

## Document One

### 33. `agreement_reminder`

To: HCW, vendor. Automatic sending: not built.

```text
*Agreement Not Signed Yet*
*Agreement:* {{1}}
*Sign Before:* {{2}}

Please read and sign your agreement with Tylo Care.
```

Button: `Read and sign` opens https://YOUR-TYLO-ONE-ADDRESS/s/{{1}}

Samples:

1. AGR-000123
2. Friday, 15-01-2027

### 34. `agreement_signed`

To: HCW, vendor. Automatic sending: not built.

```text
*Agreement Signed*
*Agreement:* {{1}}
*Active From:* {{2}}

We will email you a signed copy.
```

Samples:

1. AGR-000123
2. Friday, 15-01-2027

### 35. `agreement_expiring`

To: HCW, vendor. Automatic sending: not built.

```text
*Agreement Ending Soon*
*Agreement:* {{1}}
*Ends On:* {{2}}

It stays active until this date. Your coordinator can answer any question about it.
```

Samples:

1. AGR-000123
2. Friday, 15-01-2027

## Verification One and HCW profile

### 36. `verification_new_link`

To: Person being verified. Automatic sending: not built.

```text
*New Link to Confirm Your Equipment*
*Complete By:* {{1}}

Tell us about the Tylo Care equipment that is with you. The earlier link no longer works.
```

Button: `Confirm equipment` opens https://YOUR-TYLO-ONE-ADDRESS/v/{{1}}

Samples:

1. Friday, 15-01-2027

### 37. `verification_completed`

To: Person being verified. Automatic sending: not built.

```text
*Equipment Details Received*
*Received On:* {{1}}

Thank you. You do not need to do anything more.
```

Samples:

1. Friday, 15-01-2027

### 38. `profile_documents_pending`

To: HCW, vendor. Automatic sending: not built.

```text
*Your Profile Is Not Complete*
*Pending:* {{1}}

Please speak to your coordinator to complete it, so that your payment is not delayed.
```

Samples:

1. Registration certificate

### 39. `document_expiring`

To: HCW, vendor. Automatic sending: not built.

```text
*Document Expiring Soon*
*Document:* {{1}}
*Expires On:* {{2}}

Please speak to your coordinator about the renewal before this date.
```

Samples:

1. Registration certificate
2. Friday, 15-01-2027

## Asset One, devices and logistics

### 40. `device_assigned`

To: Device holder. Automatic sending: not built.

```text
*Device Issued to You*
*Device:* {{1}}
*Issued On:* {{2}}

Please check it today and tell your coordinator about any problem.
```

Samples:

1. BMD-0012
2. Friday, 15-01-2027

### 41. `device_returned`

To: Device holder. Automatic sending: not built.

```text
*Device Received Back*
*Device:* {{1}}
*Received On:* {{2}}

It is no longer in your name.
```

Samples:

1. BMD-0012
2. Friday, 15-01-2027

### 42. `device_overdue`

To: Device holder. Automatic sending: not built.

```text
*Device Return Overdue*
*Device:* {{1}}
*Was Due On:* {{2}}

Please contact your coordinator today to return it.
```

Samples:

1. BMD-0012
2. Friday, 15-01-2027

### 43. `device_repair_update`

To: Device holder. Automatic sending: not built.

```text
*Device Repair Update*
*Device:* {{1}}
*Repair Status:* {{2}}

Tell your coordinator if you need another device for a camp.
```

Samples:

1. BMD-0012
2. Under repair

### 44. `device_booking_confirmed`

To: Client One user. Automatic sending: not built.

```text
*Device Booking Confirmed*
*City:* {{1}}
*Date:* {{2}}
*Booking:* {{3}}

Tell us if you need to change it.
```

Quick reply: `Ask coordinator`

Samples:

1. Pune
2. Friday, 15-01-2027
3. BKG-000123

### 45. `device_booking_cancelled`

To: Client One user. Automatic sending: not built.

```text
*Device Booking Cancelled*
*City:* {{1}}
*Date:* {{2}}
*Booking:* {{3}}

Reply here if you have a question about this booking.
```

Quick reply: `Ask coordinator`

Samples:

1. Pune
2. Friday, 15-01-2027
3. BKG-000123

### 46. `supplies_dispatched`

To: HCW, branch. Automatic sending: not built.

```text
*Camp Supplies on the Way*
*Items:* {{1}}
*Expected On:* {{2}}
*Tracking Number:* {{3}}

Please tell your coordinator when they arrive.
```

Samples:

1. Gel, tissue rolls
2. Friday, 15-01-2027
3. TRK123456

## Finance One

### 47. `payment_on_hold`

To: HCW, vendor. Automatic sending: not built.

```text
*Payment on Hold*
*Payment For:* {{1}}
*Reason:* {{2}}

Please contact your coordinator so that we can release it.
```

Samples:

1. the camp on Friday, 15-01-2027
2. Bill not received

### 48. `vendor_payment_processed`

To: Vendor. Automatic sending: not built.

```text
*Payment Processed*
*Amount:* Rs {{1}}
*Bill:* {{2}}
*Paid On:* {{3}}
*Reference Number:* {{4}}

Contact the Tylo Care finance team if the amount is not correct.
```

Samples:

1. 12,500
2. INV-0045
3. Friday, 15-01-2027
4. PAY-000123

### 49. `invoice_due_reminder`

To: Client accounts contact. Automatic sending: not built.

```text
*Invoice Due*
*Invoice:* {{1}}
*Amount:* Rs {{2}}
*Due On:* {{3}}

This invoice is from Tylo Care. Please ignore this message if you have already paid.
```

Samples:

1. TC-000123
2. 1,25,000
3. Friday, 15-01-2027

### 50. `invoice_payment_received`

To: Client accounts contact. Automatic sending: not built.

```text
*Payment Received, Thank You*
*Amount:* Rs {{1}}
*Invoice:* {{2}}
*Received On:* {{3}}

Contact the Tylo Care finance team if you have any questions.
```

Samples:

1. 1,25,000
2. TC-000123
3. Friday, 15-01-2027

## Calendar, support and Client One

### 51. `meeting_invitation`

To: Staff. Automatic sending: not built.

```text
*Meeting Invitation*
*Meeting:* {{1}}
*Date:* {{2}}
*Time:* {{3}}
*From:* {{4}}

Please accept, decline or suggest another time.
```

Button: `Reply to invite` opens https://YOUR-TYLO-ONE-ADDRESS/dashboard?tab=todo

Samples:

1. Weekly review
2. Friday, 15-01-2027
3. 11:00 AM
4. Neha Joshi

### 52. `meeting_reminder`

To: Staff. Automatic sending: not built.

```text
*Meeting Reminder*
*Meeting:* {{1}}
*Date:* {{2}}
*Time:* {{3}}

You can see the details in your calendar.
```

Button: `Open calendar` opens https://YOUR-TYLO-ONE-ADDRESS/dashboard?tab=todo

Samples:

1. Weekly review
2. Friday, 15-01-2027
3. 11:00 AM

### 53. `support_request_update`

To: Staff, client. Automatic sending: not built.

```text
*Support Request Update*
*Request:* {{1}}
*New Status:* {{2}}

Reply here if you still need help.
```

Samples:

1. SUP-000123
2. Closed

### 54. `client_one_account_created`

To: Client One user. Automatic sending: not built.

```text
*Client One Set Up as Requested*
*Company:* {{1}}
*Set Up On:* {{2}}

Your company asked us to add you. Use your registered mobile number to open it.
```

Button: `Open Client One` opens https://YOUR-TYLO-ONE-ADDRESS/client-one

Samples:

1. Demo Pharma
2. Friday, 15-01-2027

## Doctor's yearly consent

### 55. `camp_consent_on_record`

To: Doctor. Automatic sending: built, not released.

```text
A health camp is being held under the consent you gave us earlier: {{1}}. You do not need to do anything. To see the details or to say no, open {{2}}. You get this message for every such camp.
```

Samples:

1. City Clinic, Friday, 15-01-2027
2. https://YOUR-TYLO-ONE-ADDRESS/consent/abc123

## Several camps in one message

### 56. `camp_day_plan`

To: HCW with two or more camps the next day. Automatic sending: built, switched off.

```text
*Your Camp Schedule*
*Date:* {{1}}
*Camps:* {{2}}
*Schedule:* {{3}}

Please arrive on time. Tell your coordinator if you cannot attend any of them.
```

Samples:

1. Friday, 15-01-2027
2. 2
3. 10:30 AM Dr. Rao (Pune); 03:00 PM Dr. Mehta (Pune)

### 57. `camp_day_plan_client`

To: FMR with two or more camps the next day. Automatic sending: not built.

```text
*Your Camp Schedule*
*Date:* {{1}}
*Camps:* {{2}}
*Schedule:* {{3}}

Please tell us if anything is not correct.
```

Quick reply: `Ask coordinator`

Samples:

1. Friday, 15-01-2027
2. 2
3. 10:30 AM Dr. Rao (Pune); 03:00 PM Dr. Mehta (Pune)

## Any document

### 58. `document_update`

To: HCW, vendor. Sent from Document One when the sender ticks WhatsApp, for any document to sign or confirm. The document and reference keep it tied to one person's record, which Meta requires for Utility.

```text
*Document Update*
*Document:* {{1}}
*Reference:* {{2}}

This document from Tylo Care needs your response. Please open it to review and complete it.
```

Button: `View document` opens https://YOUR-TYLO-ONE-ADDRESS/s/{{1}}

Samples:

1. Training Certificate
2. CRT-000123

## Camp One, new messages

From Zen. They replace the older camp messages above, which stay unused.

### 59. `camp_needs_attention`

To: Coordinator. Automatic sending: built, switched off. Replaces `camp_worker_not_arrived` and `camp_worker_needed`.

```text
Good {{1}}, {{2}}!

A camp needs your attention now. Here are the details:

*What Happened:* {{3}}
*Doctor:* {{4}}
*Clinic Date:* {{5}}
*Clinic Timing:* {{6}}
*HCW Name:* {{7}}
*HCW Number:* {{8}}
*Booking ID:* {{9}}

Please open the camp and take action.

– Zen, your Tylo Assistant
```

Button: `Open camp` opens https://YOUR-TYLO-ONE-ADDRESS/camp-one/manage/{{1}}

Samples:

1. Morning
2. Priya
3. No In Selfie 15 minutes after the start
4. Dr. Rao
5. Friday, 15 January 2027
6. 10:30 AM – 01:30 PM
7. Asha Patil
8. 98765 43210
9. CMP-1024

### 60. `camp_booking_received`

To: Contact person. Automatic sending: built, switched off. Message 1. Replaces `camp_request_received`.

```text
Good {{1}}, {{2}}!

Your camp booking has been received, and our team is working on the arrangements.

Here are your booking details:

*Doctor:* Dr. {{3}}
*Clinic Date:* {{4}}
*Camp Time:* {{5}}
*Booking ID:* {{6}}

If anything is incorrect, tap Ask coordinator. I'll keep you updated right here as your booking progresses.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM
6. CMP-1024

### 61. `camp_hcw_assigned`

To: Contact person. Automatic sending: built, switched off. Message 2.

```text
Good {{1}}, {{2}}!

A Health Care Worker has been assigned to your camp. I'll share their name and contact number with you {{3}}.

Here are your camp details:

*Doctor:* Dr. {{4}}
*Clinic Date:* {{5}}
*Camp Time:* {{6}}
*Booking ID:* {{7}}

If anything is incorrect, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. one day before the camp
4. Rao
5. Friday, 15 January 2027
6. 10:30 AM – 01:30 PM
7. CMP-1024

### 62. `camp_new_assignment`

To: HCW. Automatic sending: built, switched off. Message 3. Replaces `camp_assigned`.

```text
Good {{1}}, {{2}}!

A new camp has been assigned to you. Here are the details:

*Programme:* {{3}}
*Doctor Name:* Dr. {{4}}
*Clinic Date:* {{5}}
*Clinic Timing:* {{6}}
*Clinic Address:* {{7}}
*Expected Patients:* {{8}}
*Contact Person:* {{9}}
*Contact Number:* {{10}}

Please fill in the Activity Form on the camp day. If you cannot attend, tap Cannot attend and I'll inform your coordinator.

– Zen, your Tylo Assistant
```

Button: `Activity Form` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}
Quick reply: `Cannot attend`

Samples:

1. Morning
2. Asha Patil
3. INTAS Aleron
4. Rao
5. Friday, 15 January 2027
6. 10:30 AM – 01:30 PM
7. 12 MG Road, Pune
8. 40
9. Vikram Shah
10. 98765 43210

### 63. `camp_tomorrow`

To: HCW. Automatic sending: built, switched off. The day-before reminder. Replaces `camp_reminder`.

```text
Good {{1}}, {{2}}!

This is a reminder of your camp tomorrow. Here are the details:

*Doctor Name:* Dr. {{3}}
*Clinic Date:* {{4}}
*Clinic Timing:* {{5}}
*Clinic Address:* {{6}}
*Contact Person:* {{7}}
*Contact Number:* {{8}}

If you cannot attend, tap Cannot attend now and I'll inform your coordinator.

– Zen, your Tylo Assistant
```

Button: `Activity Form` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}
Quick reply: `Cannot attend`

Samples:

1. Morning
2. Asha Patil
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM
6. 12 MG Road, Pune
7. Vikram Shah
8. 98765 43210

### 65. `camp_hcw_details`

To: Contact person. Automatic sending: built, switched off. Message 4. Replaces `camp_hcw_confirmed`.

```text
Good {{1}}, {{2}}!

Here are the details of the Health Care Worker for your camp:

*HCW Name:* {{3}}
*HCW Number:* {{4}}
*Doctor:* Dr. {{5}}
*Clinic Date:* {{6}}
*Camp Time:* {{7}}
*Location:* {{8}}
*Booking ID:* {{9}}

If anything is incorrect, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Asha Patil
4. 98765 43210
5. Rao
6. Friday, 15 January 2027
7. 10:30 AM – 01:30 PM
8. 12 MG Road, Pune
9. CMP-1024

### 67. `camp_starting_soon`

To: HCW. Automatic sending: built, switched off. Message 5.

```text
Good {{1}}, {{2}}!

Your camp starts at {{3}} today. Here are the details:

*Doctor Name:* Dr. {{4}}
*Clinic Address:* {{5}}
*Contact Person:* {{6}}
*Contact Number:* {{7}}

When you reach the clinic, open the Activity Form and upload your In Selfie to start the camp. If you are running late, tap Running late and I'll inform your coordinator.

– Zen, your Tylo Assistant
```

Button: `Activity Form` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}
Quick reply: `Running late`

Samples:

1. Morning
2. Asha Patil
3. 10:30 AM
4. Rao
5. 12 MG Road, Pune
6. Vikram Shah
7. 98765 43210

### 68. `camp_form_pending`

To: HCW. Automatic sending: built, switched off. Message 6. Replaces `camp_report_pending`.

```text
Good {{1}}, {{2}}!

The Activity Form for your camp has not been submitted yet. Here are the details:

*Doctor Name:* Dr. {{3}}
*Clinic Date:* {{4}}
*Clinic Timing:* {{5}}

Please open the form and submit it today.

– Zen, your Tylo Assistant
```

Button: `Activity Form` opens https://YOUR-TYLO-ONE-ADDRESS/e/{{1}}
Quick reply: `Need help`

Samples:

1. Afternoon
2. Asha Patil
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM

### 69. `camp_cancelled_by_tylo`

To: Contact person. Automatic sending: built, switched off. Message 8A. Replaces `camp_cancelled_client` and `camp_request_declined`.

```text
Good {{1}}, {{2}}!

We are sorry, but we have had to cancel your camp. Here are the details:

*Doctor:* Dr. {{3}}
*Clinic Date:* {{4}}
*Camp Time:* {{5}}
*Booking ID:* {{6}}
*Reason:* {{7}}

Please let the doctor's clinic know. To discuss a new date, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM
6. CMP-1024
7. Resource Issue

### 70. `camp_cancelled_by_client`

To: Contact person. Automatic sending: built, switched off. Message 8B.

```text
Good {{1}}, {{2}}!

Your camp has been cancelled, as requested by your team. Here are the details:

*Doctor:* Dr. {{3}}
*Clinic Date:* {{4}}
*Camp Time:* {{5}}
*Booking ID:* {{6}}

If this is not correct, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM
6. CMP-1024

### 71. `camp_cancelled_hcw`

To: HCW. Automatic sending: built, switched off. Message 8C. Replaces `camp_cancelled`.

```text
Good {{1}}, {{2}}!

Your camp has been cancelled. Please do not travel to the clinic. Here are the details:

*Doctor Name:* Dr. {{3}}
*Clinic Date:* {{4}}
*Clinic Timing:* {{5}}
*Clinic Address:* {{6}}

If you have a question, tap Need help.

– Zen, your Tylo Assistant
```

Quick reply: `Need help`

Samples:

1. Morning
2. Asha Patil
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM
6. 12 MG Road, Pune

### 72. `camp_hcw_released`

To: The HCW who is no longer on the camp. Automatic sending: built, switched off. Message 8E. Replaces `camp_worker_released`.

```text
Good {{1}}, {{2}}!

You are no longer assigned to this camp. Please do not travel to the clinic. Here are the details:

*Doctor Name:* Dr. {{3}}
*Clinic Date:* {{4}}
*Clinic Timing:* {{5}}
*Clinic Address:* {{6}}

If you have a question, tap Need help.

– Zen, your Tylo Assistant
```

Quick reply: `Need help`

Samples:

1. Morning
2. Asha Patil
3. Rao
4. Friday, 15 January 2027
5. 10:30 AM – 01:30 PM
6. 12 MG Road, Pune

### 73. `camp_feedback_smooth`

To: Contact person. Automatic sending: built, switched off. Message 7A. Used when no problem was recorded and the HCW was not more than 15 minutes late. Replaces `camp_completed_client`.

```text
Good {{1}}, {{2}}!

Your camp has been completed, and {{3}} people were screened. We hope everything went smoothly for you and the doctor.

*Doctor:* Dr. {{4}}
*Clinic Date:* {{5}}
*Booking ID:* {{6}}

Please rate the service at this camp. It takes less than a minute.

– Zen, your Tylo Assistant
```

Button: `Give feedback` opens https://YOUR-TYLO-ONE-ADDRESS/f/{{1}}

Samples:

1. Afternoon
2. Vikram Shah
3. 42
4. Rao
5. Friday, 15 January 2027
6. CMP-1024

### 74. `camp_feedback_late`

To: Contact person. Automatic sending: built, switched off. Message 7B. Used when the HCW arrived more than 15 minutes late.

```text
Good {{1}}, {{2}}!

Your camp has been completed. We know our Health Care Worker reached {{3}} minutes late, and we are sorry for the delay. We hope the rest of the camp went smoothly.

*Doctor:* Dr. {{4}}
*Clinic Date:* {{5}}
*Booking ID:* {{6}}

Please rate the service at this camp. It takes less than a minute.

– Zen, your Tylo Assistant
```

Button: `Give feedback` opens https://YOUR-TYLO-ONE-ADDRESS/f/{{1}}

Samples:

1. Afternoon
2. Vikram Shah
3. 25
4. Rao
5. Friday, 15 January 2027
6. CMP-1024

### 75. `camp_feedback_problem`

To: Contact person. Automatic sending: built, switched off. Message 7C. Used when a problem the client would notice was recorded.

```text
Good {{1}}, {{2}}!

Your camp has been completed. We know this camp did not go as planned, and we are sorry for the trouble. Your coordinator has been informed, and your feedback will help us put it right.

*Doctor:* Dr. {{3}}
*Clinic Date:* {{4}}
*Booking ID:* {{5}}

Please rate the service at this camp. It takes less than a minute.

– Zen, your Tylo Assistant
```

Button: `Give feedback` opens https://YOUR-TYLO-ONE-ADDRESS/f/{{1}}

Samples:

1. Afternoon
2. Vikram Shah
3. Rao
4. Friday, 15 January 2027
5. CMP-1024

### 76. `camp_feedback_neutral`

To: Contact person. Automatic sending: built, switched off. Message 7, neutral. Used when there is no patient count, or the coordinator did not confirm in a day how the camp went.

```text
Good {{1}}, {{2}}!

Your camp has been completed.

*Doctor:* Dr. {{3}}
*Clinic Date:* {{4}}
*Booking ID:* {{5}}

Please rate the service at this camp. It takes less than a minute.

– Zen, your Tylo Assistant
```

Button: `Give feedback` opens https://YOUR-TYLO-ONE-ADDRESS/f/{{1}}

Samples:

1. Afternoon
2. Vikram Shah
3. Rao
4. Friday, 15 January 2027
5. CMP-1024

### 77. `camp_tomorrow_2_camps`

To: HCW with 2 camps the next day. Automatic sending: built, switched off. Replaces `camp_tomorrow_schedule`. Until it is approved, each camp goes as its own message.

```text
Good {{1}}, {{2}}!

This is a reminder of your 2 camps tomorrow, {{3}}. Here are the details:

*Camp 1*
*Doctor Name:* Dr. {{4}}
*Clinic Timing:* {{5}}
*Clinic Address:* {{6}}
*Contact Person:* {{7}}
*Contact Number:* {{8}}

*Camp 2*
*Doctor Name:* Dr. {{9}}
*Clinic Timing:* {{10}}
*Clinic Address:* {{11}}
*Contact Person:* {{12}}
*Contact Number:* {{13}}

If you cannot attend any of them, tap Cannot attend now and I'll inform your coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Cannot attend`

Samples:

1. Morning
2. Asha Patil
3. Friday, 15 January 2027
4. Rao
5. 10:00 AM – 11:30 AM
6. 12 MG Road, Pune
7. Vikram Shah
8. 98765 43210
9. Mehta
10. 12:30 PM – 02:00 PM
11. 4 FC Road, Pune
12. Neha Joshi
13. 98765 43212

### 78. `camp_tomorrow_3_camps`

To: HCW with 3 camps the next day. Automatic sending: built, switched off. Replaces `camp_tomorrow_schedule`. Until it is approved, each camp goes as its own message.

```text
Good {{1}}, {{2}}!

This is a reminder of your 3 camps tomorrow, {{3}}. Here are the details:

*Camp 1*
*Doctor Name:* Dr. {{4}}
*Clinic Timing:* {{5}}
*Clinic Address:* {{6}}
*Contact Person:* {{7}}
*Contact Number:* {{8}}

*Camp 2*
*Doctor Name:* Dr. {{9}}
*Clinic Timing:* {{10}}
*Clinic Address:* {{11}}
*Contact Person:* {{12}}
*Contact Number:* {{13}}

*Camp 3*
*Doctor Name:* Dr. {{14}}
*Clinic Timing:* {{15}}
*Clinic Address:* {{16}}
*Contact Person:* {{17}}
*Contact Number:* {{18}}

If you cannot attend any of them, tap Cannot attend now and I'll inform your coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Cannot attend`

Samples:

1. Morning
2. Asha Patil
3. Friday, 15 January 2027
4. Rao
5. 10:00 AM – 11:30 AM
6. 12 MG Road, Pune
7. Vikram Shah
8. 98765 43210
9. Mehta
10. 12:30 PM – 02:00 PM
11. 4 FC Road, Pune
12. Neha Joshi
13. 98765 43212
14. Iyer
15. 03:00 PM – 04:30 PM
16. 8 Baner Road, Pune
17. Vikram Shah
18. 98765 43210

### 79. `camp_hcw_details_2_camps`

To: Contact person with 2 camps the next day. Automatic sending: built, switched off. Message 4. Replaces `camp_hcw_details_list`. Until it is approved, each camp goes as its own message.

```text
Good {{1}}, {{2}}!

Here are the details of the Health Care Workers for your 2 camps tomorrow, {{3}}:

*Camp 1*
*Doctor:* Dr. {{4}}
*Camp Time:* {{5}}
*Location:* {{6}}
*HCW Name:* {{7}}
*HCW Number:* {{8}}
*Booking ID:* {{9}}

*Camp 2*
*Doctor:* Dr. {{10}}
*Camp Time:* {{11}}
*Location:* {{12}}
*HCW Name:* {{13}}
*HCW Number:* {{14}}
*Booking ID:* {{15}}

If anything is incorrect, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Friday, 15 January 2027
4. Rao
5. 10:30 AM – 01:30 PM
6. Pune
7. Asha Patil
8. 98765 43211
9. CMP-1024
10. Mehta
11. 03:00 PM – 05:00 PM
12. Pune
13. Ravi Kumar
14. 98765 43213
15. CMP-1025

### 80. `camp_hcw_details_3_camps`

To: Contact person with 3 camps the next day. Automatic sending: built, switched off. Message 4. Replaces `camp_hcw_details_list`. Until it is approved, each camp goes as its own message.

```text
Good {{1}}, {{2}}!

Here are the details of the Health Care Workers for your 3 camps tomorrow, {{3}}:

*Camp 1*
*Doctor:* Dr. {{4}}
*Camp Time:* {{5}}
*Location:* {{6}}
*HCW Name:* {{7}}
*HCW Number:* {{8}}
*Booking ID:* {{9}}

*Camp 2*
*Doctor:* Dr. {{10}}
*Camp Time:* {{11}}
*Location:* {{12}}
*HCW Name:* {{13}}
*HCW Number:* {{14}}
*Booking ID:* {{15}}

*Camp 3*
*Doctor:* Dr. {{16}}
*Camp Time:* {{17}}
*Location:* {{18}}
*HCW Name:* {{19}}
*HCW Number:* {{20}}
*Booking ID:* {{21}}

If anything is incorrect, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Friday, 15 January 2027
4. Rao
5. 10:30 AM – 01:30 PM
6. Pune
7. Asha Patil
8. 98765 43211
9. CMP-1024
10. Mehta
11. 03:00 PM – 05:00 PM
12. Pune
13. Ravi Kumar
14. 98765 43213
15. CMP-1025
16. Iyer
17. 10:00 AM – 12:00 PM
18. Nashik
19. Meena Das
20. 98765 43214
21. CMP-1026

### 81. `camp_hcw_details_4_camps`

To: Contact person with 4 camps the next day. Automatic sending: built, switched off. Message 4. Replaces `camp_hcw_details_list`. Until it is approved, each camp goes as its own message.

```text
Good {{1}}, {{2}}!

Here are the details of the Health Care Workers for your 4 camps tomorrow, {{3}}:

*Camp 1*
*Doctor:* Dr. {{4}}
*Camp Time:* {{5}}
*Location:* {{6}}
*HCW Name:* {{7}}
*HCW Number:* {{8}}
*Booking ID:* {{9}}

*Camp 2*
*Doctor:* Dr. {{10}}
*Camp Time:* {{11}}
*Location:* {{12}}
*HCW Name:* {{13}}
*HCW Number:* {{14}}
*Booking ID:* {{15}}

*Camp 3*
*Doctor:* Dr. {{16}}
*Camp Time:* {{17}}
*Location:* {{18}}
*HCW Name:* {{19}}
*HCW Number:* {{20}}
*Booking ID:* {{21}}

*Camp 4*
*Doctor:* Dr. {{22}}
*Camp Time:* {{23}}
*Location:* {{24}}
*HCW Name:* {{25}}
*HCW Number:* {{26}}
*Booking ID:* {{27}}

If anything is incorrect, tap Ask coordinator.

– Zen, your Tylo Assistant
```

Quick reply: `Ask coordinator`

Samples:

1. Morning
2. Vikram Shah
3. Friday, 15 January 2027
4. Rao
5. 10:30 AM – 01:30 PM
6. Pune
7. Asha Patil
8. 98765 43211
9. CMP-1024
10. Mehta
11. 03:00 PM – 05:00 PM
12. Pune
13. Ravi Kumar
14. 98765 43213
15. CMP-1025
16. Iyer
17. 10:00 AM – 12:00 PM
18. Nashik
19. Meena Das
20. 98765 43214
21. CMP-1026
22. Shah
23. 02:00 PM – 04:00 PM
24. Thane
25. Gita Rane
26. 98765 43215
27. CMP-1027

## How often to send

Most messages go to the same people, so fewer and clearer ones keep the number's quality rating good. People who feel spammed block or report it, and Meta then limits sending.

- One event, one message. Never send the same person two messages about the same change.
- A bold heading says what happened, then one detail per line with a bold label, in the same order as the camp details coordinators already share. The camp and date come first, so they show in the phone's notification.
- Several camps the next day: one `camp_day_plan`, not one reminder per camp.
- Managers: `approvals_summary` and `camp_day_summary` once a day. Use `approval_pending` only for something urgent.
- Send straight away only when it saves a trip or needs action today: assigned, changed, cancelled, worker released, no arrival selfie.
- Everything else goes in working hours, and once: no repeat reminders on the same day.
- Keep in reserve, because Tylo One or Zen already answers it: `camp_request_received`, `camp_completed_client`, `request_status_update`, `device_returned`, `verification_completed`, `agreement_signed`, `meeting_invitation`.

## Submitting them together

On the server, once `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_WABA_ID` are in its `.env`:

```text
node scripts/submit-whatsapp-templates.mjs --site https://live-address --all
node scripts/submit-whatsapp-templates.mjs --site https://live-address --all --send
```

The first line only shows what would be sent. The second submits. Leave out `--all` for the "Submit first" group only, or use `--camp-one` in its place for only the new Camp One messages. `--status` in place of `--send` only shows what Meta holds. It is safe to run again: messages already at Meta are skipped, and their status is shown. Add `--update` to also replace older wording once Meta has finished reviewing it.

## Not on WhatsApp

- Password, sign-in and locked-account notices, terminated agreements, invoices and MIS reports: email
- Import errors, chat mentions, dropdown approvals, draft clean-up, archive notices and break monitoring: Tylo One only
- Test results and any patient health detail: never
