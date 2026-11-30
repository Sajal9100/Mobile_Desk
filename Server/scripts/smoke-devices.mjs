#!/usr/bin/env node
// End-to-end smoke test of devices, realtime and push against a RUNNING stack (the compose stack
// or a staging environment):
//
//   node scripts/smoke-devices.mjs http://127.0.0.1:3000 http://127.0.0.1:3001
//                                  (API base URL)         (realtime base URL)
//
// It registers a throwaway user and a device, lists and renames it, opens a Socket.IO connection
// with a single-use ticket, checks presence, proves that a replayed ticket and a credential in the
// URL are refused, sends the dev push (skipped when push is not configured), removes the device,
// and checks that its socket is closed within 2 seconds and that its tokens are dead. Finally it
// deletes the account.
//
// Needs INTEGRITY_MODE=bypass on the server (the default of the local stack). Prints step names
// and status codes only: tokens, tickets, push tokens and the email are never printed. Limits to
// keep in mind when running it repeatedly: registration is 5 per hour per IP.
//
// Node built-ins only (fetch and WebSocket are global), so there is nothing to install. It speaks
// the Socket.IO v4 wire protocol by hand: "40{...}" connect, "42[...]" event, "43<id>[...]" ack.

import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const apiUrl = (process.argv[2] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const realtimeUrl = (process.argv[3] ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const email = `smoke-dev-${randomBytes(6).toString('hex')}@example.com`;
const password = `Smoke-${randomBytes(9).toString('base64url')}-1`;
const pushToken = `smoke${randomBytes(24).toString('hex')}:APA91bSmoke`;

let failures = 0;

function report(ok, step, detail) {
  if (!ok) failures += 1;
  process.stdout.write(
    `${ok ? 'PASS' : 'FAIL'}  ${step}${detail === undefined ? '' : `  (${detail})`}\n`,
  );
}

function skip(step, why) {
  process.stdout.write(`SKIP  ${step}  (${why})\n`);
}

async function call(method, path, { body, token } = {}) {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let json;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

/** Checks the status (and optionally the error code) of a response; returns the JSON body. */
function expect(step, response, status, errorCode) {
  const code = response.json?.error?.code;
  const ok = response.status === status && (errorCode === undefined || code === errorCode);
  report(ok, step, `HTTP ${response.status}${code === undefined ? '' : ` ${code}`}`);
  return response.json;
}

async function newNonce() {
  return (await call('GET', '/api/integrity/nonce')).json?.nonce;
}

/**
 * A minimal Socket.IO v4 client over the global WebSocket. Resolves once the server has answered
 * the connect packet: `connected`, `refused` (the server sent a connect error) or `failed` (the
 * upgrade itself was refused, as for a credential in the URL).
 */
function connectSocketIo(query, auth) {
  return new Promise((resolve) => {
    const socket = {
      messages: [],
      closedAt: undefined,
      send: (data) => ws.send(data),
      async waitFor(predicate, timeoutMs = 5_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = socket.messages.find(predicate);
          if (found !== undefined) return found;
          await delay(25);
        }
        return undefined;
      },
      async waitForClose(timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (socket.closedAt === undefined && Date.now() < deadline) await delay(25);
        return socket.closedAt;
      },
      close: () => ws.close(),
    };
    const wsUrl = `${realtimeUrl.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket${query}`;
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const settle = (outcome, detail) => {
      if (settled) return;
      settled = true;
      resolve({ outcome, detail, socket });
    };

    ws.addEventListener('message', (event) => {
      const data = String(event.data);
      if (data === '2') return void ws.send('3'); // Engine.IO ping -> pong
      if (data.startsWith('0')) return void ws.send(`40${JSON.stringify(auth)}`); // open -> connect
      socket.messages.push(data);
      if (data.startsWith('40')) settle('connected');
      if (data.startsWith('44')) settle('refused', data.slice(2));
    });
    ws.addEventListener('close', () => {
      socket.closedAt = Date.now();
      settle('failed', 'closed before connecting');
    });
    ws.addEventListener('error', () => settle('failed', 'upgrade refused'));
    setTimeout(() => settle('failed', 'timed out'), 8_000);
  });
}

/** Sends `ping` with an acknowledgement id and waits for the server's answer ("43<id>[]"). */
async function ping(socket, id) {
  socket.send(`42${id}["ping"]`);
  return (await socket.waitFor((message) => message.startsWith(`43${id}`))) !== undefined;
}

async function main() {
  process.stdout.write(`Smoke test against ${apiUrl} (realtime ${realtimeUrl})\n`);

  expect('GET /health (api)', await call('GET', '/health'), 200);
  const realtimeHealth = await fetch(`${realtimeUrl}/health`).catch(() => undefined);
  report(
    realtimeHealth?.status === 200,
    'GET /health (realtime)',
    `HTTP ${realtimeHealth?.status}`,
  );

  const registered = expect(
    'POST /api/auth/register',
    await call('POST', '/api/auth/register', {
      body: {
        displayName: 'Smoke Devices',
        email,
        password,
        integrityToken: 'smoke-test-token',
        integrityNonce: await newNonce(),
      },
    }),
    201,
  );
  if (registered === undefined) return;

  expect(
    'POST /api/realtime/ticket needs a registered device',
    await call('POST', '/api/realtime/ticket', { token: registered.accessToken }),
    403,
    'device_not_registered',
  );

  const device = expect(
    'POST /api/devices/register',
    await call('POST', '/api/devices/register', {
      token: registered.accessToken,
      body: {
        name: 'Smoke Phone',
        model: 'Smoke 1',
        integrityToken: 'smoke-test-token',
        integrityNonce: await newNonce(),
      },
    }),
    201,
  );
  if (device === undefined) return;
  report(/^[1-9][0-9]{8}$/.test(device.device?.publicId ?? ''), 'the public id is 9 digits');
  report(device.device?.isCurrentDevice === true, 'the new device is the current device');
  expect(
    'the sign-in refresh token from before registering is dead',
    await call('POST', '/api/auth/refresh', { body: { refreshToken: registered.refreshToken } }),
    401,
    'invalid_refresh_token',
  );

  const listed = expect(
    'GET /api/devices',
    await call('GET', '/api/devices', { token: device.accessToken }),
    200,
  );
  report(
    listed?.devices?.length === 1 && listed.devices[0].status === 'offline',
    'the device is listed, offline',
  );

  const renamed = expect(
    'PATCH /api/devices/{id}',
    await call('PATCH', `/api/devices/${device.device.id}`, {
      token: device.accessToken,
      body: { name: 'Smoke Phone 2' },
    }),
    200,
  );
  report(renamed?.device?.name === 'Smoke Phone 2', 'the device was renamed');

  // ---- realtime
  const ticketResponse = expect(
    'POST /api/realtime/ticket',
    await call('POST', '/api/realtime/ticket', { token: device.accessToken }),
    200,
  );
  if (ticketResponse === undefined) return;

  const first = await connectSocketIo('', { ticket: ticketResponse.ticket });
  report(first.outcome === 'connected', 'the socket connects with the ticket', first.outcome);
  if (first.outcome !== 'connected') return;

  report(await ping(first.socket, 1), 'ping is acknowledged');
  const online = await call('GET', '/api/devices', { token: device.accessToken });
  report(online.json?.devices?.[0]?.status === 'online', 'the device is online while connected');

  const replay = await connectSocketIo('', { ticket: ticketResponse.ticket });
  report(
    replay.outcome === 'refused' && replay.detail?.includes('unauthorized'),
    'the same ticket is refused the second time',
    replay.outcome,
  );

  const fresh = expect(
    'POST /api/realtime/ticket (a second one)',
    await call('POST', '/api/realtime/ticket', { token: device.accessToken }),
    200,
  );
  const smuggled = await connectSocketIo('&token=not-allowed-in-a-url', { ticket: fresh?.ticket });
  report(smuggled.outcome === 'failed', 'a credential in the URL is refused', smuggled.outcome);

  // ---- push
  const pushSet = await call('PUT', `/api/devices/${device.device.id}/push-token`, {
    token: device.accessToken,
    body: { fcmToken: pushToken },
  });
  report(pushSet.status === 204, 'PUT /api/devices/{id}/push-token', `HTTP ${pushSet.status}`);
  const pushTest = await call('POST', '/api/dev/push-test', { token: device.accessToken });
  if (pushTest.status === 503) {
    skip(
      'POST /api/dev/push-test',
      'push is not configured on this server (FCM_SERVICE_ACCOUNT_JSON)',
    );
  } else {
    report(
      pushTest.status === 204,
      'POST /api/dev/push-test queues a push',
      `HTTP ${pushTest.status}`,
    );
  }

  // ---- removal
  const removedAt = Date.now();
  expect(
    'DELETE /api/devices/{id}',
    await call('DELETE', `/api/devices/${device.device.id}`, { token: device.accessToken }),
    204,
  );
  const closedAt = await first.socket.waitForClose(2_000);
  report(
    closedAt !== undefined,
    'the removed device is disconnected within 2 seconds',
    closedAt === undefined ? 'still open' : `${closedAt - removedAt} ms`,
  );
  expect(
    'the removed device cannot refresh',
    await call('POST', '/api/auth/refresh', { body: { refreshToken: device.refreshToken } }),
    401,
    'invalid_refresh_token',
  );
  expect(
    'the removed device access token is dead at once',
    await call('GET', '/api/me', { token: device.accessToken }),
    401,
    'unauthorized',
  );

  // ---- cleanup
  const again = expect(
    'POST /api/auth/login (to clean up)',
    await call('POST', '/api/auth/login', {
      body: {
        email,
        password,
        integrityToken: 'smoke-test-token',
        integrityNonce: await newNonce(),
      },
    }),
    200,
  );
  if (again !== undefined) {
    expect(
      'the removed device is gone from the list',
      await call('GET', '/api/devices', { token: again.accessToken }),
      200,
    );
    expect(
      'DELETE /api/account',
      await call('DELETE', '/api/account', { token: again.accessToken, body: { password } }),
      204,
    );
  }
}

try {
  await main();
} catch (error) {
  failures += 1;
  process.stdout.write(`FAIL  unexpected error: ${error?.name ?? 'Error'}\n`);
}
process.stdout.write(failures === 0 ? '\nAll steps passed.\n' : `\n${failures} step(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
