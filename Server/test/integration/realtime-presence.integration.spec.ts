import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PRESENCE_TTL_MS } from '../../src/modules/realtime/presence.service.js';
import type { DevicePayload } from './helpers/client.js';
import {
  connectDevice,
  startRealtimeNode,
  type RealtimeNode,
  type TestSocket,
} from './helpers/realtime.js';
import { startStack, stopStack, waitFor, type Stack } from './helpers/stack.js';

// Needs Docker. Presence with TWO realtime instances sharing one Redis and one Postgres, which is
// how production runs (the Redis adapter joins them).

type Presence = { deviceId: string; online: boolean };

describe('presence across two realtime instances', () => {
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

  /**
   * Connects, then waits for one acknowledged heartbeat. The server answers a ping only after the
   * connection's setup (rooms, presence, lastSeenAt, status check) has finished, so from here on
   * the device is reliably online. A client's own "connected" arrives a few milliseconds earlier.
   */
  async function connect(node: RealtimeNode, accessToken: string): Promise<TestSocket> {
    const socket = await connectDevice(stack, node, accessToken);
    opened.push(socket);
    await heartbeat(socket);
    return socket;
  }

  /** A user with two registered devices: the second one signs in again and registers. */
  async function userWithTwoDevices() {
    const first = await stack.client.signUpWithDevice();
    const again = (await stack.client.login(first.user.email, first.password)).json<{
      accessToken: string;
      refreshToken: string;
    }>();
    const second = await stack.client.registerDeviceFor(
      { ...again, user: first.user },
      {
        name: 'Second phone',
      },
    );
    return { first, second };
  }

  const statusOf = async (token: string, deviceId: string): Promise<string | undefined> => {
    const response = await stack.client.get('/api/devices', { token });
    return response.json<{ devices: DevicePayload[] }>().devices.find((d) => d.id === deviceId)
      ?.status;
  };

  const presenceOf = (socket: TestSocket, deviceId: string, online: boolean): unknown[][] =>
    socket.eventsNamed('device:presence').filter(([payload]) => {
      const event = payload as Presence;
      return event.deviceId === deviceId && event.online === online;
    });

  /** A heartbeat the server has fully processed (the acknowledgement comes after it). */
  const heartbeat = (socket: TestSocket): Promise<void> =>
    new Promise((resolve) => {
      socket.socket.emit('ping', () => resolve());
    });

  it('a device is online while it is connected and offline after it disconnects', async () => {
    const user = await stack.client.signUpWithDevice();
    expect(await statusOf(user.accessToken, user.device.id)).toBe('offline');

    const socket = await connect(nodeA, user.accessToken);
    expect(await statusOf(user.accessToken, user.device.id)).toBe('online');

    socket.close();
    await waitFor(
      () => statusOf(user.accessToken, user.device.id),
      (status) => status === 'offline',
    );
    expect(await statusOf(user.accessToken, user.device.id)).toBe('offline');
  });

  it('sets lastSeenAt when a device connects and again when it goes offline', async () => {
    const user = await stack.client.signUpWithDevice();
    const read = async () =>
      (await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } })).lastSeenAt;
    expect(await read()).toBeNull();

    const socket = await connect(nodeA, user.accessToken);
    const connectedAt = await read();
    expect(connectedAt).not.toBeNull();

    await delay(50);
    socket.close();
    await waitFor(read, (value) => value !== null && value > (connectedAt as Date));
    expect((await read()) as Date).toBeInstanceOf(Date);
    expect(((await read()) as Date).getTime()).toBeGreaterThan((connectedAt as Date).getTime());
  });

  it("an event crosses instances: a device on instance A hears the user's device on instance B", async () => {
    const { first, second } = await userWithTwoDevices();
    const onA = await connect(nodeA, first.accessToken);
    const onB = await connect(nodeB, second.accessToken);

    // B connected after A: A learns about it through the Redis adapter.
    await onA.waitForEvent(
      'device:presence',
      ([payload]) =>
        (payload as Presence).deviceId === second.device.id && (payload as Presence).online,
    );
    expect(await statusOf(first.accessToken, second.device.id)).toBe('online');

    onB.close();
    await onA.waitForEvent(
      'device:presence',
      ([payload]) =>
        (payload as Presence).deviceId === second.device.id && !(payload as Presence).online,
    );
    expect(await statusOf(first.accessToken, second.device.id)).toBe('offline');
  });

  it('a device with sockets on BOTH instances is offline only after the last one leaves', async () => {
    const { first, second } = await userWithTwoDevices();
    const watcher = await connect(nodeA, second.accessToken);
    const onA = await connect(nodeA, first.accessToken);
    const onB = await connect(nodeB, first.accessToken);
    await watcher.waitForEvent('device:presence', ([p]) => (p as Presence).online);

    // Exactly one "online" for the device, although two sockets came up.
    await delay(300);
    expect(presenceOf(watcher, first.device.id, true)).toHaveLength(1);

    onA.close();
    await delay(600);
    expect(presenceOf(watcher, first.device.id, false)).toHaveLength(0);
    expect(await statusOf(second.accessToken, first.device.id)).toBe('online');

    onB.close();
    await watcher.waitForEvent(
      'device:presence',
      ([p]) => (p as Presence).deviceId === first.device.id && !(p as Presence).online,
    );
    expect(presenceOf(watcher, first.device.id, false)).toHaveLength(1);
    expect(await statusOf(second.accessToken, first.device.id)).toBe('offline');
  });

  it("presence events go to the user's own sockets only", async () => {
    const mine = await userWithTwoDevices();
    const stranger = await stack.client.signUpWithDevice();
    const strangerSocket = await connect(nodeB, stranger.accessToken);
    const watcher = await connect(nodeA, mine.second.accessToken);

    const socket = await connect(nodeA, mine.first.accessToken);
    await watcher.waitForEvent(
      'device:presence',
      ([p]) => (p as Presence).deviceId === mine.first.device.id,
    );
    socket.close();
    await watcher.waitForEvent('device:presence', ([p]) => !(p as Presence).online);

    expect(
      strangerSocket
        .eventsNamed('device:presence')
        .some(([p]) => (p as Presence).deviceId !== stranger.device.id),
    ).toBe(false);
  });

  it('a heartbeat refreshes the 60 s presence expiry, and the per-socket record expires with it', async () => {
    const user = await stack.client.signUpWithDevice();
    const socket = await connect(nodeA, user.accessToken);
    const presenceKey = `presence:${user.device.id}`;
    const socketKey = `socket:${socket.socket.id as string}`;

    expect(PRESENCE_TTL_MS).toBe(60_000);
    expect(await stack.redisClient.pttl(presenceKey)).toBeGreaterThan(55_000);
    expect(await stack.redisClient.pttl(presenceKey)).toBeLessThanOrEqual(60_000);
    expect(JSON.parse((await stack.redisClient.get(socketKey)) ?? 'null')).toEqual({
      userId: user.user.id,
      deviceId: user.device.id,
    });

    // Let it run down, then prove the heartbeat tops it up again.
    await stack.redisClient.pexpire(presenceKey, 5_000);
    await stack.redisClient.pexpire(socketKey, 5_000);
    await heartbeat(socket);
    expect(await stack.redisClient.pttl(presenceKey)).toBeGreaterThan(50_000);
    expect(await stack.redisClient.pttl(socketKey)).toBeGreaterThan(50_000);

    socket.close();
    await waitFor(
      () => stack.redisClient.exists(socketKey),
      (exists) => exists === 0,
    );
    expect(await stack.redisClient.exists(socketKey)).toBe(0);
  });

  it('members left by a crashed instance are ignored, and cleaned up by the next connection', async () => {
    const user = await stack.client.signUpWithDevice();
    const key = `presence:${user.device.id}`;
    // A socket of an instance that died two minutes ago: it never sent a disconnect.
    await stack.redisClient.zadd(key, Date.now() - 120_000, 'dead-socket');
    await stack.redisClient.pexpire(key, 60_000);
    expect(await statusOf(user.accessToken, user.device.id)).toBe('offline');

    const socket = await connect(nodeB, user.accessToken);
    expect(await statusOf(user.accessToken, user.device.id)).toBe('online');
    expect(await stack.redisClient.zrange(key, 0, -1)).toEqual([socket.socket.id]);
  });

  it('a heartbeat announces the device again when its presence expired while the socket stayed open', async () => {
    const { first, second } = await userWithTwoDevices();
    const watcher = await connect(nodeA, second.accessToken);
    const socket = await connect(nodeB, first.accessToken);
    await watcher.waitForEvent(
      'device:presence',
      ([p]) => (p as Presence).deviceId === first.device.id,
    );
    expect(presenceOf(watcher, first.device.id, true)).toHaveLength(1);

    // Redis forgot the device (a flush, a failover): the socket itself is fine.
    await stack.redisClient.del(`presence:${first.device.id}`);
    expect(await statusOf(second.accessToken, first.device.id)).toBe('offline');

    await heartbeat(socket);
    await waitFor(
      () => Promise.resolve(presenceOf(watcher, first.device.id, true).length),
      (count) => count === 2,
    );
    expect(await statusOf(second.accessToken, first.device.id)).toBe('online');
  });
});
