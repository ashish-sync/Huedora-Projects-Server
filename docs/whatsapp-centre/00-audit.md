# WhatsApp Centre — Codebase Audit (Phase 0)

Audit date: 2026-12-13. Branch audited: `feature/qa-changes` @ server `0cda89c`, client `7a49a6f`.
Scope: everything the WhatsApp Centre has to build on or must not break.

## 1. Overall architecture

| Area | Finding | Consequence for WhatsApp Centre |
|---|---|---|
| Shape | Modular monolith. One Express 4 app (`src/app.js`), ~40 feature modules under `src/modules/*`, each with `*.routes.js`, `*.service.js`, `*.model.js`. Optional `src/worker.js` (heavy jobs + media queue). Deployed on Render (512 MB instances, `--max-old-space-size=384`). | New module `src/modules/whatsapp` inside the monolith. No new service, no new process type required. Memory budget is tight: no in-memory fan-out of large recipient lists. |
| Runtime | Node 22, ESM, `fetch` built in. | Meta Graph API can be called with `fetch`; no SDK dependency. |
| Front end | React 19 + Vite + react-router 7, lazy routes in `src/app/App.jsx`, module tiles in `src/shared/navModules.jsx`, admin links in `src/app/AppSidebar.jsx`, UI kit in `src/components/ui/*`, vitest + Testing Library. | New lazy feature `src/features/whatsapp`. Reuse `PageShell`, `Button`, `ModalShell`, `FeedbackAlerts`, `ConfirmDialog`. |

## 2. Authentication, RBAC, permissions

- JWT bearer (`middleware/auth.js`), 30 s per-user auth cache, `tokenVersion` revocation.
- Permissions = union of role permissions and per-user grants (`users/userAccess.js`). `*` = Admin. Separate "System Role Super Admin" concept (`requireSuperAdmin`).
- Permission keys are declared in `config/constants.js` (`PERMISSIONS`) and exposed to the Control Center through `users/permission.catalog.js` (`MODULE_ACCESS_CATALOG` → `ALL_PERMISSION_KEYS`). **A key that is not in the catalog is silently stripped** by `normalizeGrantedPermissions`, so new keys must be added to the catalog, not only to constants.
- Client tier UI (`features/users/moduleAccessTiers.js`) only renders action ids it knows (`view`, `request`, `add/delete/upload`, `approve`, `verify`, `pay`, …). New action ids need a matching client tier or they are invisible in the Control Center.
- Static guard test `security/apiPermissionMatrix.test.js`: every `*.routes.js` with mutations must use `authenticate` + `requirePermission`, unless the file is in `PUBLIC_ROUTE_FILES`. A public webhook file must be added to that allowlist.
- Privilege-escalation guard already exists for granting permissions (`assertActorMayAssignAccess`).

## 3. Persistence (Mongo + JSON file store)

- Models are **not Mongoose schemas**. `store/filedb.js#defineCollection(name, defaults)` returns a Mongoose-like facade (`find/findOne/create/updateOne/findOneAndUpdate/aggregate`) over `store/persistence.js`, which has two backends:
  - `file`: JSON files under `DATA_DIR` (local dev only, `USE_MONGOOSE=false`).
  - `mongo`: native driver through the Mongoose connection (production, Atlas).
- **Every write is read-modify-write.** `upsertDocument` reads the existing doc, merges (`mergeDocumentFields`: blank values do not erase unless `clearKeys`), then `replaceOne`. `findOneAndUpdate`/`updateOne` are *not* atomic in either backend. `create()` with an existing `_id` silently merges instead of failing.
  → There is **no atomic insert-if-absent and no compare-and-set** in the shared layer. Idempotency and state machines need a small dedicated primitive (native `insertOne` / conditional `updateOne` in Mongo; serialized critical section in file mode).
- `_id` is caller-controllable → deterministic ids are the cheapest cross-backend uniqueness key.
- Indexes: `persistence.js#ensureListIndexes()` holds a static spec list, run at boot; failures are fatal in production unless `INDEX_ENSURE_STRICT=false`; `uniq_*` indexes supported via `mongoIndexOptions`.
- `NEVER_CACHE_COLLECTIONS` keeps large collections out of the process cache (OOM history). Message-scale collections must be added there.
- Counters (`nextCounter`) are process-local read-modify-write — unsafe across instances. Do not use them for message ids.
- `runAtomic` serializes through one global in-process lock; Mongo transactions only for the commit. Fine for low-volume admin writes, not for the message hot path.
- Known repo bug (out of scope): `config/mongoUri.js` rejects credential-less local Mongo URIs, so local dev runs on the file store. All WhatsApp code and tests must therefore work on **both** backends.

## 4. Queues, workers, realtime

- **No Redis, no BullMQ, no Socket.IO** in either `package.json`.
- Existing durable queues are persistence-backed polling pumps:
  - `jobs/heavyJobQueue.js` (`heavy_jobs`): no atomic claim (double-run risk with >1 instance).
  - `emailCenter.service.js` (`email_deliveries`): atomic claim via Mongo `findOneAndUpdate` + `claimToken`, retries with backoff, daily quota. **No lease expiry**: a crash between claim and save leaves a row claimed forever.
- Pumps are started in `index.js` after `listen` with `setInterval(...).unref()`; `worker.js` can also drain.
- Internal chat is HTTP-polled (`chat.routes.js` comment). Notifications use polling (`shared/notificationPoll.js`).

## 5. Files and media

- Multer → local disk → optional Cloudflare R2 (`storage/objectStore.js`, `persistUpload.js#writeUploadBuffer`), media pipeline (`storage/media/*`: sharp, image max bytes, cold storage), signed file URLs (`files/file.routes.js`).
- Reusable for inbound WhatsApp media (download from Graph → `writeUploadBuffer`) and outbound media (upload to Meta `/media` or public signed link).

## 6. Audit, notifications, email

- `utils/audit.js#writeAudit` — append-only `audit_logs`, never throws, sanitizes snapshots, module/source/severity catalog in `audit/activityLog.js` (needs a `whatsapp` module entry to show nicely in Activity Log).
- `notifications/notifyEvent.js` — in-app notifications with grouping, watchers, reporting managers.
- Email Centre (`emailCenter.*`) — templates, triggers, queue, quota. Good model for the WhatsApp settings/overview UX.

## 7. Existing WhatsApp / communications code

- `campOps/campOps.whatsapp.routes.js` mounted at `/api/v1/ingest/whatsapp` (public): Meta webhook verify + inbound **text** messages → `whatsappIngestService.processWhatsAppMessage` → parses every inbound text as a **camp creation request** and auto-replies.
- `campOps/communications/services/whatsappClient.js`: Graph `v21.0`, `sendWhatsAppText`, HMAC verify, env `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`.
- Client route `camp-one/communications/whatsapp` is only a redirect to the paste page (no UI).
- `User.whatsappPhone` field exists (maps senders to users).

### Defects found in the existing code

| # | Defect | Severity | Action |
|---|---|---|---|
| D1 | The router-level `express.json({ verify: captureRawBody })` never runs because the global `app.use(express.json())` already consumed the body. `req.rawBody` is always undefined, so the signature is computed over `JSON.stringify(req.body)`, which differs from Meta's bytes (Meta escapes `/` and non-ASCII as `\uXXXX`). Real signed webhooks with such characters fail verification. | High | Fixed in Phase 1: the global JSON parser captures the raw body for webhook paths. |
| D2 | `verifyWebhookSignature` **fails open** in any non-production env when `WHATSAPP_APP_SECRET` is unset. | Medium | New webhook fails closed; insecure mode only with explicit `WHATSAPP_WEBHOOK_ALLOW_UNSIGNED=true` outside production. Legacy left as is (documented). |
| D3 | Verify token compared with `===` (not constant-time). | Low | New webhook uses `timingSafeEqual`. |
| D4 | Webhook processes messages after `200` with no persistence and no dedupe: Meta retries (up to 7 days) or a crash mid-loop → duplicates or loss. | Medium | New webhook persists first, dedupes by event hash / `wamid`. |
| D5 | Every inbound text is treated as a camp request. If the same phone number is used for WhatsApp Centre, customer replies would create camps. | High (design) | ADR-005: route by `metadata.phone_number_id`; camp ingest only on its dedicated number. |
| D6 | Email queue claim has no lease expiry. | Low | WhatsApp outbox uses leases (ADR-003). Email Centre left unchanged. |

### Client-side risk

- `shared/api.js` retries **POST once** on transient network errors. Without an idempotency key, a "Send" click whose response was lost would send twice. → Every send carries an `Idempotency-Key`.

## 8. Contact Directory

- `contacts` collection: `contact` / `mobile` (10-digit Indian numbers, no country code), `email`, category, profession, plus KYC fields (PAN, Aadhaar, bank). The WhatsApp module must only read name + phone, never the KYC fields.
- Users: `whatsappPhone` (normalized `91XXXXXXXXXX`).

## 9. Summary of what is reused vs. new

Reused: Express app, auth/RBAC, permission catalog, persistence facade, index ensure, audit log, notifications, R2/media pipeline, polling pattern, xlsx/csv streaming import (Phase 2), UI kit.
New (small, justified): an atomic store helper for the WhatsApp collections, a provider abstraction (Meta + mock), a leased outbox dispatcher, a raw-body webhook. No new npm dependencies.
