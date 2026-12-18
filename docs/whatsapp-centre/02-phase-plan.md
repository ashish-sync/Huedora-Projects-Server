# WhatsApp Centre — Phased Implementation Plan

Each phase ships behind the `whatsapp_settings.enabled` kill switch and the new permissions, so nothing changes for existing users until an admin grants access.

## Phase 0 — Audit and architecture ✅
- `00-audit.md`, `01-adr.md`, this plan.

## Phase 1 — Core engine, webhook, permissions, individual messaging ✅ (this branch)
Server (`src/modules/whatsapp`):
- Permissions + Control Center catalog module + activity-log module.
- Collections + Mongo indexes (`whatsapp.indexes.js` → `ensureListIndexes`), never-cache list.
- Atomic helpers (`insertIfAbsent`, `transition` CAS, leased `claimNext`) for both backends.
- Phone normalisation (E.164, India default), masking, HMAC hashing.
- Provider abstraction: Meta Cloud client + mock provider + error classification.
- Messaging engine: validation, policy (kill switch, opt-out, consent/purpose, external-number attestation, service window, template validation), idempotent enqueue, audit.
- Dispatcher: leased claim, retry with backoff/jitter, ambiguous handling, circuit breaker on auth errors, orphan status reconciliation, webhook-event drain, pump wiring on boot.
- Webhook: raw-body signature verification (fail closed), persist → ack → process, dedupe, monotonic statuses, inbound messages (text/media/interactive/button/location captured), STOP/START, service window, pricing capture, template status updates, phone-number routing to the camp-ingest bot.
- Consent ledger + opt-out API.
- Template sync + list.
- REST API: settings/health, contacts lookup, conversations, thread, send, retry ambiguous, mark read, reveal number, opt-out/consent.
- Legacy fix: raw body capture for both webhook paths.
Client (`src/features/whatsapp`):
- WhatsApp Centre page (route `/whatsapp-centre`, sidebar link, module tile), conversations list + thread with status ticks, compose (directory contact or external number with consent attestation; template with variable form and live preview, or free text inside the service window), templates tab, settings/health tab, Control Center tiers.
Tests: `node --test src/modules/whatsapp/*.test.js`; `vitest run src/features/whatsapp`.

## Phase 2 — Bulk campaigns with maker-checker
- Audiences: saved audiences = filter over Contact Directory (category/profession/city/state) or static list; snapshot at submission.
- Imports: CSV/XLSX upload using `imports/streaming` (row cap, header mapping, per-row validation report, duplicate and invalid-number detection, consent column for external numbers), stored as `whatsapp_imports`.
- Campaign builder: template + variable mapping (`{{1}}` ← column/field/static/expression), preview for N sample recipients, cost estimate.
- Workflow: `draft → submitted → approved | rejected → scheduled → running → completed | cancelled | paused`; approval bound to content hash; approver ≠ maker; notifications via `notifyEvent`.
- Scheduling: `scheduledFor` (IST UI, UTC storage), quiet hours per purpose, pump expands recipients into `whatsapp_campaign_recipients` in chunks (no full list in memory), each recipient enqueues through the engine with key `campaign:<id>:<recipientHash>`.
- Throughput: per-number token bucket, messaging-tier guard, pause/resume/cancel.
- Delivery report: per-recipient status, export (needs `whatsapp:pii` for unmasked).

## Phase 3 — Team inbox, media/interactive, automation, analytics, cost
- Inbox: assignment (manual / round-robin), claim, internal notes, labels, quick replies, SLA timers, unread per agent, closed/open, polling with `updatedSince`.
- Media: inbound download job → R2; outbound image/document/video/audio; interactive buttons/lists; reactions.
- Automation: domain event bus, rules UI, idempotent runs; first rules: camp assignment/reminder to HCWs, Request One status updates, payout notifications. Move camp-ingest auto-replies onto the engine.
- Analytics: sent/delivered/read/failed funnels by purpose/module/campaign/template, response times, opt-out rate.
- Billing: rate card, cost ledger from webhook pricing, monthly/campaign budgets with hard stop, Finance One export.

## Phase 4 — DPDP hardening and scale
- Retention job (body redaction after `retentionDays`), erasure workflow (request → approve → crypto-shred/tombstone), data-principal access export, consent re-confirmation campaigns.
- Optional field-level encryption of message bodies (AES-GCM, key from env/KMS).
- BullMQ + Redis migration if ADR-003 thresholds are met; multi-number / multi-WABA; embedded signup.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Duplicate sends (UI retries, job re-runs, Meta has no idempotency key) | ADR-004: idempotency keys, deterministic ids, ambiguous state, no blind retries |
| Webhook spoofing / replay | HMAC over raw bytes, fail closed, event-hash dedupe, monotonic statuses |
| Webhook loss on crash | persist before ack; pump re-drives `received`/`failed` events |
| Status before `wamid` saved (race) | orphan events reconciled after accept |
| Customer replies parsed as camp requests | route by `phone_number_id`; separate numbers |
| Token expiry halts sending silently | auth circuit breaker + health endpoint + admin notification |
| Read-modify-write store races | WhatsApp hot paths use native atomic ops (Mongo) / serialized sections (file) |
| Memory on 512 MB instances | paged queries, never-cache collections, chunked campaign expansion |
| Meta policy / quality rating drops | consent gating, opt-out honouring, marketing caps, health surfaced in UI (Phase 3: quality webhooks) |
| Multi-instance file mode | file store is dev-only; production is Mongo (already enforced by `connectDb`) |

## Needs from the business / Meta (blocking for go-live, not for development)
1. Meta Business verification, a WABA, and the phone number(s) to register (recommend separate numbers for the camp-ingest bot and the team inbox).
2. Values for `WHATSAPP_ACCESS_TOKEN` (system-user permanent token), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_PII_PEPPER` (random 32+ bytes, never rotate without re-hash plan).
3. Switch the Meta app callback URL to `/api/v1/whatsapp/webhook` (keep the legacy URL until then) and subscribe to `messages` (+ `message_template_status_update`).
4. Approved utility/marketing templates.
5. Decisions: default retention days (proposed 180), opt-out keywords list, whether directory contacts count as legitimate use for transactional messages (assumed yes), and who gets `whatsapp:pii`.
