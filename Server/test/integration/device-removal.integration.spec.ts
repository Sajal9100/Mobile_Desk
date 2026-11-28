import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePayload, ErrorPayload } from './helpers/client.js';
import {
  connectDevice,
  connectSocket,
  fetchTicket,
  startRealtimeNode,
  type RealtimeNode,
  type TestSocket,
} from './helpers/realtime.js';
import { startStack, stopStack, type Stack } from './helpers/stack.js';

// Needs Docker. Everything that must close a socket does, within 2 s, on every instance.

type Presence = { deviceId: string; online: boolean };

/** The brief's bound: a removed device is disconnected within 2 seconds. */
const WITHIN_MS = 2_000;

describe('forced disconnects', () => {
  let stack: Stack;
  let nodeA: RealtimeNode;
  let nodeB: RealtimeNode;
  const opened: TestSocket[] = [];

  beforeAll(async () => {
    stack = await startStack();
    nodeA = await startRealtimeNode(stack);
    nodeB = await startRealtimeNode(stack);
  });
  afterAll(async () => {
    await Promise.allSettled([nodeA?.close(), nodeB?.close()]);
    await stopStack(stack);
  });
  afterEach(() => {
    for (const socket of opened.splice(0)) socket.close();
  });

  const errorCode = (response: { json: <T>() => T }) => response.json<ErrorPayload>().error.code;

  /** Connected, and the server's setup has finished (it answers a ping only after that). */
  async function connect(node: RealtimeNode, accessToken: string): Promise<TestSocket> {
    const socket = await connectDevice(stack, node, accessToken);
    opened.push(socket);
    await new Promise<void>((resolve) => socket.socket.emit('ping', () => resolve()));
    return socket;
  }

  async function userWithTwoDevices() {
    const first = await stack.client.signUpWithDevice();
    const again = (await stack.client.login(first.user.email, first.password)).json<{
      accessToken: string;
      refreshToken: string;
    }>();
    const second = await stack.client.registerDeviceFor(
      { ...again, user: first.user },
      { name: 'Second phone' },
    );
    return { first, second };
  }

  /** Both sockets are closed by the server, and how long that took (ms). */
  async function closedWithin(sockets: TestSocket[], since: number): Promise<number> {
    const reasons = await Promise.all(sockets.map((socket) => socket.waitForDisconnect(WITHIN_MS)));
    for (const reason of reasons) expect(reason).toBe('io server disconnect');
    return Date.now() - since;
  }

  describe('removing a device', () => {
    it('removing a device from ANOTHER phone disconnects it on every instance within 2 s, and it cannot come back', async () => {
      const { first, second } = await userWithTwoDevices();
      // The same device holds a socket on each instance; the other phone watches presence.
      const onA = await connect(nodeA, first.accessToken);
      const onB = await connect(nodeB, first.accessToken);
      const watcher = await connect(nodeA, second.accessToken);
      const oldTicket = await fetchTicket(stack, first.accessToken);

      const started = Date.now();
      const removal = await stack.client.delete(`/api/devices/${first.device.id}`, undefined, {
        token: second.accessToken,
      });
      expect(removal.status).toBe(204);
      expect(await closedWithin([onA, onB], started)).toBeLessThan(WITHIN_MS);

      // The user's other phone is told it went offline.
      await watcher.waitForEvent(
        'device:presence',
        ([payload]) =>
          (payload as Presence).deviceId === first.device.id && !(payload as Presence).online,
      );

      // It cannot return: no ticket, no refresh, an old ticket is refused, the token is dead.
      const ticket = await stack.client.post('/api/realtime/ticket', undefined, {
        token: first.accessToken,
      });
      expect(ticket.status).toBe(401);
      const refresh = await stack.client.refresh(first.refreshToken);
      expect(refresh.status).toBe(401);
      expect(errorCode(refresh)).toBe('invalid_refresh_token');
      await expect(connectSocket(nodeA.url, { ticket: oldTicket })).rejects.toThrow('unauthorized');
      expect((await stack.client.get('/api/me', { token: first.accessToken })).status).toBe(401);

      // The other phone stays connected and its list no longer shows the removed device.
      expect(watcher.connected).toBe(true);
      const list = await stack.client.get('/api/devices', { token: second.accessToken });
      expect(list.json<{ devices: DevicePayload[] }>().devices.map((d) => d.id)).toEqual([
        second.device.id,
      ]);
    });

    it('removing the device a phone is using is a logout: its own socket closes within 2 s', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(nodeB, user.accessToken);

      const started = Date.now();
      const removal = await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      expect(removal.status).toBe(204);
      expect(await closedWithin([socket], started)).toBeLessThan(WITHIN_MS);
    });

    it("another of the user's devices is not disconnected", async () => {
      const { first, second } = await userWithTwoDevices();
      const keep = await connect(nodeA, first.accessToken);
      const gone = await connect(nodeB, second.accessToken);

      await stack.client.delete(`/api/devices/${second.device.id}`, undefined, {
        token: first.accessToken,
      });
      await gone.waitForDisconnect(WITHIN_MS);
      await delay(400);
      expect(keep.connected).toBe(true);
    });

    it("a removed device's presence ends and lastSeenAt is recorded", async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(nodeA, user.accessToken);
      await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      await socket.waitForDisconnect(WITHIN_MS);
      await delay(300);
      expect(await stack.redisClient.exists(`presence:${user.device.id}`)).toBe(0);
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.lastSeenAt).not.toBeNull();
    });
  });

  describe('the other things that end a session', () => {
    it("logout closes the device's sockets", async () => {
      const user = await stack.client.signUpWithDevice();
      const onA = await connect(nodeA, user.accessToken);
      const onB = await connect(nodeB, user.accessToken);

      const started = Date.now();
      expect((await stack.client.logout(user.refreshToken)).status).toBe(204);
      expect(await closedWithin([onA, onB], started)).toBeLessThan(WITHIN_MS);
    });

    it('refresh-token reuse closes the sockets of the device', async () => {
      const user = await stack.client.signUpWithDevice();
      const socket = await connect(nodeA, user.accessToken);

      expect((await stack.client.refresh(user.refreshToken)).status).toBe(200);
      const started = Date.now();
      const reuse = await stack.client.refresh(user.refreshToken); // the old token again: a thief?
      expect(reuse.status).toBe(401);
      expect(errorCode(reuse)).toBe('refresh_reuse_detected');
      expect(await closedWithin([socket], started)).toBeLessThan(WITHIN_MS);
    });

    it('account deletion closes every socket of the user, on every device and instance', async () => {
      const { first, second } = await userWithTwoDevices();
      const phone = await connect(nodeA, first.accessToken);
      const tablet = await connect(nodeB, second.accessToken);
      const bystander = await stack.client.signUpWithDevice();
      const bystanderSocket = await connect(nodeA, bystander.accessToken);

      const started = Date.now();
      const response = await stack.client.delete(
        '/api/account',
        { password: first.password },
        { token: first.accessToken },
      );
      expect(response.status).toBe(204);
      expect(await closedWithin([phone, tablet], started)).toBeLessThan(WITHIN_MS);
      await delay(300);
      expect(bystanderSocket.connected).toBe(true);
    });
  });

  it('the removal does not wait for sockets: it answers 204 even if a socket is slow to close', async () => {
    // Many connections on both instances; the request must not take longer than usual.
    const user = await stack.client.signUpWithDevice();
    const sockets: TestSocket[] = [];
    for (let i = 0; i < 6; i++)
      sockets.push(await connect(i % 2 === 0 ? nodeA : nodeB, user.accessToken));

    const started = Date.now();
    const removal = await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
      token: user.accessToken,
    });
    expect(removal.status).toBe(204);
    expect(Date.now() - started).toBeLessThan(WITHIN_MS);
    expect(await closedWithin(sockets, started)).toBeLessThan(WITHIN_MS);
  });
});
