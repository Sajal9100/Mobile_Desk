import { cert, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import type { FcmServiceAccount } from '../../common/config/config.schema.js';
import type { PushClient, PushSendResult } from './push-client.js';

/** How long Google keeps trying to deliver a message to an unreachable phone. */
export const FCM_TTL_MS = 60_000;

/**
 * FCM error codes that mean the token itself is no good. Only these two clear it: every other
 * failure (quota, a Google outage, a bad request of ours) says nothing about the phone.
 */
const INVALID_TOKEN_CODES: ReadonlySet<string> = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/** The name of our Firebase app, so nothing else in the process can collide with it. */
const APP_NAME = 'mobiledesk-push';

/**
 * Sends through the Firebase Admin SDK. The service account comes from validated configuration,
 * never from a file or the environment the SDK would read on its own.
 */
export class FcmPushClient implements PushClient {
  readonly enabled = true;
  private readonly app: App;
  private readonly messaging: Messaging;

  constructor(account: FcmServiceAccount) {
    // `cert` parses the private key now, so a malformed key stops the worker at startup instead of
    // failing every push later.
    this.app = initializeApp(
      {
        credential: cert({
          projectId: account.project_id,
          clientEmail: account.client_email,
          privateKey: account.private_key,
        }),
      },
      APP_NAME,
    );
    this.messaging = getMessaging(this.app);
  }

  async send(token: string, data: Record<string, string>): Promise<PushSendResult> {
    try {
      await this.messaging.send({
        token,
        data,
        // No `notification` block: a data message wakes the app, which shows its own notification
        // with text that never travelled through Google.
        android: { priority: 'high', ttl: FCM_TTL_MS },
      });
      return { ok: true };
    } catch (error) {
      // Only the code leaves this function: Firebase messages can quote the token.
      const code = (error as { code?: unknown }).code;
      const text = typeof code === 'string' ? code : 'unknown';
      return INVALID_TOKEN_CODES.has(text)
        ? { ok: false, reason: 'invalid_token', code: text }
        : { ok: false, reason: 'transient', code: text };
    }
  }
}
