# WhatsApp messages ready for Meta approval

For every message choose category **Utility**, language **English** (`en`), no header, no footer, no buttons. Paste the name and body exactly. Samples go in the order of the blanks.

Before you start: replace `https://YOUR-TYLO-ONE-ADDRESS` in the samples with the live Tylo One address.

- Meta reviews within about 24 hours. If one is approved as **Marketing**, do not use it; ask for a review.
- Meta archives templates unused for 12 months and then deletes them. Any that are deleted must be submitted again before use.
- To submit them together, use `scripts/submit-whatsapp-templates.mjs` instead of pasting (see below).
- Never put test results, a patient's name or a medical condition in a blank.

## Submit first

### 1. `camp_assigned`

To: HCW. Automatic sending: built, switched off.

```text
Hello {{1}}, you have been assigned a camp with Dr. {{2}} on {{3}} at {{4}}. Address: {{5}}. Activity form: {{6}}. Please contact your coordinator if you cannot attend.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027
4. 10:30 AM
5. 12 MG Road, Pune
6. https://YOUR-TYLO-ONE-ADDRESS/e/abc123

### 2. `camp_reminder`

To: HCW. Automatic sending: built, switched off.

```text
Hello {{1}}, this is a reminder of your camp with Dr. {{2}} on {{3}} at {{4}}. Address: {{5}}. Please arrive on time and contact your coordinator if you cannot attend.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027
4. 10:30 AM
5. 12 MG Road, Pune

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
Hello {{1}}, your camp with Dr. {{2}} has been updated. The camp is now on {{3}} at {{4}}. Address: {{5}}. Please note the change and contact your coordinator if you have any questions.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027
4. 11:00 AM
5. 12 MG Road, Pune

### 5. `camp_cancelled`

To: HCW. Automatic sending: built, switched off.

```text
Hello {{1}}, your camp with Dr. {{2}} on {{3}} has been cancelled. Please do not travel for this camp. Contact your coordinator if you have any questions.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027

### 6. `camp_report_pending`

To: HCW. Automatic sending: built, switched off.

```text
Hello {{1}}, the activity form for your camp with Dr. {{2}} on {{3}} is still pending. Please complete it here: {{4}}. Contact your coordinator if you need help.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027
4. https://YOUR-TYLO-ONE-ADDRESS/e/abc123

### 7. `camp_hcw_confirmed`

To: FMR, doctor. Automatic sending: not built.

```text
Hello {{1}}, a healthcare worker has been assigned to your camp with Dr. {{2}} on {{3}} at {{4}}. Name: {{5}}. Contact number: {{6}}. Please contact your Tylo coordinator if you have any questions.
```

Samples:

1. Vikram Shah
2. Rao
3. Friday, 15-01-2027
4. 10:30 AM
5. Asha Patil
6. 98765 43210

### 8. `payment_processed`

To: HCW. Automatic sending: not built.

```text
Hello {{1}}, your payment of Rs {{2}} for the camp on {{3}} has been processed. Reference number: {{4}}. Contact your coordinator if you have any questions.
```

Samples:

1. Asha Patil
2. 1,500
3. Friday, 15-01-2027
4. PAY-000123

### 9. `approval_pending`

To: Manager. Automatic sending: not built.

```text
Hello {{1}}, request {{2}} from {{3}} is waiting for your approval. Please open Tylo One to review it.
```

Samples:

1. Neha Joshi
2. REQ-000123
3. Rahul Verma

## Requests, agreements, devices, weather and vendor bills

### 10. `camp_request_received`

To: Requester. Automatic sending: not built.

```text
Hello {{1}}, we have received your camp request {{2}} for Dr. {{3}} on {{4}}. We will update you once it has been reviewed.
```

Samples:

1. Vikram Shah
2. CMP-000123
3. Rao
4. Friday, 15-01-2027

### 11. `camp_request_approved`

To: Requester. Automatic sending: not built.

```text
Hello {{1}}, your camp request {{2}} for Dr. {{3}} on {{4}} has been approved. We will share the healthcare worker details once assigned.
```

Samples:

1. Vikram Shah
2. CMP-000123
3. Rao
4. Friday, 15-01-2027

### 12. `camp_request_info_needed`

To: Requester. Automatic sending: not built.

```text
Hello {{1}}, we need more information to process your camp request {{2}}. Details needed: {{3}}. Please contact your Tylo coordinator to complete the request.
```

Samples:

1. Vikram Shah
2. CMP-000123
3. Clinic address

### 13. `agreement_pending`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, your agreement {{2}} with Tylo Care is waiting for your signature. Please review and sign it here: {{3}}. Contact us if you have any questions.
```

Samples:

1. Asha Patil
2. AGR-000123
3. https://YOUR-TYLO-ONE-ADDRESS/sign/abc123

### 14. `verification_pending`

To: Person being verified. Automatic sending: not built.

```text
Hello {{1}}, your verification with Tylo Care is pending. Please complete it here: {{2}}. This link is valid until {{3}}. Contact us if you need help.
```

Samples:

1. Asha Patil
2. https://YOUR-TYLO-ONE-ADDRESS/verify/abc123
3. Friday, 15-01-2027

### 15. `device_dispatched`

To: HCW, device holder. Automatic sending: not built.

```text
Hello {{1}}, device {{2}} has been dispatched to you. Tracking number: {{3}}. Expected delivery date: {{4}}. Please check the device when it arrives and report any damage to your coordinator.
```

Samples:

1. Asha Patil
2. BMD-0012
3. TRK123456
4. Friday, 15-01-2027

### 16. `device_return_due`

To: Device holder. Automatic sending: not built.

```text
Hello {{1}}, device {{2}} issued to you is due for return on {{3}}. Please contact your coordinator to arrange the return.
```

Samples:

1. Asha Patil
2. BMD-0012
3. Friday, 15-01-2027

### 17. `camp_weather_alert`

To: Coordinator, HCW. Automatic sending: not built.

```text
Hello {{1}}, severe weather is forecast for your camp with Dr. {{2}} on {{3}}. Forecast: {{4}}. Please plan your travel safely and contact your coordinator if you cannot attend.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027
4. Heavy rain

### 18. `vendor_bill_update`

To: Vendor. Automatic sending: not built.

```text
Hello {{1}}, the status of your bill {{2}} dated {{3}} has changed to {{4}}. Please contact the Tylo Care finance team if you have any questions.
```

Samples:

1. Shree Traders
2. INV-0045
3. Friday, 15-01-2027
4. Verified

## Camp One and Sab Theek

### 19. `camp_worker_released`

To: HCW replaced on a camp. Automatic sending: not built.

```text
Hello {{1}}, you are no longer assigned to the camp with Dr. {{2}} on {{3}}. Please do not travel for this camp. Contact your coordinator if you have any questions.
```

Samples:

1. Asha Patil
2. Rao
3. Friday, 15-01-2027

### 20. `camp_worker_changed`

To: FMR, doctor. Automatic sending: not built.

```text
Hello {{1}}, the healthcare worker for your camp with Dr. {{2}} on {{3}} has changed. New healthcare worker: {{4}}. Contact number: {{5}}. Please contact your Tylo coordinator if you have any questions.
```

Samples:

1. Vikram Shah
2. Rao
3. Friday, 15-01-2027
4. Neha More
5. 98765 43210

### 21. `camp_updated_client`

To: FMR, doctor. Automatic sending: not built.

```text
Hello {{1}}, the details of your camp with Dr. {{2}} have been updated. The camp is now on {{3}} at {{4}}. Address: {{5}}. Please contact your Tylo coordinator if this is not correct.
```

Samples:

1. Vikram Shah
2. Rao
3. Friday, 15-01-2027
4. 11:00 AM
5. 12 MG Road, Pune

### 22. `camp_cancelled_client`

To: FMR, doctor. Automatic sending: not built.

```text
Hello {{1}}, the camp with Dr. {{2}} on {{3}} has been cancelled. Reason: {{4}}. Please contact your Tylo coordinator to arrange another date.
```

Samples:

1. Vikram Shah
2. Rao
3. Friday, 15-01-2027
4. Doctor not available

### 23. `camp_request_declined`

To: Requester. Automatic sending: not built.

```text
Hello {{1}}, your camp request {{2}} for Dr. {{3}} on {{4}} could not be accepted. Reason: {{5}}. Please contact your Tylo coordinator for help with this request.
```

Samples:

1. Vikram Shah
2. CMP-000123
3. Rao
4. Friday, 15-01-2027
5. Short notice

### 24. `camp_completed_client`

To: FMR. Automatic sending: not built.

```text
Hello {{1}}, your camp with Dr. {{2}} on {{3}} is complete. Number of people screened: {{4}}. Please contact your Tylo coordinator if you need any further details.
```

Samples:

1. Vikram Shah
2. Rao
3. Friday, 15-01-2027
4. 42

### 25. `camp_worker_not_arrived`

To: Coordinator. Automatic sending: not built.

```text
Hello {{1}}, the arrival selfie has not been received for the camp with Dr. {{2}} on {{3}} at {{4}}. Healthcare worker: {{5}}. Please check with the healthcare worker now.
```

Samples:

1. Neha Joshi
2. Rao
3. Friday, 15-01-2027
4. 10:30 AM
5. Asha Patil

### 26. `camp_worker_needed`

To: Coordinator. Automatic sending: not built.

```text
Hello {{1}}, no healthcare worker is assigned yet for the camp with Dr. {{2}} on {{3}} at {{4}}. Please open Camp One in Tylo One to assign a healthcare worker.
```

Samples:

1. Neha Joshi
2. Rao
3. Friday, 15-01-2027
4. 10:30 AM

### 27. `camp_day_summary`

To: Manager. Automatic sending: not built.

```text
Hello {{1}}, here is the camp summary for {{2}}. Camps planned: {{3}}. Camps without a healthcare worker: {{4}}. Requests waiting for review: {{5}}. Please open Tylo One to see the details.
```

Samples:

1. Neha Joshi
2. Friday, 15-01-2027
3. 24
4. 2
5. 5

## Request One and approvals

### 28. `request_approved`

To: Staff. Automatic sending: not built.

```text
Hello {{1}}, your request {{2}} for {{3}} has been approved. Please open Tylo One to follow its progress.
```

Samples:

1. Rahul Verma
2. REQ-000123
3. BMD device

### 29. `request_declined`

To: Staff. Automatic sending: not built.

```text
Hello {{1}}, your request {{2}} for {{3}} was not approved. Reason: {{4}}. Please open Tylo One to see the details or raise it again.
```

Samples:

1. Rahul Verma
2. REQ-000123
3. BMD device
4. Stock available at branch

### 30. `request_assigned`

To: Staff. Automatic sending: not built.

```text
Hello {{1}}, request {{2}} for {{3}} has been assigned to you. Please open Tylo One to see the details and start work on it.
```

Samples:

1. Rahul Verma
2. REQ-000123
3. BMD device

### 31. `request_status_update`

To: Staff. Automatic sending: not built.

```text
Hello {{1}}, the status of your request {{2}} for {{3}} is now {{4}}. Please open Tylo One to see the details.
```

Samples:

1. Rahul Verma
2. REQ-000123
3. BMD device
4. Completed

### 32. `approvals_summary`

To: Manager. Automatic sending: not built.

```text
Hello {{1}}, you have {{2}} approvals waiting in Tylo One. The oldest one has been waiting since {{3}}. Please open Tylo One to review them.
```

Samples:

1. Neha Joshi
2. 3
3. Friday, 15-01-2027

## Document One

### 33. `agreement_reminder`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, this is a reminder that your agreement {{2}} with Tylo Care is still not signed. Please sign it before {{3}} using this link: {{4}}. Contact us if you have any questions.
```

Samples:

1. Asha Patil
2. AGR-000123
3. Friday, 15-01-2027
4. https://YOUR-TYLO-ONE-ADDRESS/sign/abc123

### 34. `agreement_signed`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, your agreement {{2}} with Tylo Care has been signed by all parties and is active from {{3}}. A signed copy will be sent to your email address.
```

Samples:

1. Asha Patil
2. AGR-000123
3. Friday, 15-01-2027

### 35. `agreement_expiring`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, your agreement {{2}} with Tylo Care ends on {{3}}. Please contact your Tylo coordinator to discuss the next steps before this date.
```

Samples:

1. Asha Patil
2. AGR-000123
3. Friday, 15-01-2027

## Verification One and HCW profile

### 36. `verification_new_link`

To: Person being verified. Automatic sending: not built.

```text
Hello {{1}}, your earlier verification link has expired. Please use this new link to complete your verification with Tylo Care: {{2}}. The link is valid until {{3}}. Contact us if you need help.
```

Samples:

1. Asha Patil
2. https://YOUR-TYLO-ONE-ADDRESS/verify/abc123
3. Friday, 15-01-2027

### 37. `verification_completed`

To: Person being verified. Automatic sending: not built.

```text
Hello {{1}}, your verification with Tylo Care was completed on {{2}}. No further action is needed from you. Contact us if you have any questions.
```

Samples:

1. Asha Patil
2. Friday, 15-01-2027

### 38. `profile_documents_pending`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, your Tylo Care profile is not complete. Pending items: {{2}}. Please contact your coordinator to complete your profile and avoid any delay in your payment.
```

Samples:

1. Asha Patil
2. Registration certificate

### 39. `document_expiring`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, your {{2}} in our records expires on {{3}}. Please share the renewed document with your Tylo coordinator before this date.
```

Samples:

1. Asha Patil
2. registration certificate
3. Friday, 15-01-2027

## Asset One, devices and logistics

### 40. `device_assigned`

To: Device holder. Automatic sending: not built.

```text
Hello {{1}}, device {{2}} has been issued to you on {{3}}. Please check that it is working and contact your coordinator today if you find any problem.
```

Samples:

1. Asha Patil
2. BMD-0012
3. Friday, 15-01-2027

### 41. `device_returned`

To: Device holder. Automatic sending: not built.

```text
Hello {{1}}, we have received device {{2}} from you on {{3}}. It is no longer in your custody. Contact your coordinator if you have any questions.
```

Samples:

1. Asha Patil
2. BMD-0012
3. Friday, 15-01-2027

### 42. `device_overdue`

To: Device holder. Automatic sending: not built.

```text
Hello {{1}}, device {{2}} was due for return on {{3}} and has not been received yet. Please contact your coordinator today to arrange the return.
```

Samples:

1. Asha Patil
2. BMD-0012
3. Friday, 15-01-2027

### 43. `device_repair_update`

To: Device holder. Automatic sending: not built.

```text
Hello {{1}}, the repair status of device {{2}} is now {{3}}. Please contact your coordinator if you need a replacement device for an upcoming camp.
```

Samples:

1. Asha Patil
2. BMD-0012
3. Under repair

### 44. `device_booking_confirmed`

To: Client One user. Automatic sending: not built.

```text
Hello {{1}}, your device booking {{2}} for {{3}} in {{4}} is confirmed. Please contact your Tylo coordinator if you need to make a change.
```

Samples:

1. Vikram Shah
2. BKG-000123
3. Friday, 15-01-2027
4. Pune

### 45. `device_booking_cancelled`

To: Client One user. Automatic sending: not built.

```text
Hello {{1}}, your device booking {{2}} for {{3}} in {{4}} has been cancelled. Please contact your Tylo coordinator to arrange another date.
```

Samples:

1. Vikram Shah
2. BKG-000123
3. Friday, 15-01-2027
4. Pune

### 46. `supplies_dispatched`

To: HCW, branch. Automatic sending: not built.

```text
Hello {{1}}, supplies for your camps have been dispatched. Items: {{2}}. Tracking number: {{3}}. Expected delivery date: {{4}}. Please confirm to your coordinator when they arrive.
```

Samples:

1. Asha Patil
2. Gel, tissue rolls
3. TRK123456
4. Friday, 15-01-2027

## Finance One

### 47. `payment_on_hold`

To: HCW, vendor. Automatic sending: not built.

```text
Hello {{1}}, your payment for {{2}} is on hold. Reason: {{3}}. Please contact your coordinator to resolve this so that we can process your payment.
```

Samples:

1. Asha Patil
2. the camp on Friday, 15-01-2027
3. Bill not received

### 48. `vendor_payment_processed`

To: Vendor. Automatic sending: not built.

```text
Hello {{1}}, a payment of Rs {{2}} against your bill {{3}} has been processed on {{4}}. Reference number: {{5}}. Contact the Tylo Care finance team if you have any questions.
```

Samples:

1. Shree Traders
2. 12,500
3. INV-0045
4. Friday, 15-01-2027
5. PAY-000123

### 49. `invoice_due_reminder`

To: Client accounts contact. Automatic sending: not built.

```text
Hello {{1}}, this is a reminder that invoice {{2}} from Tylo Care for Rs {{3}} is due on {{4}}. Please ignore this message if the payment has already been made.
```

Samples:

1. Meera Nair
2. TC-000123
3. 1,25,000
4. Friday, 15-01-2027

### 50. `invoice_payment_received`

To: Client accounts contact. Automatic sending: not built.

```text
Hello {{1}}, we have received your payment of Rs {{2}} against invoice {{3}} on {{4}}. Contact the Tylo Care finance team if you have any questions.
```

Samples:

1. Meera Nair
2. 1,25,000
3. TC-000123
4. Friday, 15-01-2027

## Calendar, support and Client One

### 51. `meeting_invitation`

To: Staff. Automatic sending: not built.

```text
Hello {{1}}, you are invited by {{2}} to {{3}} on {{4}} at {{5}}. Please open your calendar in Tylo One to accept, decline or suggest another time.
```

Samples:

1. Rahul Verma
2. Neha Joshi
3. Weekly review
4. Friday, 15-01-2027
5. 11:00 AM

### 52. `meeting_reminder`

To: Staff. Automatic sending: not built.

```text
Hello {{1}}, this is a reminder of {{2}} on {{3}} at {{4}}. Please open your calendar in Tylo One to see the details.
```

Samples:

1. Rahul Verma
2. Weekly review
3. Friday, 15-01-2027
4. 11:00 AM

### 53. `support_request_update`

To: Staff, client. Automatic sending: not built.

```text
Hello {{1}}, the status of your support request {{2}} is now {{3}}. Please contact the Tylo support team if you still need help with it.
```

Samples:

1. Vikram Shah
2. SUP-000123
3. Closed

### 54. `client_one_account_created`

To: Client One user. Automatic sending: not built.

```text
Hello {{1}}, your Client One account for {{2}} has been created. You can sign in with your registered mobile number here: {{3}}. Contact your Tylo coordinator if you cannot sign in.
```

Samples:

1. Vikram Shah
2. Demo Pharma
3. https://YOUR-TYLO-ONE-ADDRESS/client-one

## Submitting them together

On the server, once `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_WABA_ID` are in its `.env`:

```text
node scripts/submit-whatsapp-templates.mjs --site https://live-address --all
node scripts/submit-whatsapp-templates.mjs --site https://live-address --all --send
```

The first line only shows what would be sent. The second submits. Leave out `--all` for the "Submit first" group only. It is safe to run again: messages already at Meta are skipped, and their status is shown.

## Not on WhatsApp

- Password, sign-in and locked-account notices, terminated agreements, invoices and MIS reports: email
- Import errors, chat mentions, dropdown approvals, draft clean-up, archive notices and break monitoring: Tylo One only
- Test results and any patient health detail: never
