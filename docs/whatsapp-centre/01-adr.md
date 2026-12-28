# WhatsApp Centre — Architecture Decision Records

Status legend: **Accepted** (implemented or binding), **Proposed** (binding for its phase, not yet built).
Each ADR states context, decision, consequences and the conditions that would make us revisit it.

---

## ADR-001 Modular-monolith module with one shared messaging engine — Accepted

**Context.** TYLO ONE is a single Express app on small Render instances. Several modules (Camp One, Finance One, Request One, Document One…) will need WhatsApp. The user requires one centralised engine.

**Decision.**
- New module `src/modules/whatsapp` in the existing app. No microservice.
- The **messaging engine** (`whatsapp/engine/messagingEngine.js`) is the only code that creates outbound messages. Every caller — the WhatsApp Centre UI, campaigns, automations, other modules — goes through `sendMessage(request)`. Other modules import it from `modules/whatsapp/index.js` only.
- Every request carries `purpose`, `sourceModule`, `sourceRef`, `idempotencyKey`, `actor`. The engine enforces policy (kill switch, consent, opt-out, service window, template validity) the same way for everyone.
- The legacy `campOps/communications/services/whatsappClient.js` stays for the camp-ingest bot until Phase 3, when its auto-replies move onto the engine.

**Consequences.** One place for policy, audit, cost and traceability. Module boundaries are enforced by convention (public `index.js`), not by process isolation.

**Revisit when** sustained throughput needs its own scaling (see ADR-003).

---

## ADR-002 Provider abstraction over Meta Cloud API; no SDK — Accepted

**Decision.**
- `provider/metaCloudClient.js` talks to the Graph API with `fetch` (timeouts with `AbortController`), version configurable through `WHATSAPP_GRAPH_VERSION` (default `v23.0`; the legacy client pins `v21.0`).
- `provider/mockProvider.js` implements the same interface (`sendMessage`, `listTemplates`, `markRead`), records calls and can be programmed to fail. Selected with `WHATSAPP_PROVIDER=mock`; tests inject it with `setWhatsAppProviderForTests`.
- Errors are normalised into `{ kind: 'retryable' | 'rate_limited' | 'auth' | 'permanent' | 'ambiguous', code, message }` (`provider/errors.js`), so retry policy lives in one table.
- Secrets live in environment variables only (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_PII_PEPPER`). The database stores non-secret settings (kill switch, retention, limits). The settings API never returns secrets, only "configured: yes/no".

**Consequences.** No new dependency; full control of timeouts and error mapping; development and CI never need Meta credentials.

---

## ADR-003 Durable outbox + leased polling dispatcher (no Redis/BullMQ yet) — Accepted

**Context.** No Redis exists; adding it means a paid Render add-on, a new failure domain and ops work. Existing queues are persistence-backed pumps. Phase 1–2 volumes (individual messages, campaigns of thousands, not millions) fit a database outbox.

**Decision.**
- The message row *is* the outbox entry (`whatsapp_messages`, status `queued`, `nextAttemptAt`).
- The dispatcher (`engine/dispatcher.js`) claims due rows atomically with a **lease**: Mongo `findOneAndUpdate({status:'queued', nextAttemptAt<=now} → {status:'sending', leaseOwner, leaseUntil})`. A row whose lease expired while `sending` is recovered as **ambiguous**, never blindly re-sent (see ADR-004).
- In file mode, claims run inside a per-collection in-process mutex (single process only — dev).
- It runs as an in-process pump on the web process (`setInterval(...).unref()`), and `worker.js` can drain it too; leases make multiple drainers safe.
- Throughput guard: per-tick batch size and concurrency limits (`WHATSAPP_DISPATCH_BATCH`, `WHATSAPP_DISPATCH_CONCURRENCY`) plus a circuit breaker that pauses dispatch for all messages after an auth error (token expired) or after repeated rate-limit errors.
- Webhook processing is also outbox-style (ADR-005), drained by the same pump.

**Consequences.** Zero new infrastructure; crash-safe; observable in the DB. Latency is bounded by the poll interval (default 2 s; the send API also triggers an immediate drain).

**Revisit (move to BullMQ + Redis) when** any of: sustained > ~20 msg/s, campaigns > ~200k recipients/day, or > 2 web instances contending on claims. The engine/dispatcher boundary (`enqueue` vs `deliver`) is designed so only the dispatcher changes.

---

## ADR-004 Idempotency end to end — Accepted

**Decision.**
1. **API → engine.** `POST /whatsapp/messages` requires an `Idempotency-Key` header (client generates a UUID per compose action). The message `_id` is derived deterministically: `wam_` + sha256(`sourceModule|actorScope|idempotencyKey`). Insert uses a real insert-if-absent (`whatsapp.atomic.js#insertIfAbsent`: Mongo `insertOne` + duplicate-key detection; file mode serialized). A repeat returns the original message (HTTP 200 instead of 201) — even if the payload differs, which is reported as `IDEMPOTENCY_KEY_REUSED` (409).
2. **Module callers** pass a business key (`camp:<id>:reminder:<date>`), so re-running a job cannot double-send.
3. **Engine → Meta.** The Cloud API has no idempotency key. So:
   - Retry only when the request certainly did not reach Meta or Meta said "not processed": connection refused/DNS errors, HTTP 429 and rate-limit codes (130429, 131056, 80007), 5xx/131016/1/2.
   - A **timeout after the request was sent** is *ambiguous* (Meta may have accepted it). The message moves to `ambiguous` and is **not** re-sent automatically. A late status webhook for it is still accepted. An operator can "retry" it explicitly (which creates a new attempt, audited).
4. **Webhooks** are deduplicated (ADR-005).

**Consequences.** At-most-once delivery from TYLO's side for ambiguous cases; at-least-once is never silently traded for duplicates to patients/HCWs.

---

## ADR-005 Webhook: one endpoint, verify → persist → ack → process — Accepted

**Context.** A Meta app has one callback URL. The existing camp-ingest webhook lives at `/api/v1/ingest/whatsapp/webhook` and treats every inbound text as a camp request (audit D5).

**Decision.**
- Canonical endpoint: `GET|POST /api/v1/whatsapp/webhook` (public route file `whatsappWebhook.routes.js`, allowlisted in the RBAC matrix test).
- `GET`: `hub.mode=subscribe` + constant-time compare of `hub.verify_token`.
- `POST`:
  1. Verify `X-Hub-Signature-256` = HMAC-SHA256(app secret, **raw body bytes**) with `timingSafeEqual`. The global JSON parser now captures `req.rawBody` for webhook paths (fixes audit D1 for the legacy route too). Missing secret ⇒ reject (fail closed) unless `WHATSAPP_WEBHOOK_ALLOW_UNSIGNED=true` and not production.
  2. Persist the raw event in `whatsapp_webhook_events` with `_id = sha256(rawBody)` (insert-if-absent ⇒ exact replays are dropped) and status `received`.
  3. Respond `200` immediately (Meta needs a fast 2xx; body ≤ 1 MB).
  4. Process asynchronously (`setImmediate` + the pump picks up anything left `received`/`failed` for crash recovery, max 8 attempts with backoff, then `dead`).
- Per-item dedupe while processing:
  - inbound message: `_id = in_<sha256(wamid)>` insert-if-absent;
  - status: append to `whatsapp_message_events` with `_id = sha256(wamid|status|timestamp|errorCode)`; the message status only moves **forward** by rank (`accepted < sent < delivered < read`); `failed` can override `accepted/sent` only. Out-of-order and replayed statuses are therefore harmless.
  - status for a `wamid` not yet stored (webhook raced the send response): kept as an *orphan event* and reconciled when the dispatcher records the `wamid`.
- Routing by `metadata.phone_number_id`: inbound for the WhatsApp Centre number goes to the inbox; inbound for `WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID` (if configured) is forwarded to the existing camp-ingest service. Recommendation: two numbers in one WABA (bot vs. team inbox).
- The legacy route stays mounted (no breaking change) until Meta's callback URL is switched.

---

## ADR-006 Data model and indexes — Accepted (Phase 1 collections), Proposed (later)

Phase 1 collections (all `defineCollection`, both backends):

| Collection | Purpose | Key / indexes (Mongo) |
|---|---|---|
| `whatsapp_settings` | single doc `_id='default'`: kill switch, default country, retention days, limits | — |
| `whatsapp_contacts` | one WhatsApp identity per phone: `phoneE164`, `phoneHash`, `contactId`, opt-out, consent snapshot, `lastInboundAt`, erasure | `_id = wac_<hash>`; `uniq_phoneHash`, `contactId` |
| `whatsapp_consent_events` | append-only consent/opt-out ledger (who, what purpose, source, evidence) | `waContactId+at` |
| `whatsapp_conversations` | one thread per WhatsApp contact per business number; `serviceWindowExpiresAt`, unread count, last message, assignee (Phase 3) | `_id = wcv_<hash(phoneNumberId|waContactId)>`; `lastMessageAt` |
| `whatsapp_messages` | inbound + outbound messages = outbox | `uniq_wamid` (partial: wamid string), `conversationId+createdAt`, `status+nextAttemptAt` (dispatcher), `sourceModule+sourceRef` |
| `whatsapp_message_events` | append-only status history + orphan status events | `wamid+at` |
| `whatsapp_webhook_events` | raw webhook inbox | `status+nextAttemptAt` |
| `whatsapp_templates` | cached Meta templates | `uniq_name_language` |

Proposed for later phases: `whatsapp_audiences`, `whatsapp_imports`, `whatsapp_campaigns`, `whatsapp_campaign_recipients` (recipient snapshot, one row per recipient = per-recipient outbox link), `whatsapp_automations`, `whatsapp_cost_ledger`, `whatsapp_budgets`.

Index specs live in `whatsapp/whatsapp.indexes.js` (pure data, no imports) and are appended to `ensureListIndexes`, so boot fails loudly in production if a unique index cannot be built. Message-scale collections are added to `NEVER_CACHE_COLLECTIONS`.

---

## ADR-007 Privacy by design (DPDP Act 2023) — Accepted (baseline), Proposed (full)

| Principle | Design |
|---|---|
| Purpose limitation | Every outbound message has a `purpose` ∈ `service` (reply in window), `transactional`, `marketing`, `authentication`, plus `sourceModule/sourceRef`. Purpose is checked against consent. |
| Consent / legitimate use | `transactional` to Contact Directory people (HCWs, vendors, clients who gave the number for the engagement) = legitimate use. `transactional` to **external** numbers requires `whatsapp:send-external` **and** a consent attestation at send time (basis + evidence note) recorded in the ledger. `marketing` always requires a recorded opt-in for marketing. |
| Withdrawal | Inbound `STOP`/`UNSUBSCRIBE`/`OPT OUT` (configurable list, Hindi variants included) and Meta error 131050 record an opt-out; business-initiated messages are then blocked. `START` re-subscribes. Replies inside a user-opened service window are still allowed. |
| Data minimisation | Only name + phone are read from the Contact Directory; KYC fields never leave `contacts`. |
| Masking | APIs return masked numbers (`+91 98•••••210`) unless the caller has `whatsapp:pii`. Revealing a full number is an audited action. |
| Single copy of the number | Only `whatsapp_contacts` holds the full number. Message rows store `phoneMasked`; the transient `providerPayload.to` is dropped once Meta accepts (or on a permanent failure). Raw webhook bodies are kept for replay and fall under the Phase 2 retention job. |
| Pseudonymous lookup | `phoneHash` = HMAC-SHA256(`WHATSAPP_PII_PEPPER`, E.164) for joins and suppression; survives erasure. |
| Retention | Message bodies older than `retentionDays` (default 180) are deleted by the upkeep job (`engine/upkeep.js`); metadata (status, cost) is kept for billing/audit. |
| Erasure | Erasure request ⇒ redact bodies/media, null the phone, keep `phoneHash` tombstone + opt-out so the person is never messaged again (Phase 4 workflow; data model ready in Phase 1: `erasedAt`). |
| Accountability | Every send, block, consent change, reveal, settings change → `audit_logs` (module `whatsapp`). |
| Security | Secrets only in env; webhook signature fail-closed; no PII in URLs or logs (phones are masked in log lines). |

---

## ADR-008 Permissions and maker-checker — Accepted (Phase 1 keys), Proposed (campaign flow)

New permission keys (added to `PERMISSIONS`, the Control Center catalog module `whatsapp` "WhatsApp Centre", and client tiers):

| Key | Grants |
|---|---|
| `whatsapp:read` | View conversations, messages, templates (numbers masked) |
| `whatsapp:send` | Individual messages to Contact Directory people and replies in the inbox |
| `whatsapp:send-external` | Individual messages to numbers not in the directory (with consent attestation) |
| `whatsapp:campaign:request` | Create/edit/submit campaigns (maker) — Phase 2 |
| `whatsapp:campaign:approve` | Approve/reject campaigns (checker) — Phase 2 |
| `whatsapp:manage` | Settings, kill switch, template sync, opt-out management, retry ambiguous messages |
| `whatsapp:pii` | See full phone numbers, export |

These keys say what someone may do; which conversations they may do it in follows the camps (`conversationAccess.js`):

- Super Admin: every conversation.
- Everyone else, Admins included: Health Care Workers (camp in the last 30 days or coming) and clients of programs assigned to them or to anyone reporting to them, at any level. A person in two teams' programs is seen by both, with the whole conversation.
- A number in no assigned program (unknown, a colleague): Super Admin, plus the colleague who wrote to it and the managers above.

The dashboard counts, search, media and new messages follow the same rule, and only people who may open a conversation are alerted about it.

Maker-checker (Phase 2): server enforces `approverId ≠ createdBy` and `approverId ≠ lastEditedBy`; any edit after approval resets to `draft`; approval binds to a content hash of (template, variables mapping, audience snapshot id, schedule). Admin `*` cannot self-approve either.

---

## ADR-009 Realtime: HTTP polling — Accepted

No Socket.IO in the stack; chat and notifications already poll. The inbox polls `GET /whatsapp/conversations?updatedSince=` and the open thread polls messages (5 s visible / paused hidden tab). Revisit with SSE when the team inbox has > ~30 concurrent agents.

---

## ADR-010 Cost tracking and budget control — Accepted (capture), Proposed (budgets)

Meta bills per delivered template message by category (marketing / utility / authentication) and recipient country; service replies and utility templates inside an open service window are free. Phase 1 stores the `pricing` object from status webhooks (`billable`, `category`, `pricing_model`, `type`) on the message. Phase 3 adds a rate card (`whatsapp_settings.rateCard`, INR per category per country prefix), a cost ledger, monthly and per-campaign budgets with hard stops checked by the engine before enqueue, and campaign cost estimates before approval.

---

## ADR-011 Throughput and Meta limits — Proposed (Phase 2)

Respect per-number throughput (default 80 msg/s) and the business-initiated messaging tier (unique users per rolling 24 h). Campaign dispatch uses a per-number token bucket and a daily tier guard read from settings; `131056` (pair rate) and `130429` back off exponentially with jitter.

---

## ADR-012 Templates and the 24-hour service window — Accepted

- Templates are synced from the WABA (`GET /{waba-id}/message_templates`) into `whatsapp_templates`; only `APPROVED` templates can be sent; the engine checks the number of body parameters against the template before enqueue (prevents error 132000 at Meta).
- Free-form messages (`text` now; media/interactive in Phase 3) are allowed only while `conversation.serviceWindowExpiresAt > now` (24 h after the last inbound message). Otherwise the engine blocks with `SERVICE_WINDOW_CLOSED` and the UI offers templates.
- Template creation/editing stays in Meta Business Manager in Phase 1 (approval is Meta's), Phase 3 may add submission from TYLO.

---

## ADR-013 Media — Proposed (Phase 3)

Inbound media: webhook stores the media id; a job downloads it (`GET /{media-id}` → URL → download with token), validates type/size with the existing upload safety checks and stores it through `writeUploadBuffer` (R2 when enabled) under `whatsapp/<yyyy>/<mm>/`. Outbound media: upload to Meta `/{phone-number-id}/media` (returns id, valid 30 days) rather than exposing public links.

---

## ADR-014 Event-driven automation — Proposed (Phase 3)

Modules emit domain events through a tiny in-process event bus (`whatsapp/automation/events.js#emitDomainEvent(type, payload)`), persisted as `whatsapp_automation_runs` with deterministic ids (`<rule>|<event id>`), so automations are idempotent and replayable. Rules map event → template + variable bindings + audience resolver + purpose. All sends still go through the engine (ADR-001).
