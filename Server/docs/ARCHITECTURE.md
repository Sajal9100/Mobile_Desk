# Architecture (Phases 0, 2 and 3)

> Stub. The full "MobileDesk — Server Architecture & Build Plan" is a separate shared document that was **not available** when Phase 0 was built; this file records only what exists in the code today and the decisions taken while building it (Phase 0: foundation; Phase 2: accounts and authentication; Phase 3: devices, realtime and push). Reconcile the two when the document is provided.

## Processes

```text
            ┌────────────┐   ┌──────────────┐   ┌────────────┐
 app ──────▶│  api       │   │  realtime    │   │  worker    │
 (HTTPS)    │ main-api   │   │ main-realtime│   │ main-worker│
            └─────┬──────┘   └──────┬───────┘   └─────┬──────┘
                  └────────┬────────┴──────────────────┘
                     CoreModule: config · logger · Prisma · Redis · error filter
                           │                         │
                      PostgreSQL 16              Redis 7
```

One Docker image, three commands. Only the realtime process holds sockets; the API and worker reach them through Redis (`@socket.io/redis-emitter`, wrapped by `RealtimeService`).

## Request pipeline (HTTP processes)

1. Fastify generates the request id (`genReqId`): a well-formed incoming `x-request-id` is kept, anything else is replaced by a UUID. It is echoed on every response (`onSend` hook) and appears in every log line and error body.
2. Body limit 64 KB (`413 payload_too_large` above that).
3. Route handler. Inputs are validated with `ZodValidationPipe` and **strict** schemas (unknown keys → `400 validation_failed`).
4. Any exception reaches `AllExceptionsFilter`, which always answers `{ error: { code, message, requestId } }` with a fixed message per code. Unknown errors become `500 internal_error`; the stack is logged, never returned.

## Configuration

`process.env` → `loadConfigOrExit()` (zod) → `setRuntimeConfig()` → `ConfigService`. Invalid config ends the process with exit code 1 and a message that names variables and problem codes only. `.env` is read only outside production.

## Logging

pino, JSON, one instance per process. `SENSITIVE_KEYS` in `src/common/logger.ts` is the single source of truth for redaction; it is expanded to paths at nesting depth 0–3 because pino's `*` matches one level only. Request logs contain the method and the **path without the query string**. Health and readiness probes are not logged.

## Readiness

`GET /ready` runs `SELECT 1` and Redis `PING`, each with a 1 s timeout; either failing returns `503 service_unavailable` (the failing dependency is logged, not returned). Prisma connects lazily and Redis uses `enableOfflineQueue: false`, so a process starts and reports "not ready" while a dependency is down, and a Redis command issued during an outage rejects immediately instead of queueing (fail closed).

## Phase 0 decisions and deviations from the briefs

| Topic                     | Decision                                                    | Why                                                                                                                  |
| ------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Module system             | ESM (`"type": "module"`, NodeNext)                          | NestJS 12 is ESM-only.                                                                                               |
| TypeScript                | 6.0.3, not 7.x                                              | `typescript-eslint` supports `<6.1`; same version as the app.                                                        |
| Prisma                    | 7.10.1 (CLI, client, adapter)                               | npm `latest` for the CLI is an 8.0 release candidate.                                                                |
| Vitest transform          | Vitest 5 on Vite 8                                          | Handles decorator metadata natively; `unplugin-swc` is not needed.                                                   |
| Tests for HTTP            | `app.inject()` (Fastify) instead of Supertest               | No socket needed; same coverage.                                                                                     |
| Extra config var          | `BIND_HOST` (default `127.0.0.1`)                           | Containers need `0.0.0.0`; the safe default is loopback.                                                             |
| Extra error code          | `payload_too_large` (413)                                   | The brief's body limit needs a distinct, stable code.                                                                |
| `requestId` in error body | added to the standard shape                                 | Lets a user report an error that can be found in logs.                                                               |
| `effect` override         | `@prisma/config` → `effect@3.22.5`                          | Clears a high-severity ReDoS advisory (GHSA-7589-6fvf-x4pw) pinned by Prisma 7.10.1. Remove when Prisma ships a fix. |
| Install scripts           | denied via `allowScripts`; Docker/CI use `--ignore-scripts` | Supply-chain hardening; Prisma works without them.                                                                   |
| CI location               | repository root `.github/workflows/server-ci.yml`           | GitHub only reads workflows there.                                                                                   |
| Phase order               | Phase 1 (TURN) runs alongside Phase 0                       | The app's spike needs it and a NO-GO would change the architecture.                                                  |

## Accounts and authentication (Phase 2)

### Modules

| Module              | Owns                                                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `auth`              | register, login, refresh, logout, `DELETE /api/account`, the global `AuthGuard`, password hashing, access and refresh tokens |
| `users`             | `GET /api/me`, the cached "may this user act?" answer (`UserStatusService`)                                                  |
| `integrity`         | `GET /api/integrity/nonce`, the nonce store, the verdict rules and the Google client                                         |
| `audit`             | security events as structured log lines (`audit: true`); a persisted audit table comes later                                 |
| `realtime` bridge   | the hook the API uses to drop sockets (`disconnectUser`, `disconnectDevice`); a no-op until the gateway exists (Phase 3)     |
| `common/rate-limit` | the Redis fixed-window limiter, provided by `CoreModule` (global)                                                            |

Every route needs a valid access token unless it is marked `@Public()`. The guard is global and protected by default, so a new route cannot be forgotten. The worker process only runs the hourly refresh-token cleanup.

### Sign-in and token lifecycle

```text
app                                  api                                   redis / postgres
 |  GET /api/integrity/nonce  ------->|  rate limit 30/min/IP                SET integrity-nonce:{n} EX 300
 |  Play Integrity token with         |
 |  requestHash = H(action|nonce|email)
 |  POST /api/auth/login  ----------->|  limit: IP 30/15 min
 |                                    |  GETDEL nonce (single use) -> verdict (Google)
 |                                    |  limit: email 10/15 min (only requests that passed the verdict) -> argon2 verify
 |  <-- accessToken (15 min, EdDSA)   |  new refresh FAMILY, absolute expiry = now + 30 days
 |  <-- refreshToken (opaque)         |  only sha256(refreshToken) is stored
 |  POST /api/auth/refresh  --------->|  tx: advisory lock(family) + row lock; mark used; insert successor
 |  <-- new pair                      |  a token that was already used => revoke the WHOLE family
```

- **Access token:** EdDSA JWT with a `kid` header and the claims `sub`, `did` (device or null), `iss`, `aud`, `iat`, `exp`, `jti`. Verified with `algorithms: [EdDSA]` only. Several keys can be loaded at once; `JWT_ACTIVE_KID` signs.
- **Refresh token:** 32 random bytes; only the SHA-256 is stored. Rotation keeps the family's absolute expiry (refreshing never extends the 30 days). Reuse revokes the family, audits `refresh_reuse_detected` and calls the realtime hook.
- **Why an advisory lock as well as the row lock:** the row lock covers only the presented token. A reuse alarm that runs while the successor token is being refreshed can revoke the family just before the successor is inserted and leave one live token behind. This was reproduced: with the lock removed the race test fails in its first round. The per-family advisory lock orders the two.
- **The reuse branch returns instead of throwing inside the transaction.** A throw would roll the revocation back; the exception is raised after the commit.
- **Play Integrity (Standard requests):** `requestHash = base64url(SHA-256("<action>|<nonce>|<email>"))`. The nonce is consumed first and always, so replayed, expired and unknown nonces never reach Google. Checks: package name, hash, timestamp within 2 minutes, `PLAY_RECOGNIZED`, signing-certificate digest, `MEETS_DEVICE_INTEGRITY`. A bad verdict is `403 integrity_failed` with a generic message (the reasons go to the audit log); Google unreachable is `503 integrity_unavailable`.
- **Logout** revokes the family of the presented token and always answers 204. The access token itself cannot be revoked; it expires within 15 minutes.
- **Suspension** takes effect within 60 seconds (the status cache TTL). **Deletion** clears the cache entry, so it is immediate.

### Redis keys (every key has a TTL)

| Key                               | Purpose                                 | TTL                              |
| --------------------------------- | --------------------------------------- | -------------------------------- |
| `integrity-nonce:{nonce}`         | single-use Play Integrity nonce         | 5 min                            |
| `user-status:{userId}`            | `active` or `blocked` (guard cache)     | 60 s                             |
| `rl:login:ip:{ip}`                | counter, 30 per 15 min                  | 15 min                           |
| `rl:login:email:{sha256(email)}`  | counter, 10 per 15 min                  | 15 min                           |
| `rl:register:ip:{ip}`             | counter, 5 per hour                     | 1 h                              |
| `rl:refresh:family:{familyId}`    | counter, 30 per 15 min                  | 15 min                           |
| `rl:nonce:ip:{ip}`                | counter, 30 per minute                  | 1 min                            |
| `rl:account-delete:user:{userId}` | counter, 5 per 15 min (password oracle) | 15 min                           |
| `bull:maintenance:*`              | the cleanup job (worker)                | managed by BullMQ (no eviction!) |

A client is identified by `request.ip`: the socket address, or the forwarded one only when the immediate peer is a proxy listed in `TRUST_PROXY`. An IPv4-mapped IPv6 address counts as its IPv4 address, and an IPv6 client counts per /64.

### Fail closed

- **Redis down:** register, login, refresh, nonce and account deletion answer `503 service_unavailable` (the limiter cannot count). Logout still works. A signed-in request is still decided, from the database.
- **Postgres down:** everything that needs it answers `503`. The error filter maps connection errors to a retryable 503 instead of a 500: Prisma codes, socket codes, and the pg pool's plain `Connection terminated unexpectedly` (found by stopping a real Postgres under Prisma 7 with the pg adapter).

## Phase 2 decisions and deviations from the brief

| Topic                        | Decision                                                                                                                | Why                                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Play Integrity variant       | Standard requests; the nonce travels in the body as `integrityNonce`                                                    | docs/DECISIONS.md, section C                                                                                                                                                       |
| Failed verdict               | `403 integrity_failed` (new code) with a generic message                                                                | the brief only names `503 integrity_unavailable`; a distinct code lets the app say "unsupported device"                                                                            |
| Per-family advisory lock     | added to refresh and logout                                                                                             | the brief's row lock alone leaves a live token behind (reproduced)                                                                                                                 |
| Reuse branch                 | returns, then throws after the commit                                                                                   | the brief's snippet throws inside the transaction, which rolls the revocation back                                                                                                 |
| Per-email login limit        | counted AFTER the integrity check, not before                                                                           | counted before, anyone who knows an address locks that user out for 15 minutes with ten junk requests (reproduced); a password guess still needs a valid verdict and a fresh nonce |
| Refresh needs an active user | a suspended or deleted account cannot rotate                                                                            | otherwise a blocked account keeps a session alive                                                                                                                                  |
| Account deletion limit       | 5 attempts per 15 min per user                                                                                          | the endpoint checks a password, so a stolen access token would turn it into an oracle                                                                                              |
| Email of a deleted account   | stays reserved until the hard delete (Phase 6); re-registering gives `409 email_taken`                                  | the brief; revisit if abuse investigation does not need it                                                                                                                         |
| Suspended user signs in      | `403 forbidden`, only after the correct password; unknown, deleted and wrong password are one `401 invalid_credentials` | the brief is silent; avoids telling a guesser that the account exists                                                                                                              |
| Trusting a proxy             | `TRUST_PROXY`: off by default; a hop count or CIDRs; `true` and `/0` are refused                                        | a client-chosen address would defeat every per-IP limit                                                                                                                            |
| Certificate check            | at least one reported digest must be in the configured list                                                             | the brief: "contains the release signing cert digest"; several digests allow certificate rotation                                                                                  |
| IPv6 rate limiting           | per /64                                                                                                                 | one subscriber owns a whole /64 and could otherwise rotate addresses                                                                                                               |
| Audit trail                  | structured log lines with ids only                                                                                      | the brief defines no table; Phase 4 adds session events                                                                                                                            |
| Lower-cased email            | also enforced by a CHECK constraint                                                                                     | defence in depth; Prisma cannot model it, so it is written by hand in the migration                                                                                                |
| Worker connections           | BullMQ gets its own Redis connections (`maxRetriesPerRequest: null`); production Redis needs `noeviction`               | BullMQ requirements, recorded for Phase 6                                                                                                                                          |

## Devices, realtime and push (Phase 3)

### Modules

| Module                | Process                    | Owns                                                                                                         |
| --------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `devices`             | api                        | register, list, rename, remove, push token; `DeviceStatusService` (cached "may this device act?")            |
| `realtime` (tickets)  | api                        | `POST /api/realtime/ticket`; `TicketStore` (shared with the gateway); `RealtimeService` (forced disconnects) |
| `realtime` (gateway)  | realtime                   | the Socket.IO server: handshake, rooms, presence, heartbeat, per-socket limits                               |
| `realtime` (presence) | api, realtime              | `PresenceService`: the writer (gateway) and the reader (device list)                                         |
| `push`                | api (queue), worker (send) | `PushService` queues; `PushProcessor` and `PushWorker` send through `PushClient` (FCM, or disabled)          |
| `dev`                 | api, not in production     | `POST /api/dev/push-test`                                                                                    |

The realtime process has **no controllers** except `/health` and `/ready` (a test pins this): its port has no global AuthGuard, so a controller imported there by mistake would be public. The controller-less modules (`UserStatusModule`, `DeviceStatusModule`, `PresenceModule`, `TicketStoreModule`) are what the realtime process imports from the domain modules.

### Registering a device

```text
app (signed in, unbound access token)         api                                      postgres / redis
 |  POST /api/devices/register  ------------->|  rate limit 10/h per user
 |  integrityToken + integrityNonce           |  GETDEL nonce -> verdict (hash = device_register|nonce|userId)
 |                                            |  tx: family lock; the caller's family must be live and unbound -> revoke it
 |                                            |      per-user lock; fewer than 10 active devices
 |                                            |      INSERT device (random public id; a unique violation retries the WHOLE tx, max 5)
 |                                            |      new family bound to the device, same absolute expiry as the old one
 |  <-- { device, accessToken(did, fid), refreshToken }
```

An access token carries `fid`, the refresh family it came from, so the server knows which family to end. The old unbound access token stays valid for the rest of its 15 minutes for endpoints that do not look at the family; it cannot register again (its family is revoked).

### A removed device is dead everywhere

`DELETE /api/devices/{id}` is one transaction (the device's `revoked_at`, its push token cleared, every family bound to it revoked **under the same per-family advisory lock** that refresh and logout use), then best effort: clear `device-status:{id}`, publish a disconnect. Afterwards:

- the AuthGuard refuses its access token (`401`): `device-status` was cleared and the database says revoked;
- refresh refuses its tokens (the rotation query joins `devices`), so a refresh racing the removal cannot leave a live token behind (reproduced, and mutation-tested);
- tickets and handshakes are refused;
- its sockets are closed through the Redis adapter on every realtime instance, normally within a second; if that publish is lost, the socket is closed at its next heartbeat (about 20-80 s).

### Tickets, handshake and the socket

```text
app                                api                              realtime (any instance)             redis
 | POST /api/realtime/ticket ----->|  device-bound token, 20/min    |                                   SET ws-ticket:{sha256(t)} EX 30
 | <-- { ticket }                  |                                |
 | connect (websocket only) ------------------------------------->  |  HTTP upgrade: ?token / ?access_token / ?ticket -> 403
 |   auth: { ticket }              |                                |  GETDEL ticket -> { userId, deviceId }
 |                                 |                                |  device and user still allowed? (cache, DB fallback)
 |                                 |                                |  join user:{u}, device:{d}; presence; lastSeenAt
 |                                 |                                |  look ONCE MORE after joining (closes the removal race)
 | <-- device:presence {online}  (to every socket of the user)      |
 | ping every 20 s (ack) ------------------------------------------>|  presence heartbeat + the allowed-check again
```

- **Identity** comes only from the ticket, which is bound to a device-bound access token. Nothing a socket sends can change who it is.
- **Failures** are one opaque `unauthorized`; a dependency that cannot answer is `unavailable` (never open).
- **Limits per socket** (kept in the memory of the instance that holds it): 50 events per 10 s, and more than 20 unknown or invalid events a minute, disconnect it (audit event `realtime_flood_disconnect`). Buffer 64 KB.
- Sockets are **not** closed when the 15-minute access token expires (decision F6).

### Presence

`presence:{deviceId}` is a sorted set (member = socket id, score = last heartbeat in ms). Three Lua scripts (connect and heartbeat, leave, read) run on **Redis's own clock**, so several instances cannot disagree about "60 seconds ago", and "was that the last socket?" is one atomic step. A device is online while a member is newer than 60 s. Stale members (a crashed instance) are ignored and removed by the next call; the key expires 60 s after the last heartbeat. `socket:{socketId}` holds `{ userId, deviceId }` (60 s, refreshed by the heartbeat). `device:presence` events are hints sent to `user:{userId}`; `GET /api/devices` is the truth, and the app refetches it after every reconnect.

### Push

```text
PushService.sendDataMessage(deviceId, payload)  ->  BullMQ queue "push" (4 attempts, exponential backoff from 1 s)
   worker: PushProcessor.handle -> read the device's CURRENT fcm_token -> PushClient.send(token, data)
           ok                 -> done
           invalid token      -> compare-and-clear (only if the device still holds that token); no retry
           anything else      -> throw, the queue retries
```

The payload is a closed list (`push.payload.ts`: `test`, and `session_request` with a session UUID); the message is data-only, high priority, 60 s TTL. A job holds ids, never the token. An FCM token is unique across devices: setting it on one device removes it from any other row, logout of a device's family clears it, and account deletion removes the account's devices.

### Redis keys added (every key has a TTL)

| Key                                | Purpose                                         | TTL                               |
| ---------------------------------- | ----------------------------------------------- | --------------------------------- |
| `ws-ticket:{sha256(ticket)}`       | single-use socket ticket `{ userId, deviceId }` | 30 s                              |
| `presence:{deviceId}`              | sorted set: socket id to last heartbeat (ms)    | 60 s, refreshed by each heartbeat |
| `socket:{socketId}`                | `{ userId, deviceId }` of a live socket         | 60 s, refreshed by each heartbeat |
| `device-status:{deviceId}`         | `active` or `revoked` (guard and gateway cache) | 60 s, cleared by a removal        |
| `rl:device-register:user:{userId}` | counter, 10 per hour                            | 1 h                               |
| `rl:realtime-ticket:device:{id}`   | counter, 20 per minute                          | 1 min                             |
| `rl:push-test:device:{id}`         | counter, 10 per minute                          | 1 min                             |
| `bull:push:*`                      | the push queue (worker)                         | managed by BullMQ (no eviction!)  |

The Socket.IO adapter also uses pub/sub channels (`socket.io#/#...`, `socket.io-request#/#`); channels store nothing.

### Fail closed (Phase 3 additions)

- **Redis down:** tickets, device registration and the dev push answer `503` (the nonce endpoint too). A handshake fails with `unavailable`; a connected socket is closed at its next heartbeat. `GET /api/devices` still answers, with `status: "unknown"`, so a lost phone can be found; rename, push token and **removal still work** (the database decides, and the guard falls back to it). No process crashes: the emitter's and the adapter's publishes are wrapped, so a rejected publish is not an unhandled rejection.
- **Postgres down:** everything that needs it answers `503` (the guard cannot decide a device-bound token).
- **A lost disconnect publish** is caught by the heartbeat re-check, and a handshake that races a removal is closed by the check after joining.

### Phase 3 decisions and deviations from the brief

| Topic                         | Decision                                                                                                   | Why                                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Which family a device rotates | a `fid` claim in the access token                                                                          | the brief says "rotate the caller's refresh family", but a token did not say which one it belonged to                           |
| Device integrity token        | Standard request, action `device_register`, hash bound to the user id; the body gains `integrityNonce`     | Phase 2 chose Standard requests, which need the nonce in the body                                                               |
| Removed device                | the guard, refresh and the gateway all check it; removal takes the family locks                            | the brief only revoked the families: the access token would have lived 15 minutes and a racing refresh could keep a token alive |
| Public id collision           | retry the whole transaction (max 5), then 503                                                              | a unique violation aborts a Postgres transaction; retrying the unit of work is simple and correct                               |
| Socket buffer                 | 64 KB, not 16 384                                                                                          | DECISIONS A10 (a Phase 5 SDP is up to 16 KB)                                                                                    |
| `ticket` in the URL           | refused like `token` and `access_token`                                                                    | URLs are logged by proxies                                                                                                      |
| Ticket key                    | `ws-ticket:{sha256(ticket)}`                                                                               | a live ticket never appears in a key name, a SLOWLOG entry or a monitoring dump                                                 |
| `ping`                        | an optional acknowledgement callback, answered after the heartbeat is processed                            | lets the client (and the tests) know the server has finished                                                                    |
| Push payload                  | `sendDataMessage(deviceId, payload)` takes a closed, validated payload instead of `Record<string, string>` | "only IDs and a type" is enforced by the type, not by convention                                                                |
| Push token uniqueness         | a unique index; setting a token takes it from other rows; logout and account deletion clear it             | a phone that changed hands must never push to the previous account                                                              |
| Socket close at token expiry  | no (revocation plus a heartbeat re-check instead)                                                          | the brief lists revocation events only; closing every 15 minutes would blink presence (DECISIONS F6)                            |
| Registration rate limit       | 10 per hour per user, before the integrity check                                                           | protects the Play Integrity quota                                                                                               |

## Not yet decided (open)

- Device re-attach after a re-login (a phone otherwise gets a new public ID and leaves an offline row behind): decide before Phase 4's connect-by-ID (see docs/DECISIONS.md section F).
- Fixed lists for session end reasons and report reasons (Phase 4).
- Request body for `POST /api/blocks` (Phase 4).
