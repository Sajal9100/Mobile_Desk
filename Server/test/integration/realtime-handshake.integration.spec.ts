import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/common/crypto.js';
import { DeviceStatusService } from '../../src/modules/devices/device-status.service.js';
import { TICKET_TTL_SECONDS } from '../../src/modules/realtime/ticket.store.js';
import type { ErrorPayload } from './helpers/client.js';
import {
  connectDevice,
  connectSocket,
  fetchTicket,
  startRealtimeNode,
  type ConnectOptions,
  type RealtimeNode,
  type TestSocket,
} from './helpers/realtime.js';
import { startStack, stopStack, type Stack } from './helpers/stack.js';

// Needs Docker. The realtime ticket and the Socket.IO handshake, and what a connected socket may do.

describe('realtime tickets and handshake', () => {
  let stack: Stack;
  let node: RealtimeNode;
  const opened: TestSocket[] = [];

  beforeAll(async () => {
    stack = await startStack({ captureLogs: true });
    node = await startRealtimeNode(stack);
  });
  afterAll(async () => {
    await node?.close();
    await stopStack(stack);
  });
  afterEach(() => {
    for (const socket of opened.splice(0)) socket.close();
  });

  const errorCode = (response: { json: <T>() => T }) => response.json<ErrorPayload>().error.code;

  async function open(
    auth: Record<string, unknown> | undefined,
    options?: ConnectOptions,
  ): Promise<TestSocket> {
    const socket = await connectSocket(node.url, auth, options);
    opened.push(socket);
    return socket;
  }

  /**
   * Waits until the server has finished setting the socket up. It answers a ping only after that,
   * so a test that changes the world next knows the CONNECT-time checks are over and only a later
   * heartbeat can notice.
   */
  const settled = (socket: TestSocket): Promise<void> =>
    new Promise((resolve) => {
      socket.socket.emit('ping', () => resolve());
    });

  async function connect(accessToken: string): Promise<TestSocket> {
    const socket = await connectDevice(stack, node, accessToken);
    opened.push(socket);
    return socket;
  }

  // ------------------------------------------------------------------------------ the ticket
  describe('POST /api/realtime/ticket', () => {
    it('gives a registered device a 43-character single-use ticket, never cached', async () => {
      const user = await stack.client.signUpWithDevice();
      const response = await stack.client.post('/api/realtime/ticket', undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const { ticket } = response.json<{ ticket: string }>();
      expect(Object.keys(response.json()).sort()).toEqual(['ticket']);
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const again = await fetchTicket(stack, user.accessToken);
      expect(again).not.toBe(ticket);
    });

    it('is stored under a HASH of the ticket, bound to the user and the device, for at most 30 s', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);

      const keys = await stack.redisClient.keys('ws-ticket:*');
      expect(keys.some((key) => key.includes(ticket))).toBe(false);

      const key = `ws-ticket:${sha256Hex(ticket)}`;
      expect(keys).toContain(key);
      const ttl = await stack.redisClient.ttl(key);
      expect(TICKET_TTL_SECONDS).toBe(30);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30);
      expect(JSON.parse((await stack.redisClient.get(key)) ?? 'null')).toEqual({
        userId: user.user.id,
        deviceId: user.device.id,
      });
    });

    it('needs a token bound to a device: 403 device_not_registered', async () => {
      const user = await stack.client.signUp();
      const response = await stack.client.post('/api/realtime/ticket', undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(403);
      expect(errorCode(response)).toBe('device_not_registered');
    });

    it('needs an access token', async () => {
      expect((await stack.client.post('/api/realtime/ticket', undefined)).status).toBe(401);
      expect(
        (await stack.client.post('/api/realtime/ticket', undefined, { token: 'garbage' })).status,
      ).toBe(401);
    });

    it('the token of a removed device gets no ticket', async () => {
      const user = await stack.client.signUpWithDevice();
      await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      const response = await stack.client.post('/api/realtime/ticket', undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(401);
    });

    it('is limited to 20 per minute per device, whatever the source address', async () => {
      const busy = await stack.client.signUpWithDevice();
      const other = await stack.client.signUpWithDevice();
      for (let i = 0; i < 20; i++) {
        expect(
          (await stack.client.post('/api/realtime/ticket', undefined, { token: busy.accessToken }))
            .status,
        ).toBe(200);
      }
      const limited = await stack.client.post('/api/realtime/ticket', undefined, {
        token: busy.accessToken,
      });
      expect(limited.status).toBe(429);
      expect(errorCode(limited)).toBe('rate_limited');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

      // Another device is not affected.
      expect(
        (await stack.client.post('/api/realtime/ticket', undefined, { token: other.accessToken }))
          .status,
      ).toBe(200);
    });
  });

  // ------------------------------------------------------------------------------ the handshake
  describe('the handshake', () => {
    it('opens a socket for a valid ticket', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      expect(socket.connected).toBe(true);
    });

    it('a ticket works exactly once', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);

      const first = await open({ ticket });
      expect(first.connected).toBe(true);
      await expect(open({ ticket })).rejects.toThrow('unauthorized');
    });

    it('two handshakes racing with the same ticket: exactly one opens', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      const results = await Promise.allSettled([open({ ticket }), open({ ticket })]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((result) => result.status === 'rejected');
      expect((failed as PromiseRejectedResult).reason).toMatchObject({ message: 'unauthorized' });
    });

    it('an expired ticket is refused (its lifetime is 30 s; the key is expired for the test)', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      const key = `ws-ticket:${sha256Hex(ticket)}`;
      expect(await stack.redisClient.ttl(key)).toBeLessThanOrEqual(30);
      await stack.redisClient.pexpire(key, 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(open({ ticket })).rejects.toThrow('unauthorized');
    });

    it.each([
      ['no auth at all', undefined],
      ['an empty auth', {}],
      ['a ticket that is not a string', { ticket: 12345 }],
      ['a ticket that is too short', { ticket: 'short' }],
      ['a ticket that is too long', { ticket: 'A'.repeat(500) }],
      ['a well-formed ticket the server never issued', { ticket: 'A'.repeat(43) }],
      ['an access token in place of a ticket', { ticket: `${'a'.repeat(20)}.${'b'.repeat(20)}` }],
      ['a ticket in a field with another name', { token: 'A'.repeat(43) }],
    ])('refuses %s with the opaque "unauthorized"', async (_label, auth) => {
      await expect(open(auth)).rejects.toThrow('unauthorized');
    });

    it('refuses the ticket of a device that was removed after the ticket was fetched', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      await expect(open({ ticket })).rejects.toThrow('unauthorized');
    });

    it('refuses the ticket of a suspended user', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      await stack.prisma.user.update({
        where: { id: user.user.id },
        data: { status: 'suspended' },
      });
      await stack.redisClient.del(`user-status:${user.user.id}`);
      await expect(open({ ticket })).rejects.toThrow('unauthorized');
    });

    it('refuses the ticket of a deleted account', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      await stack.client.delete(
        '/api/account',
        { password: user.password },
        { token: user.accessToken },
      );
      await expect(open({ ticket })).rejects.toThrow('unauthorized');
    });

    it.each([['token'], ['access_token'], ['ticket']])(
      'refuses a handshake with ?%s= in the URL, even with a valid ticket in auth',
      async (parameter) => {
        const user = await stack.client.signUpWithDevice();
        const ticket = await fetchTicket(stack, user.accessToken);
        const before = node.gateway.localSocketCount();

        await expect(open({ ticket }, { query: { [parameter]: 'some-value' } })).rejects.toThrow();

        expect(node.gateway.localSocketCount()).toBe(before);
        // It was refused at the HTTP level, before the ticket was looked at.
        expect(await stack.redisClient.exists(`ws-ticket:${sha256Hex(ticket)}`)).toBe(1);
      },
    );

    it('does not offer long-polling: the websocket is the only transport', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      await expect(open({ ticket }, { transports: ['polling'] })).rejects.toThrow();
    });

    it('the realtime port serves /health and the socket, and nothing else', async () => {
      const user = await stack.client.signUpWithDevice();
      expect((await fetch(`${node.url}/health`)).status).toBe(200);
      expect((await fetch(`${node.url}/api/me`)).status).toBe(404);
      expect(
        (
          await fetch(`${node.url}/api/me`, {
            headers: { authorization: `Bearer ${user.accessToken}` },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${node.url}/api/realtime/ticket`, {
            method: 'POST',
            headers: { authorization: `Bearer ${user.accessToken}` },
          })
        ).status,
      ).toBe(404);
      expect((await fetch(`${node.url}/api/devices`)).status).toBe(404);
    });

    it('never logs the ticket', async () => {
      const user = await stack.client.signUpWithDevice();
      const ticket = await fetchTicket(stack, user.accessToken);
      const socket = await open({ ticket });
      socket.emit('ping');
      await expect(open({ ticket })).rejects.toThrow();
      expect(stack.logText()).not.toContain(ticket);
    });
  });

  // ------------------------------------------------------------------------------ heartbeat, limits
  describe('what a connected socket may do', () => {
    it('answers a ping with an acknowledgement when the client asks for one', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      const acknowledged = await new Promise<unknown[]>((resolve) => {
        socket.socket.emit('ping', (...args: unknown[]) => resolve(args));
      });
      expect(acknowledged).toEqual([]);
    });

    it('disconnects a socket that floods it (more than 50 events in 10 s)', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      for (let i = 0; i < 80; i++) socket.emit('ping');

      expect(await socket.waitForDisconnect()).toBe('io server disconnect');
      expect(stack.logText()).toContain('realtime_flood_disconnect');
      expect(stack.logText()).toContain('event_flood');
    });

    it('a socket under the limit is left alone', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      for (let i = 0; i < 40; i++) socket.emit('ping');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(socket.connected).toBe(true);
    });

    it('ignores unknown events, and disconnects after more than 20 in a minute', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);

      for (let i = 0; i < 15; i++) socket.emit('not-an-event', { i });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(socket.connected).toBe(true);

      for (let i = 0; i < 10; i++) socket.emit('input:tap', { x: 1, y: 2 });
      expect(await socket.waitForDisconnect()).toBe('io server disconnect');
      expect(stack.logText()).toContain('too_many_violations');
    });

    it('a ping with a payload is a violation too', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      for (let i = 0; i < 25; i++) socket.emit('ping', { sneaky: true });
      expect(await socket.waitForDisconnect()).toBe('io server disconnect');
    });

    it('closes a connection that sends a message larger than the 64 KB buffer', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      socket.emit('ping', 'x'.repeat(80_000));
      expect(await socket.waitForDisconnect()).not.toBe('io client disconnect');
      expect(socket.connected).toBe(false);
    });

    it('a heartbeat catches a device that was removed while its disconnect never arrived', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      await settled(socket);

      // Remove the device WITHOUT publishing the disconnect (as if Redis had dropped it).
      await stack.prisma.device.update({
        where: { id: user.device.id },
        data: { revokedAt: new Date() },
      });
      await stack.redisClient.del(`device-status:${user.device.id}`);
      expect(socket.connected).toBe(true);

      socket.emit('ping');
      expect(await socket.waitForDisconnect(3_000)).toBe('io server disconnect');
    });

    it('a heartbeat catches a user that was suspended', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(user.accessToken);
      await settled(socket);
      await stack.prisma.user.update({
        where: { id: user.user.id },
        data: { status: 'suspended' },
      });
      await stack.redisClient.del(`user-status:${user.user.id}`);

      socket.emit('ping');
      expect(await socket.waitForDisconnect(3_000)).toBe('io server disconnect');
    });
  });

  it('a device removed while its socket is being set up is closed right after it joins', async () => {
    // The handshake looked first and the device was fine. A removal that commits after that has
    // also published its disconnect, perhaps before the socket was in its room: so the server
    // looks once more after joining. Here the second look finds the device gone.
    const user = await stack.client.signUpWithDevice();
    const ticket = await fetchTicket(stack, user.accessToken);
    const devices = node.app.get(DeviceStatusService, { strict: false });
    const spy = vi.spyOn(devices, 'isActive').mockResolvedValueOnce(true).mockResolvedValue(false);
    try {
      const socket = await open({ ticket });
      expect(await socket.waitForDisconnect(3_000)).toBe('io server disconnect');
      // It never announced itself as online.
      expect(socket.eventsNamed('device:presence')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('knows which of two users a socket belongs to (rooms are derived from the ticket)', async () => {
    const [a, b] = [await stack.client.signUpWithDevice(), await stack.client.signUpWithDevice()];
    const socketA = await connect(a.accessToken);
    const socketB = await connect(b.accessToken);
    // A device id that is not theirs, offered by a client, changes nothing: the server never reads it.
    socketA.emit('ping', { deviceId: b.device.id, userId: randomUUID() });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      socketB.eventsNamed('device:presence').every(([payload]) => {
        return (payload as { deviceId: string }).deviceId !== a.device.id;
      }),
    ).toBe(true);
  });
});
