# Phase 3 report — Devices, realtime and push

```text
PHASE: 3 — Devices, Realtime and Push
STATUS: Partial — the server side is built and verified locally (2026-11-28). Four things cannot be
        done from this machine: a real phone showing its server-assigned ID and presence (the app is
        still on mock data and `RemoteAccessApp/` was not touched), a backgrounded phone receiving a
        real push (no Firebase project, no service account, no phone), the two-phone removal check,
        and the CI run of this branch (not pushed yet).
GATE: Not passed yet — 1 of 6 items passed, 5 are waiting on you or on a push (table below).
```

Branch `server/phase-3-devices-realtime-push`, **stacked on** `server/phase-2-accounts-auth` (PR #5, CI green, not merged). Nothing of Phase 3 was pushed: opening its PR stacked on #5, and retargeting it to `main` once #5 merges, is for you to say (the plan asked me to ask first).

## Gate checklist (brief §6)

| Gate item                                                              | State                   | Evidence / what is missing                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A real phone registers, shows its server-assigned ID and online status | ◐ **Server side**       | `scripts/smoke-devices.mjs` passes against the rebuilt compose stack (real containers, a real WebSocket): register, 9-digit ID, list, rename, ticket, connect, ping, online. The app has not been run against it: its screens still use mock data (M4 wiring is yours; the checklist is `docs/DECISIONS.md` §F "What the app has to do").                                                  |
| A backgrounded phone receives the dev test push                        | ☐ **Not done**          | Needs a Firebase project, its service account in `FCM_SERVICE_ACCOUNT_JSON`, the app's FCM setup and a phone (checklist in `docs/RUNBOOKS.md`). Proven so far: the dev endpoint, the queue, the worker and the exact message handed to `firebase-admin` (mocked). The real FCM call has never run; the first real token may need a small tweak (same caveat as Play Integrity in Phase 2). |
| Removing a device from another phone disconnects it within seconds     | ◐ **Two instances**     | `device-removal.integration.spec.ts`: removed from a second device, sockets on **two realtime instances** are closed in under 2 s; the live stack closed it in **18 ms**. A manual check with two phones needs the phones.                                                                                                                                                                 |
| All §5 tests pass in CI                                                | ◐ **Local only**        | All pass locally (numbers below). The branch is not pushed, so CI has not run it. Phase 2's CI run on PR #5 passed.                                                                                                                                                                                                                                                                        |
| OpenAPI + AsyncAPI updated; app team notified                          | ◐ **Updated, not sent** | `contracts/openapi.yaml` 0.3.0 and `contracts/asyncapi.yaml` 0.2.0 and the regenerated types are committed; `contracts:check` passes. The hand-over text is `docs/DECISIONS.md` §F. Notification = the PR once pushed.                                                                                                                                                                     |
| Phase report submitted                                                 | ☑ **Passed**            | This document.                                                                                                                                                                                                                                                                                                                                                                             |

## Required tests (brief §5)

| Required test                                                       | Where                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register: 9-10 digit unique `publicId`; bound pair; old family dead | `devices.integration.spec.ts` (+ `did` and `fid` claims, rotation keeps the binding, same expiry, 12 parallel registrations all distinct, forced collisions retry, ids that keep colliding fail closed and change nothing)                                                      |
| Another user's device is `404` for GET/PATCH/DELETE/push-token      | `devices.integration.spec.ts`: a table-driven **authorization matrix** (no token, garbage, a stranger bound and unbound, a removed device) over every route; an unknown id looks exactly like someone else's                                                                    |
| Ticket works once; second use rejected; expired; revoked device     | `realtime-handshake.integration.spec.ts` (TTL asserted at most 30, then expired; two handshakes racing: exactly one opens; removed device, suspended user and deleted account all refused)                                                                                      |
| Handshake with `?token=` rejected                                   | `realtime-handshake.integration.spec.ts` (also `access_token` and `ticket`; refused at the HTTP upgrade before the ticket is looked at; long-polling refused)                                                                                                                   |
| Presence across **two realtime instances**                          | `realtime-presence.integration.spec.ts`: two real instances on one Redis and one Postgres; an event crosses instances; a device with sockets on both is offline only after the last; a crashed instance's stale members are ignored; a flushed Redis is healed by the heartbeat |
| Removal disconnects within 2 s and blocks refresh                   | `device-removal.integration.spec.ts` (+ logout, refresh-token reuse and account deletion also disconnect; another device stays connected)                                                                                                                                       |
| Invalid FCM token clears `fcmToken`; payload has no PII (keys)      | `push.integration.spec.ts` (real queue and worker, fake client), `push-client.spec.ts` (mocked `firebase-admin`: exact message, error mapping), `push-payload.spec.ts`, `push-processor.spec.ts`                                                                                |
| Socket flood disconnects the client                                 | `realtime-handshake.integration.spec.ts` (+ `socket-limits.spec.ts` with a fake clock)                                                                                                                                                                                          |

Added beyond the brief: devices and realtime with **Redis actually stopped** (`devices-fail-closed.integration.spec.ts`), a Phase 3 **leak test** at trace level (`test/security/device-leak.integration.spec.ts`), the database constraints (`ready.integration.spec.ts`), the emitter wrapper (`realtime-service.spec.ts`), the dev route's production lock (`dev-push.spec.ts`).

**Mutation-checked** (I broke the code on purpose and confirmed a test fails, then restored it):

| Mutation                                                | Result                                                                                   |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Remove the per-user lock of the 10-device limit         | the concurrency test fails in round 0 (it survived my first, too gentle, version: fixed) |
| Drop the AuthGuard's device check                       | the "dead at once" test fails                                                            |
| Drop the removed-device check from refresh              | the "never revoked" test fails                                                           |
| Removal without the per-family locks                    | the race test fails in round 1, three runs out of three                                  |
| `GET` instead of `GETDEL` for the ticket                | "a ticket works exactly once" fails                                                      |
| Do not refuse credentials in the URL                    | all three URL tests fail                                                                 |
| No status check at the heartbeat                        | both heartbeat tests fail (they passed before: see "Found on the way", item 5)           |
| No status check after joining the rooms                 | the "being set up" test fails                                                            |
| Every disconnect counts as the last socket              | the two-instance presence test fails                                                     |
| Leave the adapter's `publish` unhandled                 | vitest reports an unhandled rejection (that is what would end the process)               |
| Clear a push token without comparing it                 | the "replaced meanwhile" test and the unit test fail                                     |
| Do not clear an invalid push token                      | the "is cleared" test fails                                                              |
| Log a raw ticket / a push token under an unredacted key | the leak test fails and names it                                                         |

## Results

| Command                                                            | Result                                                                                                                                              |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck` / `lint` / `format:check`                      | pass                                                                                                                                                |
| `npm run contracts:check`                                          | pass (types regenerate identically)                                                                                                                 |
| `npm test` (unit, no Docker)                                       | **435 / 435** (20 files; 348 at the end of Phase 2)                                                                                                 |
| `npm run test:integration` (build, Testcontainers, real processes) | **299 / 299** (17 files, about 4.5 minutes; 141 at the end of Phase 2)                                                                              |
| `docker compose up -d --build`, then both smoke scripts            | 5 services up, migration applied to the existing database; `smoke-auth` all steps; `smoke-devices` 27 PASS, 1 SKIP (push is not configured), 0 FAIL |
| `npm audit --audit-level=high` / `--omit=dev`                      | exit 0 / **0 vulnerabilities** in what ships (the 8 moderate ones are the dev-only Testcontainers chain)                                            |
| gitleaks 8.30.1 (pinned image), full history                       | 25 commits, **no leaks**                                                                                                                            |
| Container logs after the smoke runs                                | no token, ticket, push token, email or Bearer value; audit lines carry ids only                                                                     |

## IMPLEMENTED

- **Data:** a `devices` table (random 9-digit `public_id` with a CHECK constraint, a UNIQUE push token, soft removal) and a real foreign key from `refresh_tokens.device_id`.
- **Endpoints** (all in `openapi.yaml`, `x-status: implemented`): `POST /api/devices/register`, `GET /api/devices`, `PATCH` and `DELETE /api/devices/{id}`, `PUT /api/devices/{id}/push-token`, `POST /api/realtime/ticket`, and the dev-only `POST /api/dev/push-test`.
- **Realtime** (`asyncapi.yaml`, `ping` and `device:presence` implemented): a Socket.IO server inside the realtime process (websocket only, 64 KB buffer, Redis adapter), single-use tickets, presence that is correct across instances, heartbeats that re-check the device, per-socket limits, forced disconnects from the API and the worker.
- **Push:** a BullMQ queue and worker, an FCM client behind an interface (mocked in every test), closed payloads, compare-and-clear of dead tokens.
- **What changed in Phase 2 code:** access tokens carry `fid`; refresh refuses a removed device; logout clears the device's push token; account deletion removes the devices; the Play Integrity hash takes a binding (email, or the user id for devices).

## Found on the way (differences from the brief, each with evidence)

1. **The brief cannot say which refresh family to rotate.** An access token did not record its family. Access tokens now carry `fid`; registration ends exactly that family under the family lock.
2. **A removed device kept working.** Its access token would have lived 15 minutes, and a refresh racing the removal could insert its successor token after the revocation and leave one live (the Phase 2 race again, reproduced with the locks removed). The guard, refresh and the gateway now check the device, and removal takes the family locks.
3. **A Redis outage would have killed both the API and the realtime process.** `@socket.io/redis-emitter` and `@socket.io/redis-adapter` publish without handling the result, so a rejected publish is an unhandled rejection, which ends a Node process. Both are wrapped; the test shows vitest reporting the rejection when the safeguard is removed.
4. **Registration needs a nonce.** Phase 2 chose Play Integrity Standard requests, which carry the nonce in the body, so `RegisterDeviceRequest` gained `integrityNonce` (the brief and the draft contract had only the token). The hash is bound to the user id; a test vector is published.
5. **My first heartbeat tests passed for the wrong reason, and my first limit test was too gentle.** Mutation checking showed the heartbeat tests were caught by the connect-time check (the server had not finished setting the socket up when the test revoked the device), and that removing the per-user lock did not fail the 10-device test (a 4-way race with a tiny window). Both tests were rewritten (wait for the server's setup; five contenders over eight rounds) and the mutations now fail them.
6. **A client's `connect` arrives before the server finishes setting the socket up.** Presence and `lastSeenAt` are written a few milliseconds later, so a test (or an app) that reads the device list the instant it connects can still see `offline`. The server answers a `ping` only after setup, so tests wait for an acknowledged ping.
7. **`ping` is not a reserved Socket.IO event** (checked against the installed server and client): DECISIONS A6 is closed, the name stays.
8. **`@firebase/util` has an install script**; it is denied in `allowScripts` like the others (nothing needs it).
9. **One full integration run failed 9 tests on the very first requests of a spec ("nonce failed: 503"), and the next run passed.** The cause (inferred from the 503, not reproduced on demand): the application's Redis client connects in the background and fails fast while it has no connection (rule 9), so a test that fired its first request the instant the app was up could land in that window on a busy machine. That is the server behaving as designed (production answers the window with `/ready`); the harness now waits until the client is `ready` (`waitForRedisReady`, also for the realtime instances). The full suite then passed, and the spec that failed passed three more times in a row. If it ever recurs, this is the first place to look.
10. **An older test asserted the exact list of tables**; it now lists `devices`, and a new test proves the database itself refuses a malformed public ID, a repeated one, a shared push token and a refresh token for a device that does not exist.

## FILES CREATED / MODIFIED

All under `Server/`. **No file in `RemoteAccessApp/` was touched.** The untracked `MobileDesk_Server_Phase_Briefs (1)/` folder at the repository root is byte-identical to `docs/briefs/` and was left alone.

- Contracts: `contracts/openapi.yaml` (0.3.0), `contracts/asyncapi.yaml` (0.2.0), `src/generated/openapi.ts`
- Data: `prisma/schema.prisma`, `prisma/migrations/20261128120000_devices/migration.sql`
- Config and plumbing: `src/common/config/config.schema.ts`, `src/common/errors/{codes,app.exception}.ts`, `src/common/logger.ts`, `src/common/guards/actor.ts`, `src/common/rate-limit/rate-limit.service.ts`, `src/common/database/unique-violation.ts`, `src/common/validation/text.ts`, `src/app.module.ts`, `src/realtime.module.ts`, `src/worker.module.ts`, `.env.example`, `infra/docker-compose.yml`
- Modules: `src/modules/devices/*` (8 files), `src/modules/realtime/*` (presence, tickets, gateway: 13 new files, plus the rewritten `realtime.service.ts`), `src/modules/push/*` (9), `src/modules/dev/*` (3), `src/modules/users/user-status.module.ts`, and edits to `auth/*`, `integrity/*`, `audit/*`
- Scripts: `scripts/smoke-devices.mjs`
- Tests: 6 new unit spec files, 6 new integration spec files, `test/security/device-leak.integration.spec.ts`, `test/integration/helpers/realtime.ts`, and edits to the client and stack helpers, `config`, `contracts`, `access-token`, `integrity-verdict`, `ready`, `startup` and `auth` specs
- Docs: `README.md`, `CLAUDE.md`, `docs/{ARCHITECTURE,RUNBOOKS,DECISIONS}.md`, an addendum to the Phase 2 report, this report

## DEPENDENCIES ADDED

Versions from `npm view` on 2026-11-28 and read back from the lockfile.

- `socket.io@4.8.4` — the realtime server
- `@socket.io/redis-adapter@8.3.0` — joins several realtime instances through Redis (rooms, events, forced disconnects)
- `@socket.io/redis-emitter@5.1.0` — lets the API and the worker close sockets without holding any
- `firebase-admin@14.5.1` — sends FCM data messages (modular imports `firebase-admin/app` and `/messaging` only)
- `socket.io-client@4.8.4` — dev only, the test client

94 new packages entered the lockfile (817 to 911), most of them `firebase-admin`'s Google libraries. No install script is allowed to run; `@firebase/util` joined the denied list. `npm audit --omit=dev`: 0 vulnerabilities.

## CONTRACT CHANGES

- `openapi.yaml` 0.2.0 → **0.3.0**: seven operations `planned` → `implemented`; `RegisterDeviceRequest` gains the required `integrityNonce` and points to the shared `IntegrityToken` (now with a `device_register` recipe and a third test vector); `FcmToken` is a shared schema (16-4096 characters of the FCM alphabet); `publicId` is 9 digits; `DeviceStatus` gains `unknown`; two error codes, `device_not_registered` (403) and `device_limit_reached` (409); `403`, `409`, `429` and `503` documented where they apply.
- `asyncapi.yaml` 0.1.0-draft → **0.2.0**: `ping` and `device:presence` implemented; the handshake errors (`unauthorized`, `unavailable`), the reconnect rules, the heartbeat, "tokens expire but an open socket does not close", "presence events are hints", the 64 KB message limit.
- **App team: not yet notified.** `docs/DECISIONS.md` §F lists what the app has to do for M4 (register once with the unbound token, replace both tokens, a new ticket for every connect, ping every 20 s, refetch the list after every reconnect, `DELETE` the current device on sign-out, the push token, the new `unknown` status).

## MIGRATIONS

`20261128120000_devices` — creates the `devices` table with three indexes (`public_id` unique, `fcm_token` unique, `user_id`), a foreign key from `devices.user_id` and one from `refresh_tokens.device_id` (both `ON DELETE CASCADE`, for the Phase 6 hard delete), an index on `refresh_tokens.device_id`, and the hand-written CHECK `devices_public_id_shape` (`^[1-9][0-9]{8,9}$`). Reversible by dropping the two foreign keys, the table and the extra index (no device data exists anywhere yet). Generated offline with `prisma migrate diff`; applied to a real Postgres by every integration test, and to the existing compose database by the `migrate` service.

## COMMANDS EXECUTED

`gh pr create` and `git push` for the **Phase 2** branch (approved), `npm install --ignore-scripts` (five packages), `npm run typecheck | lint | format:check | contracts:types | contracts:check | build | test | test:integration`, `npx prisma migrate diff | generate | validate`, `docker compose --env-file .env -f infra/docker-compose.yml up -d --build | ps` (with `POSTGRES_HOST_PORT=55432`), `node scripts/smoke-auth.mjs`, `node scripts/smoke-devices.mjs`, `docker logs` plus greps for secrets, `npm audit`, gitleaks via its pinned image. Mutation experiments edited source files and restored them from copies each time (`git diff` was checked afterwards). The containers of another project on this machine (`lab-portal-offline-*`) were not touched.

## SECURITY IMPACT

- **New secrets (name only, where stored):** `FCM_SERVICE_ACCOUNT_JSON` (the Firebase service account). Today: an environment variable, the local `.env` (gitignored, empty). Production: the secrets manager (Phase 6), and the config **refuses to start** without it when `NODE_ENV=production`. It is in `SENSITIVE_KEYS`.
- **New endpoints / events and their protection:**
  - all behind the global guard (a valid access token, and for a device-bound one, a device that was not removed): `POST /api/devices/register` (10/h per user; a valid integrity verdict bound to the user; the sign-in must be live and unbound), `GET /api/devices`, `PATCH` and `DELETE /api/devices/{id}` (owner only, `404` for anything else), `PUT /api/devices/{id}/push-token` (the device itself only), `POST /api/realtime/ticket` (device-bound token, 20/min per device), `POST /api/dev/push-test` (not imported in production and `404` there even if it were; 10/min per device);
  - the socket: a single-use 30 s ticket, no credential in the URL, websocket only, 64 KB buffer, 50 events per 10 s, 20 unknown events per minute; `ping` is the only inbound event; the realtime port serves nothing else but `/health` and `/ready` (tested).
- **New stored data:**
  - `devices`: name, model, platform, public ID, **push token (plaintext: it is needed to send, it is unique, and it is cleared on removal, logout and account deletion)**, last seen, removal time. Kept until the Phase 6 hard delete of the account.
  - Redis, all with a TTL: tickets (30 s, keyed by a hash), presence (60 s), per-socket records (60 s), device status cache (60 s), the three new rate-limit counters, and the BullMQ `push` queue (finished jobs 1 h, failed 24 h; ids and the closed payload only, never the push token).
  - Audit events (log lines, ids only): `device_registered`, `device_removed`, `realtime_flood_disconnect`.
- **Logging reviewed for leaks: yes.** `test/security/device-leak.integration.spec.ts` runs the whole device and realtime lifecycle at trace level (API, a realtime instance and the push worker on one capturing logger) and finds none of 13 secrets (tickets, two push tokens, a credential smuggled in the URL, device tokens, the Firebase key, the integrity token) in logs, responses, Postgres or any kind of Redis value (strings, hashes, sorted sets, lists, sets). The container logs of the smoke runs were scanned too. A second mutation proves the test bites.
- **Rate limits added:** device registration 10/h per user, realtime ticket 20/min per device, dev push 10/min per device; plus the per-socket limits. Fail closed: when Redis cannot count, the action is denied with a retryable 503.
- **Known limits of the design (not bugs):**
  - A removed device's socket normally closes within a second; if the publish is lost it closes at its next heartbeat, so **up to about 80 s**. Sockets are **not** closed when the 15-minute access token expires (decision F6; app plan §12 and §17.4 say otherwise and need a wording change).
  - The unbound access token from before a registration stays valid for the rest of its 15 minutes for endpoints that do not look at the family; it cannot register again.
  - Presence events are hints; the source of truth is `GET /api/devices`.
  - Presence needs a single Redis node (or cluster mode disabled).

## OPEN QUESTIONS / BLOCKERS

1. **Not verified, needs you:** a real push. Needs a Firebase project and its service account, the app's FCM setup, and a phone (checklist in `docs/RUNBOOKS.md`). The server hands `firebase-admin` exactly `{ token, data, android: { priority: 'high', ttl: 60000 } }` (unit-tested against a mock) and reads Google's documented error codes; anything unexpected is treated as transient (retried, then dropped), which is safe but could hide a systematic problem until the first real token.
2. **Decision F6, sockets stay open past token expiry.** It follows the brief and keeps presence stable, and it changes the wording of the app plan (§12, §17.4). Say if you want the stricter behaviour.
3. **Device re-attach (open item in `docs/DECISIONS.md` §F).** A re-login on the same phone gives it a new public ID and leaves the old row offline. Decide before Phase 4's connect-by-ID; the proposal is additive.
4. **CI has not run on this branch.** Push when you are ready: open the PR stacked on #5 (base `server/phase-2-accounts-auth`) and retarget it to `main` after #5 merges. I did not push because the plan asked me to ask first.
5. **App wiring (M4).** `DECISIONS.md` §F "What the app has to do" is the checklist. I did not touch `RemoteAccessApp/`.
6. **Not measured:** many concurrent sockets and a multi-instance deployment behind a real load balancer (two in-process instances were tested; the 1,000-socket load test is Phase 6), the WebSocket idle timeout of the load balancer (must be at least 60 s).
7. **Phase 2 items still open** (see its report and addendum): the app's real login and a real Play Integrity verdict. Device registration reuses the same integrity path, so the same Play Console setup unblocks both.
8. **Redis in production** must run with `maxmemory-policy noeviction` (two BullMQ queues now), as a single node or with cluster mode disabled.

## NEXT PHASE

Phase 4 (sessions, consent, abuse limits, audit) once this gate is accepted. It builds on three things from this phase: the `devices` table and `publicId` lookup (`404 device_not_found`), `PresenceService` (the `device_offline` check and the stale-session sweeper), and the push queue (`PushService.sendDataMessage` with `{ type: 'session_request', sessionId }`, already allowed by the payload list). `RealtimeService` will gain `emitToDevice`/`emitToUser` there, the only emitter. Decide the device re-attach question first.
