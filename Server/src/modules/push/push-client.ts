/**
 * The seam between the server and Firebase. Everything above it deals in "send this data to this
 * token"; everything below is `firebase-admin`. Tests replace it, so no test talks to Google.
 */

export type PushSendResult =
  | { ok: true }
  /** The token is dead (the app was uninstalled, or the token was rotated): clear it, do not retry. */
  | { ok: false; reason: 'invalid_token'; code: string }
  /** Google or the network had a problem: retrying later may work. */
  | { ok: false; reason: 'transient'; code: string };

export interface PushClient {
  /** True when messages can actually be sent (Firebase credentials are configured). */
  readonly enabled: boolean;
  /**
   * Sends a DATA-ONLY message (no `notification` block, so the phone's app decides what to show),
   * high priority, discarded by Google after 60 s: a request that old has expired anyway.
   * Never throws for a Firebase error: the result says what happened. The token is never logged.
   */
  send(token: string, data: Record<string, string>): Promise<PushSendResult>;
}

export const PUSH_CLIENT = Symbol('PUSH_CLIENT');

/** Used when no Firebase credentials are configured (local development). */
export class DisabledPushClient implements PushClient {
  readonly enabled = false;

  send(): Promise<PushSendResult> {
    return Promise.resolve({ ok: false, reason: 'transient', code: 'push/disabled' });
  }
}
