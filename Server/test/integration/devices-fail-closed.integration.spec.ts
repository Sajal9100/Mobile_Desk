import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePayload, ErrorPayload } from './helpers/client.js';
import {
  connectDevice,
  connectSocket,
  fetchTicket,
  startRealtimeNode,
  type RealtimeNode,
  type TestSocket,
} from './helpers/realtime.js';
import { startStack, stopStack, waitFor, type Stack } from './helpers/stack.js';

// Needs Docker. Rule 9 for devices and realtime: when Redis cannot answer, an action that needs it
// is denied with a retryable error, nothing is "allowed on error", the data that matters stays
// consistent, and neither process crashes (an unhandled rejection from a publish would end it).

const codeOf = (response: { json: <T>() => T }) => response.json<ErrorPayload>().error.code;

type SignedUp = Awaited<ReturnType<Stack['client']['signUpWithDevice']>>;

describe('Redis is down (devices and realtime)', () => {
  let stack: Stack;
  let node: RealtimeNode;
  let main: SignedUp;
  let removable: SignedUp;
  let unbound: Awaited<ReturnType<Stack['client']['signUp']>>;
  let prefetchedTicket: string;
  let liveSocket: TestSocket;

  beforeAll(async () => {
    stack = await startStack();
    node = await startRealtimeNode(stack);
    main = await stack.client.signUpWithDevice();
    removable = await stack.client.signUpWithDevice();
    unbound = await stack.client.signUp();

    // Things prepared while Redis was still up.
    prefetchedTicket = await fetchTicket(stack, main.accessToken);
    liveSocket = await connectDevice(stack, node, removable.accessToken);
    await new Promise<void>((resolve) => liveSocket.socket.emit('ping', () => resolve()));

    await stack.redis.stop({ remove: false });
    await waitFor(
      () => stack.client.get('/ready'),
      (response) => response.status === 503,
    );
  });
  afterAll(async () => {
    liveSocket?.close();
    await node?.close();
    await stopStack(stack);
  });

  it('no ticket is issued: 503 service_unavailable', async () => {
    const response = await stack.client.post('/api/realtime/ticket', undefined, {
      token: main.accessToken,
    });
    expect(response.status).toBe(503);
    expect(codeOf(response)).toBe('service_unavailable');
    expect(response.text).not.toContain('"ticket"');
  });

  it('a handshake fails closed with "unavailable" (not "unauthorized", and never open)', async () => {
    await expect(connectSocket(node.url, { ticket: prefetchedTicket })).rejects.toThrow(
      'unavailable',
    );
    expect(node.gateway.localSocketCount()).toBe(1); // only the socket that was already there
  });

  it('a socket that is already connected is closed at its next heartbeat', async () => {
    liveSocket.emit('ping');
    expect(await liveSocket.waitForDisconnect(5_000)).toBe('io server disconnect');
  });

  it('the realtime process survives the Redis adapter failing to publish', async () => {
    // The adapter publishes every emit to Redis without handling the result. Left alone, a
    // rejected publish is an unhandled rejection and ends the process (vitest reports it as a
    // failure). Reaching into the server is the only way to emit without a working Redis.
    const { io } = node.gateway as unknown as {
      io: { to: (room: string) => { emit: (event: string, ...args: unknown[]) => boolean } };
    };
    io.to('user:nobody').emit('device:presence', { deviceId: 'x', online: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await fetch(`${node.url}/health`)).status).toBe(200);
  });

  it('device registration is denied and creates nothing', async () => {
    // (The app could not even fetch a nonce right now: that endpoint is denied too.)
    const response = await stack.client.post(
      '/api/devices/register',
      {
        name: 'Phone',
        model: 'Pixel',
        integrityToken: 'bypass-token',
        integrityNonce: 'A'.repeat(43),
      },
      { token: unbound.accessToken },
    );
    expect(response.status).toBe(503);
    expect(codeOf(response)).toBe('service_unavailable');
    expect(await stack.prisma.device.count({ where: { userId: unbound.user.id } })).toBe(0);
    // Nothing was revoked either: the sign-in is exactly as it was.
    expect(
      await stack.prisma.refreshToken.count({
        where: { userId: unbound.user.id, revokedAt: null },
      }),
    ).toBe(1);
  });

  it('the device list is still answered, with presence "unknown", so a lost phone can be found', async () => {
    const response = await stack.client.get('/api/devices', { token: main.accessToken });
    expect(response.status).toBe(200);
    const { devices } = response.json<{ devices: DevicePayload[] }>();
    expect(devices.map((device) => device.id)).toEqual([main.device.id]);
    expect(devices[0]?.status).toBe('unknown');
    expect(devices[0]?.isCurrentDevice).toBe(true);
  });

  it('renaming and setting the push token only need the database, and still work', async () => {
    const rename = await stack.client.patch(
      `/api/devices/${main.device.id}`,
      { name: 'Renamed during an outage' },
      { token: main.accessToken },
    );
    expect(rename.status).toBe(200);
    expect(rename.json<{ device: DevicePayload }>().device.status).toBe('unknown');

    const push = await stack.client.put(
      `/api/devices/${main.device.id}/push-token`,
      { fcmToken: `${'a'.repeat(40)}:push` },
      { token: main.accessToken },
    );
    expect(push.status).toBe(204);
  });

  it('a device-bound token is still decided from the database', async () => {
    expect((await stack.client.get('/api/me', { token: main.accessToken })).status).toBe(200);
  });

  it('removing a device still works: the database decides, and nothing crashes', async () => {
    const response = await stack.client.delete(`/api/devices/${removable.device.id}`, undefined, {
      token: removable.accessToken,
    });
    expect(response.status).toBe(204);

    const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: removable.device.id } });
    expect(row.revokedAt).not.toBeNull();
    expect(
      await stack.prisma.refreshToken.count({
        where: { deviceId: removable.device.id, revokedAt: null },
      }),
    ).toBe(0);

    // Its access token is dead although Redis (the status cache) cannot say so: the guard asks
    // the database instead.
    expect((await stack.client.get('/api/me', { token: removable.accessToken })).status).toBe(401);
    // The API survived the failed disconnect publish.
    expect((await stack.client.get('/health')).status).toBe(200);
  });
});
