import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FCM_TTL_MS, FcmPushClient } from '../../src/modules/push/fcm-push-client.js';
import { DisabledPushClient } from '../../src/modules/push/push-client.js';

// firebase-admin is mocked: no test talks to Google.
const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  cert: vi.fn((account: unknown) => ({ credential: account })),
  initializeApp: vi.fn(() => ({ name: 'mobiledesk-push' })),
}));

vi.mock('firebase-admin/app', () => ({
  cert: mocks.cert,
  initializeApp: mocks.initializeApp,
}));
vi.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ send: mocks.send }),
}));

const ACCOUNT = {
  type: 'service_account' as const,
  project_id: 'mobiledesk-test',
  client_email: 'push@mobiledesk-test.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nSENTINEL_KEY_MATERIAL\n-----END PRIVATE KEY-----\n',
};
const TOKEN = 'SENTINEL_FCM_TOKEN_9f3c:APA91bExample';

function firebaseError(code: string, message = `error about ${TOKEN}`) {
  return Object.assign(new Error(message), { code });
}

describe('FcmPushClient', () => {
  beforeEach(() => {
    mocks.send.mockReset();
    mocks.cert.mockClear();
    mocks.initializeApp.mockClear();
  });

  it('starts the Firebase app from the validated service account, under its own app name', () => {
    new FcmPushClient(ACCOUNT);
    expect(mocks.cert).toHaveBeenCalledWith({
      projectId: ACCOUNT.project_id,
      clientEmail: ACCOUNT.client_email,
      privateKey: ACCOUNT.private_key,
    });
    expect(mocks.initializeApp).toHaveBeenCalledWith(expect.anything(), 'mobiledesk-push');
  });

  it('sends a DATA-ONLY, high-priority message that Google drops after 60 s', async () => {
    mocks.send.mockResolvedValue('projects/x/messages/1');
    const client = new FcmPushClient(ACCOUNT);

    const result = await client.send(TOKEN, { type: 'test' });

    expect(result).toEqual({ ok: true });
    expect(FCM_TTL_MS).toBe(60_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const message = mocks.send.mock.calls[0]?.[0] as Record<string, unknown>;
    // toStrictEqual: any extra key (above all a `notification` block) fails the test.
    expect(message).toStrictEqual({
      token: TOKEN,
      data: { type: 'test' },
      android: { priority: 'high', ttl: 60_000 },
    });
    expect('notification' in message).toBe(false);
  });

  it('passes the data through untouched: only what the caller gave, no extras', async () => {
    mocks.send.mockResolvedValue('ok');
    const data = { type: 'session_request', sessionId: '3f2c9d1e-0000-4000-8000-000000000001' };
    await new FcmPushClient(ACCOUNT).send(TOKEN, data);
    expect((mocks.send.mock.calls[0]?.[0] as { data: unknown }).data).toEqual(data);
  });

  it.each([
    ['messaging/registration-token-not-registered', 'invalid_token'],
    ['messaging/invalid-registration-token', 'invalid_token'],
    ['messaging/server-unavailable', 'transient'],
    ['messaging/internal-error', 'transient'],
    ['messaging/message-rate-exceeded', 'transient'],
    ['messaging/device-message-rate-exceeded', 'transient'],
    ['messaging/third-party-auth-error', 'transient'],
    // A bad request of ours says nothing about the phone: never clear a token for it.
    ['messaging/invalid-argument', 'transient'],
    ['messaging/invalid-payload', 'transient'],
    ['app/network-error', 'transient'],
    ['something/unheard-of', 'transient'],
  ])('maps the FCM error %s to %s', async (code, reason) => {
    mocks.send.mockRejectedValue(firebaseError(code));
    const result = await new FcmPushClient(ACCOUNT).send(TOKEN, { type: 'test' });
    expect(result).toEqual({ ok: false, reason, code });
  });

  it('an error without a code is transient, and nothing about it is returned but "unknown"', async () => {
    mocks.send.mockRejectedValue(new Error(`socket hang up for ${TOKEN}`));
    const result = await new FcmPushClient(ACCOUNT).send(TOKEN, { type: 'test' });
    expect(result).toEqual({ ok: false, reason: 'transient', code: 'unknown' });
  });

  it('never returns the token or the error text, even when Firebase quotes the token', async () => {
    mocks.send.mockRejectedValue(firebaseError('messaging/invalid-registration-token'));
    const result = await new FcmPushClient(ACCOUNT).send(TOKEN, { type: 'test' });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('SENTINEL_KEY_MATERIAL');
  });
});

describe('DisabledPushClient', () => {
  it('is not enabled and sends nothing', async () => {
    const client = new DisabledPushClient();
    expect(client.enabled).toBe(false);
    expect(await client.send()).toMatchObject({ ok: false });
  });
});
