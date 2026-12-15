import { randomBytes, randomUUID } from 'node:crypto';
import { decodeJwt } from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAX_ACTIVE_DEVICES } from '../../src/modules/devices/devices.service.js';
import { newPublicId } from '../../src/modules/devices/public-id.js';
import { PresenceService } from '../../src/modules/realtime/presence.service.js';
import type { DevicePayload, ErrorPayload, RegisteredDevice } from './helpers/client.js';
import { startStack, stopStack, type Stack } from './helpers/stack.js';

// Needs Docker. The device registry: register, list, rename, remove, push token.

const PUBLIC_ID = /^[1-9][0-9]{8}$/;

/** Looks like an FCM registration token (the server only checks the alphabet and the length). */
function fcmToken(): string {
  return `${randomUUID().replaceAll('-', '')}:APA91b${randomBytes(60).toString('base64url')}`;
}

describe('device registry', () => {
  let stack: Stack;
  let generator: () => string = () => newPublicId();

  beforeAll(async () => {
    stack = await startStack({ publicIdGenerator: () => generator() });
  });
  afterAll(async () => {
    await stopStack(stack);
  });
  afterEach(() => {
    generator = () => newPublicId();
  });

  const errorCode = (response: { json: <T>() => T }) => response.json<ErrorPayload>().error.code;

  /** A device row inserted directly (fast): for limits, listings and other users' data. */
  function insertDevice(
    userId: string,
    extra: { revokedAt?: Date; fcmToken?: string; name?: string } = {},
  ) {
    return stack.prisma.device.create({
      data: {
        publicId: newPublicId(),
        userId,
        name: extra.name ?? 'Seeded phone',
        ...(extra.revokedAt === undefined ? {} : { revokedAt: extra.revokedAt }),
        ...(extra.fcmToken === undefined ? {} : { fcmToken: extra.fcmToken }),
      },
    });
  }

  const liveTokens = (where: { userId?: string; deviceId?: string }) =>
    stack.prisma.refreshToken.count({ where: { ...where, revokedAt: null } });

  // ------------------------------------------------------------------------------ register
  describe('POST /api/devices/register', () => {
    it('creates the device, ends the sign-in family and starts a device-bound one', async () => {
      const user = await stack.client.signUp();

      const response = await stack.client.registerDevice(user.accessToken, {
        name: '  My Pixel  ',
        model: 'Pixel 9',
      });
      expect(response.status).toBe(201);
      expect(response.headers['cache-control']).toBe('no-store');
      const body = response.json<RegisteredDevice>();
      expect(Object.keys(body).sort()).toEqual(['accessToken', 'device', 'refreshToken']);
      expect(body.device).toMatchObject({
        name: 'My Pixel',
        model: 'Pixel 9',
        platform: 'android',
        status: 'offline',
        isCurrentDevice: true,
        lastSeenAt: null,
      });
      expect(body.device.publicId).toMatch(PUBLIC_ID);
      expect(response.text).not.toContain('fcmToken');

      // The new access token is bound to the device and to a NEW family.
      const claims = decodeJwt(body.accessToken);
      expect(claims.sub).toBe(user.user.id);
      expect(claims['did']).toBe(body.device.id);
      expect(claims['fid']).not.toBe(decodeJwt(user.accessToken)['fid']);
      expect((await stack.client.get('/api/me', { token: body.accessToken })).status).toBe(200);

      // The old refresh token is dead, and it is the old family that is revoked.
      const old = await stack.client.refresh(user.refreshToken);
      expect(old.status).toBe(401);
      expect(errorCode(old)).toBe('invalid_refresh_token');
      const rows = await stack.prisma.refreshToken.findMany({ where: { userId: user.user.id } });
      const oldRows = rows.filter((row) => row.deviceId === null);
      const newRows = rows.filter((row) => row.deviceId === body.device.id);
      expect(oldRows.length).toBeGreaterThan(0);
      expect(oldRows.every((row) => row.revokedAt !== null)).toBe(true);
      expect(newRows).toHaveLength(1);
      expect(newRows[0]?.revokedAt).toBeNull();
      // Registering never extends the 30 days that started at login.
      expect(newRows[0]?.expiresAt.getTime()).toBe(oldRows[0]?.expiresAt.getTime());

      // The new refresh token rotates, and the device binding survives the rotation.
      const next = await stack.client.refresh(body.refreshToken);
      expect(next.status).toBe(200);
      const rotated = decodeJwt(next.json<{ accessToken: string }>().accessToken);
      expect(rotated['did']).toBe(body.device.id);
      expect(rotated['fid']).toBe(claims['fid']);
    });

    it('stores the push token but never returns it', async () => {
      const token = fcmToken();
      const user = await stack.client.signUpWithDevice({}, { fcmToken: token });
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.fcmToken).toBe(token);
      const list = await stack.client.get('/api/devices', { token: user.accessToken });
      expect(list.text).not.toContain(token);
      expect(list.text).not.toContain('fcmToken');
    });

    it('a push token belongs to one device: registering it again takes it from the old row', async () => {
      const token = fcmToken();
      const first = await stack.client.signUpWithDevice({}, { fcmToken: token });
      const second = await stack.client.signUpWithDevice({}, { fcmToken: token });
      const rows = await stack.prisma.device.findMany({
        where: { id: { in: [first.device.id, second.device.id] } },
      });
      expect(rows.find((row) => row.id === first.device.id)?.fcmToken).toBeNull();
      expect(rows.find((row) => row.id === second.device.id)?.fcmToken).toBe(token);
    });

    it('gives every device its own random 9-digit public id', async () => {
      const users = await Promise.all(Array.from({ length: 12 }, () => stack.client.signUp()));
      const responses = await Promise.all(
        users.map((user) => stack.client.registerDevice(user.accessToken)),
      );
      const ids = responses.map((response) => response.json<RegisteredDevice>().device.publicId);
      expect(responses.every((response) => response.status === 201)).toBe(true);
      expect(new Set(ids).size).toBe(12);
      for (const id of ids) expect(id).toMatch(PUBLIC_ID);
    });

    it('a second registration with the same sign-in is refused', async () => {
      const user = await stack.client.signUp();
      expect((await stack.client.registerDevice(user.accessToken)).status).toBe(201);

      // The unbound token's family is gone: it cannot register again...
      const again = await stack.client.registerDevice(user.accessToken);
      expect(again.status).toBe(401);
      expect(errorCode(again)).toBe('unauthorized');
    });

    it('a token that is already bound to a device cannot register another one', async () => {
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.registerDevice(user.accessToken);
      expect(response.status).toBe(409);
      expect(errorCode(response)).toBe('conflict');
      expect(await stack.prisma.device.count({ where: { userId: user.user.id } })).toBe(1);
    });

    it('two registrations racing with the same sign-in: exactly one wins', async () => {
      const user = await stack.client.signUp();
      const responses = await Promise.all([
        stack.client.registerDevice(user.accessToken),
        stack.client.registerDevice(user.accessToken),
      ]);
      expect(responses.map((response) => response.status).sort()).toEqual([201, 401]);
      expect(await stack.prisma.device.count({ where: { userId: user.user.id } })).toBe(1);
      expect(await liveTokens({ userId: user.user.id })).toBe(1);
    });

    it('refuses a revoked sign-in (logged out) without creating anything', async () => {
      const user = await stack.client.signUp();
      await stack.client.logout(user.refreshToken);
      const response = await stack.client.registerDevice(user.accessToken);
      expect(response.status).toBe(401);
      expect(await stack.prisma.device.count({ where: { userId: user.user.id } })).toBe(0);
    });

    it('needs an access token', async () => {
      const response = await stack.client.post('/api/devices/register', {
        name: 'Phone',
        model: 'Pixel',
        integrityToken: 'x',
        integrityNonce: 'A'.repeat(43),
      });
      expect(response.status).toBe(401);
    });

    it('needs a valid single-use integrity nonce, and a failure changes nothing', async () => {
      const user = await stack.client.signUp();

      // A well-formed nonce the server never issued.
      const unknown = await stack.client.registerDevice(user.accessToken, {
        integrityNonce: 'A'.repeat(43),
      });
      expect(unknown.status).toBe(403);
      expect(errorCode(unknown)).toBe('integrity_failed');

      // A real nonce works once and only once.
      const nonce = await stack.client.nonce();
      const body = { name: 'Phone', model: 'Pixel', integrityToken: 'bypass-token' };
      const ok = await stack.client.post(
        '/api/devices/register',
        { ...body, integrityNonce: nonce },
        { token: user.accessToken },
      );
      expect(ok.status).toBe(201);
      const replay = await stack.client.post(
        '/api/devices/register',
        { ...body, integrityNonce: nonce },
        { token: ok.json<RegisteredDevice>().accessToken },
      );
      expect(replay.status).toBe(409); // already bound: refused before the nonce is looked at
      expect(await stack.prisma.device.count({ where: { userId: user.user.id } })).toBe(1);

      const failedUser = await stack.client.signUp();
      await stack.client.registerDevice(failedUser.accessToken, { integrityNonce: 'B'.repeat(43) });
      expect(await stack.prisma.device.count({ where: { userId: failedUser.user.id } })).toBe(0);
      expect((await stack.client.refresh(failedUser.refreshToken)).status).toBe(200);
    });

    it.each([
      ['an unknown field', { extra: 1 }],
      ['a name that is too short', { name: 'a' }],
      ['a name that is too long', { name: 'x'.repeat(41) }],
      ['a name with a control character', { name: 'ab\u0000cd' }],
      ['a name with an invisible bidi override', { name: 'ab‮cd' }],
      ['a name that is only blanks', { name: '      ' }],
      ['an empty model', { model: '' }],
      ['a model that is too long', { model: 'm'.repeat(101) }],
      ['a push token with spaces', { fcmToken: 'abc def '.repeat(4) }],
      ['a push token that is too short', { fcmToken: 'short' }],
      ['a push token that is too long', { fcmToken: 'a'.repeat(4097) }],
      ['a malformed nonce', { integrityNonce: 'short' }],
      ['a name that is not a string', { name: 12345 }],
    ])('rejects %s with 400 and changes nothing', async (_label, overrides) => {
      const user = await stack.client.signUp();
      const response = await stack.client.registerDevice(user.accessToken, overrides);
      expect(response.status).toBe(400);
      expect(errorCode(response)).toBe('validation_failed');
      expect(await stack.prisma.device.count({ where: { userId: user.user.id } })).toBe(0);
      expect(await liveTokens({ userId: user.user.id })).toBe(1);
    });

    it('limits attempts to 10 per hour per user, before the integrity check', async () => {
      const user = await stack.client.signUp();
      for (let attempt = 0; attempt < 10; attempt++) {
        const response = await stack.client.registerDevice(user.accessToken, {
          integrityNonce: 'A'.repeat(43),
        });
        expect(response.status).toBe(403);
      }
      const limited = await stack.client.registerDevice(user.accessToken);
      expect(limited.status).toBe(429);
      expect(errorCode(limited)).toBe('rate_limited');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    });

    describe('the 10-device limit', () => {
      it('refuses the 11th device, and the sign-in stays usable', async () => {
        const user = await stack.client.signUp();
        for (let i = 0; i < MAX_ACTIVE_DEVICES; i++) await insertDevice(user.user.id);

        const response = await stack.client.registerDevice(user.accessToken);
        expect(response.status).toBe(409);
        expect(errorCode(response)).toBe('device_limit_reached');
        expect((await stack.client.refresh(user.refreshToken)).status).toBe(200);
      });

      it('does not count removed devices', async () => {
        const user = await stack.client.signUp();
        for (let i = 0; i < MAX_ACTIVE_DEVICES; i++) {
          await insertDevice(user.user.id, i === 0 ? { revokedAt: new Date() } : {});
        }
        expect((await stack.client.registerDevice(user.accessToken)).status).toBe(201);
      });

      it('concurrent registrations cannot exceed it (many rounds: the window is small)', async () => {
        const CONTENDERS = 5;
        for (let round = 0; round < 8; round++) {
          // One free slot and five independent sign-ins of the same user, each with its own family:
          // exactly one registration may win.
          const first = await stack.client.signUp();
          for (let i = 0; i < MAX_ACTIVE_DEVICES - 1; i++) await insertDevice(first.user.id);
          const others = await Promise.all(
            Array.from({ length: CONTENDERS - 1 }, async () =>
              (await stack.client.login(first.user.email, first.password)).json<{
                accessToken: string;
              }>(),
            ),
          );
          const tokens = [first.accessToken, ...others.map((other) => other.accessToken)];

          const responses = await Promise.all(
            tokens.map((token) => stack.client.registerDevice(token)),
          );

          expect(responses.map((response) => response.status).sort(), `round ${round}`).toEqual([
            201, 409, 409, 409, 409,
          ]);
          expect(
            await stack.prisma.device.count({ where: { userId: first.user.id, revokedAt: null } }),
            `round ${round}: the limit was exceeded`,
          ).toBe(MAX_ACTIVE_DEVICES);
        }
      });
    });

    describe('public id collisions', () => {
      it('retries with a new id when the random id is taken', async () => {
        const existing = await stack.client.signUpWithDevice();
        const queue = [existing.device.publicId, existing.device.publicId, '987654321'];
        generator = () => queue.shift() ?? newPublicId();

        const user = await stack.client.signUp();
        const response = await stack.client.registerDevice(user.accessToken);

        expect(response.status).toBe(201);
        expect(response.json<RegisteredDevice>().device.publicId).toBe('987654321');
        expect(queue).toHaveLength(0);
      });

      it('fails closed and changes nothing when the ids keep colliding', async () => {
        const existing = await stack.client.signUpWithDevice();
        generator = () => existing.device.publicId;

        const user = await stack.client.signUp();
        const response = await stack.client.registerDevice(user.accessToken);

        expect(response.status).toBe(503);
        expect(errorCode(response)).toBe('service_unavailable');
        expect(await stack.prisma.device.count({ where: { userId: user.user.id } })).toBe(0);
        // The sign-in is exactly as it was: nothing was revoked.
        expect((await stack.client.refresh(user.refreshToken)).status).toBe(200);
      });
    });
  });

  // ------------------------------------------------------------------------------ list
  describe('GET /api/devices', () => {
    it("lists the caller's devices only, oldest first, and marks the current one", async () => {
      const a = await stack.client.signUpWithDevice();
      const secondSignIn = (await stack.client.login(a.user.email, a.password)).json<{
        accessToken: string;
        refreshToken: string;
        user: typeof a.user;
      }>();
      const b = await stack.client.registerDeviceFor({ ...secondSignIn, user: a.user });
      const stranger = await stack.client.signUpWithDevice();

      const asA = await stack.client.get('/api/devices', { token: a.accessToken });
      expect(asA.status).toBe(200);
      expect(asA.headers['cache-control']).toBe('no-store');
      const listA = asA.json<{ devices: DevicePayload[] }>().devices;
      expect(listA.map((device) => device.id)).toEqual([a.device.id, b.device.id]);
      expect(listA.map((device) => device.isCurrentDevice)).toEqual([true, false]);
      expect(asA.text).not.toContain(stranger.device.publicId);
      expect(asA.text).not.toContain('fcmToken');

      const asB = await stack.client.get('/api/devices', { token: b.accessToken });
      expect(
        asB.json<{ devices: DevicePayload[] }>().devices.map((d) => d.isCurrentDevice),
      ).toEqual([false, true]);
    });

    it('works with a token that is not bound to a device yet: no device is current', async () => {
      const user = await stack.client.signUpWithDevice();
      const unbound = (await stack.client.login(user.user.email, user.password)).json<{
        accessToken: string;
      }>();
      const response = await stack.client.get('/api/devices', { token: unbound.accessToken });
      expect(response.status).toBe(200);
      const devices = response.json<{ devices: DevicePayload[] }>().devices;
      expect(devices).toHaveLength(1);
      expect(devices[0]?.isCurrentDevice).toBe(false);
    });

    it('does not list removed devices', async () => {
      const user = await stack.client.signUp();
      await insertDevice(user.user.id, { revokedAt: new Date(), name: 'Removed phone' });
      const alive = await insertDevice(user.user.id, { name: 'Alive phone' });
      const response = await stack.client.get('/api/devices', { token: user.accessToken });
      expect(response.json<{ devices: DevicePayload[] }>().devices.map((d) => d.id)).toEqual([
        alive.id,
      ]);
    });

    it('reports presence: online while a socket is connected, offline after', async () => {
      const user = await stack.client.signUpWithDevice();
      const presence = stack.app.get(PresenceService, { strict: false });
      const statusOf = async () =>
        (await stack.client.get('/api/devices', { token: user.accessToken })).json<{
          devices: DevicePayload[];
        }>().devices[0]?.status;

      expect(await statusOf()).toBe('offline');
      await presence.markConnected({ userId: user.user.id, deviceId: user.device.id }, 'socket-a');
      expect(await statusOf()).toBe('online');
      await presence.markDisconnected(user.device.id, 'socket-a');
      expect(await statusOf()).toBe('offline');
    });

    it('needs an access token', async () => {
      expect((await stack.client.get('/api/devices')).status).toBe(401);
    });
  });

  // ------------------------------------------------------------------------------ rename
  describe('PATCH /api/devices/{id}', () => {
    it('renames the device and returns it', async () => {
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.patch(
        `/api/devices/${user.device.id}`,
        { name: '  Living room tablet ' },
        { token: user.accessToken },
      );
      expect(response.status).toBe(200);
      const { device } = response.json<{ device: DevicePayload }>();
      expect(device).toMatchObject({
        id: user.device.id,
        name: 'Living room tablet',
        publicId: user.device.publicId,
        isCurrentDevice: true,
      });
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.name).toBe('Living room tablet');
    });

    it("works for any of the caller's devices, with any of the caller's tokens", async () => {
      const user = await stack.client.signUpWithDevice();
      // The unbound token of the same user may rename too (it is the owner).
      const other = await insertDevice(user.user.id);
      const response = await stack.client.patch(
        `/api/devices/${other.id}`,
        { name: 'Renamed' },
        { token: user.accessToken },
      );
      expect(response.status).toBe(200);
      expect(response.json<{ device: DevicePayload }>().device.isCurrentDevice).toBe(false);
    });

    it.each([
      ['an unknown field', { name: 'Okay', extra: true }],
      ['a name that is too short', { name: 'a' }],
      ['a name that is too long', { name: 'x'.repeat(41) }],
      ['an invisible character', { name: 'ab​cd' }],
      ['no name', {}],
    ])('rejects %s with 400', async (_label, body) => {
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.patch(`/api/devices/${user.device.id}`, body, {
        token: user.accessToken,
      });
      expect(response.status).toBe(400);
      expect(errorCode(response)).toBe('validation_failed');
    });

    it('rejects an id that is not a UUID with 400', async () => {
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.patch(
        '/api/devices/not-a-uuid',
        { name: 'Okay' },
        { token: user.accessToken },
      );
      expect(response.status).toBe(400);
    });

    it('a removed device cannot be renamed', async () => {
      const user = await stack.client.signUp();
      const removed = await insertDevice(user.user.id, { revokedAt: new Date() });
      const response = await stack.client.patch(
        `/api/devices/${removed.id}`,
        { name: 'Back again' },
        { token: user.accessToken },
      );
      expect(response.status).toBe(404);
      expect(errorCode(response)).toBe('not_found');
    });
  });

  // ------------------------------------------------------------------------------ remove
  describe('DELETE /api/devices/{id}', () => {
    it('kills the device at once: its access token, its refresh token and its push token', async () => {
      const user = await stack.client.signUpWithDevice({}, { fcmToken: fcmToken() });
      // Prime the guard's status caches so the test proves they are cleared, not merely expired.
      expect((await stack.client.get('/api/me', { token: user.accessToken })).status).toBe(200);

      const response = await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(204);

      const me = await stack.client.get('/api/me', { token: user.accessToken });
      expect(me.status).toBe(401);
      expect(errorCode(me)).toBe('unauthorized');
      const refresh = await stack.client.refresh(user.refreshToken);
      expect(refresh.status).toBe(401);
      expect(errorCode(refresh)).toBe('invalid_refresh_token');

      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.revokedAt).not.toBeNull();
      expect(row.fcmToken).toBeNull();
      expect(await liveTokens({ deviceId: user.device.id })).toBe(0);
    });

    it('the removed device is gone from the list, and the account itself still works', async () => {
      const user = await stack.client.signUpWithDevice();
      await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      const again = (await stack.client.login(user.user.email, user.password)).json<{
        accessToken: string;
      }>();
      const list = await stack.client.get('/api/devices', { token: again.accessToken });
      expect(list.json<{ devices: DevicePayload[] }>().devices).toEqual([]);
    });

    it("removing another of the caller's devices leaves the current one working", async () => {
      const user = await stack.client.signUpWithDevice();
      const other = await insertDevice(user.user.id, { fcmToken: fcmToken() });
      const response = await stack.client.delete(`/api/devices/${other.id}`, undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(204);
      expect((await stack.client.get('/api/me', { token: user.accessToken })).status).toBe(200);
      expect((await stack.client.refresh(user.refreshToken)).status).toBe(200);
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: other.id } });
      expect(row.revokedAt).not.toBeNull();
      expect(row.fcmToken).toBeNull();
    });

    it('removing twice is a 404, not an error', async () => {
      const user = await stack.client.signUp();
      const device = await insertDevice(user.user.id);
      const url = `/api/devices/${device.id}`;
      expect((await stack.client.delete(url, undefined, { token: user.accessToken })).status).toBe(
        204,
      );
      const second = await stack.client.delete(url, undefined, { token: user.accessToken });
      expect(second.status).toBe(404);
      expect(errorCode(second)).toBe('not_found');
    });

    it('rejects an id that is not a UUID with 400', async () => {
      const user = await stack.client.signUp();
      const response = await stack.client.delete('/api/devices/123', undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(400);
    });

    it('a refresh racing the removal never leaves a live refresh token behind', async () => {
      for (let round = 0; round < 12; round++) {
        const user = await stack.client.signUpWithDevice();
        await Promise.all([
          stack.client.refresh(user.refreshToken),
          stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
            token: user.accessToken,
          }),
        ]);
        expect(
          await liveTokens({ deviceId: user.device.id }),
          `round ${round}: a refresh token survived the removal`,
        ).toBe(0);
      }
    });

    it('a refresh token of a removed device is refused even if it was never revoked', async () => {
      // Defence in depth: remove the device WITHOUT revoking its tokens (as a bug or a manual SQL
      // statement might), and the refresh itself must still refuse.
      const user = await stack.client.signUpWithDevice();
      await stack.prisma.device.update({
        where: { id: user.device.id },
        data: { revokedAt: new Date() },
      });
      const response = await stack.client.refresh(user.refreshToken);
      expect(response.status).toBe(401);
      expect(errorCode(response)).toBe('invalid_refresh_token');
    });
  });

  // ------------------------------------------------------------------------------ push token
  describe('PUT /api/devices/{id}/push-token', () => {
    it('sets the push token of the device itself', async () => {
      const user = await stack.client.signUpWithDevice();
      const token = fcmToken();
      const response = await stack.client.put(
        `/api/devices/${user.device.id}/push-token`,
        { fcmToken: token },
        { token: user.accessToken },
      );
      expect(response.status).toBe(204);
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.fcmToken).toBe(token);

      // Replacing it (the app got a new one from Firebase).
      const next = fcmToken();
      await stack.client.put(
        `/api/devices/${user.device.id}/push-token`,
        { fcmToken: next },
        { token: user.accessToken },
      );
      expect(
        (await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } })).fcmToken,
      ).toBe(next);
    });

    it('needs a device-bound token: 403 device_not_registered', async () => {
      const user = await stack.client.signUp();
      const own = await insertDevice(user.user.id);
      const response = await stack.client.put(
        `/api/devices/${own.id}/push-token`,
        { fcmToken: fcmToken() },
        { token: user.accessToken },
      );
      expect(response.status).toBe(403);
      expect(errorCode(response)).toBe('device_not_registered');
    });

    it("only the device itself: another of the caller's devices is a 404", async () => {
      const user = await stack.client.signUpWithDevice();
      const other = await insertDevice(user.user.id);
      const response = await stack.client.put(
        `/api/devices/${other.id}/push-token`,
        { fcmToken: fcmToken() },
        { token: user.accessToken },
      );
      expect(response.status).toBe(404);
      expect(
        (await stack.prisma.device.findUniqueOrThrow({ where: { id: other.id } })).fcmToken,
      ).toBeNull();
    });

    it('a push token belongs to one device: setting it takes it from any other row', async () => {
      const token = fcmToken();
      const previous = await stack.client.signUpWithDevice({}, { fcmToken: token });
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.put(
        `/api/devices/${user.device.id}/push-token`,
        { fcmToken: token },
        { token: user.accessToken },
      );
      expect(response.status).toBe(204);
      expect(
        (await stack.prisma.device.findUniqueOrThrow({ where: { id: previous.device.id } }))
          .fcmToken,
      ).toBeNull();
      expect(
        (await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } })).fcmToken,
      ).toBe(token);
    });

    it.each([
      ['an unknown field', { fcmToken: 'a'.repeat(40), extra: 1 }],
      ['a token with spaces', { fcmToken: `${'a'.repeat(20)} ${'b'.repeat(20)}` }],
      ['a token that is too short', { fcmToken: 'short' }],
      ['a token that is not a string', { fcmToken: 1234567890123456 }],
      ['no token', {}],
    ])('rejects %s with 400', async (_label, body) => {
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.put(`/api/devices/${user.device.id}/push-token`, body, {
        token: user.accessToken,
      });
      expect(response.status).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------ logout, deletion
  describe('how other endpoints treat devices', () => {
    it("logout of a device's sign-in clears its push token and keeps the device row", async () => {
      const user = await stack.client.signUpWithDevice({}, { fcmToken: fcmToken() });
      expect((await stack.client.logout(user.refreshToken)).status).toBe(204);
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.fcmToken).toBeNull();
      expect(row.revokedAt).toBeNull();
      expect((await stack.client.refresh(user.refreshToken)).status).toBe(401);
    });

    it("account deletion removes the account's devices and their push tokens", async () => {
      const user = await stack.client.signUpWithDevice({}, { fcmToken: fcmToken() });
      const response = await stack.client.delete(
        '/api/account',
        { password: user.password },
        { token: user.accessToken },
      );
      expect(response.status).toBe(204);
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.revokedAt).not.toBeNull();
      expect(row.fcmToken).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------ authorization
  describe('authorization matrix (rule 12): no one reaches a device that is not theirs', () => {
    let victim: Awaited<ReturnType<Stack['client']['signUpWithDevice']>>;
    let stranger: Awaited<ReturnType<Stack['client']['signUpWithDevice']>>;
    let removed: Awaited<ReturnType<Stack['client']['signUpWithDevice']>>;
    const victimFcm = fcmToken();

    beforeAll(async () => {
      victim = await stack.client.signUpWithDevice(
        {},
        { fcmToken: victimFcm, name: 'Victim phone' },
      );
      stranger = await stack.client.signUpWithDevice();
      removed = await stack.client.signUpWithDevice();
      await stack.client.delete(`/api/devices/${removed.device.id}`, undefined, {
        token: removed.accessToken,
      });
    });

    const routes = (id: string) =>
      [
        ['PATCH', `/api/devices/${id}`, { name: 'Hijacked' }],
        ['DELETE', `/api/devices/${id}`, undefined],
        ['PUT', `/api/devices/${id}/push-token`, { fcmToken: fcmToken() }],
      ] as const;

    type Route = readonly [string, string, unknown];
    /** What each caller must get. The same answer whether or not the target device exists. */
    const callers: [string, () => string | undefined, (route: Route) => number][] = [
      ['no token', () => undefined, () => 401],
      ['a garbage token', () => 'garbage', () => 401],
      ["a stranger's device-bound token", () => stranger.accessToken, () => 404],
      [
        "a stranger's unbound sign-in token",
        () => stranger.unboundAccessToken,
        // The push-token route needs a device-bound token before it looks at the id at all.
        ([, url]) => (url.endsWith('/push-token') ? 403 : 404),
      ],
      ['the token of a removed device', () => removed.accessToken, () => 401],
    ];

    it.each(callers)('%s -> never reaches the victim device', async (_label, token, expected) => {
      for (const route of routes(victim.device.id)) {
        const [method, url, body] = route;
        const options = token() === undefined ? {} : { token: token() as string };
        const response = await stack.client.request(method, url, {
          ...options,
          ...(body === undefined ? {} : { body }),
        });
        expect(response.status, `${method} ${url}`).toBe(expected(route));
        expect(response.text, `${method} ${url}`).not.toContain(victim.device.publicId);
      }
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: victim.device.id } });
      expect(row.name).toBe('Victim phone');
      expect(row.revokedAt).toBeNull();
      expect(row.fcmToken).toBe(victimFcm);
    });

    it("an unknown device id looks exactly like another user's device", async () => {
      const unknown = await stack.client.delete(`/api/devices/${randomUUID()}`, undefined, {
        token: stranger.accessToken,
      });
      const foreign = await stack.client.delete(`/api/devices/${victim.device.id}`, undefined, {
        token: stranger.accessToken,
      });
      expect(unknown.status).toBe(404);
      expect(foreign.status).toBe(404);
      const strip = (text: string) => text.replace(/"requestId":"[^"]+"/, '');
      expect(strip(foreign.text)).toBe(strip(unknown.text));
    });

    it("the victim's device never appears in a stranger's list", async () => {
      const response = await stack.client.get('/api/devices', { token: stranger.accessToken });
      expect(response.text).not.toContain(victim.device.publicId);
      expect(response.text).not.toContain(victim.device.id);
    });

    it.each([
      ['GET', '/api/devices'],
      ['POST', '/api/devices/register'],
      ['PATCH', `/api/devices/${randomUUID()}`],
      ['DELETE', `/api/devices/${randomUUID()}`],
      ['PUT', `/api/devices/${randomUUID()}/push-token`],
    ])('%s %s is protected: no token -> 401, garbage token -> 401', async (method, url) => {
      expect((await stack.client.request(method, url)).status).toBe(401);
      expect((await stack.client.request(method, url, { token: 'garbage' })).status).toBe(401);
    });
  });
});
