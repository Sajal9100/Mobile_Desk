import { z } from 'zod';

/**
 * What a push message may carry. A closed list, not a free-form map: a push passes through
 * Google's servers and sits on a lock screen, so it carries a type and opaque ids and nothing a
 * person could read (no names, no emails, no messages). A new kind of push is a new entry here and
 * a decision in the phase that adds it.
 */
export const pushPayloadSchema = z.discriminatedUnion('type', [
  /** `POST /api/dev/push-test`: proves a backgrounded phone can be woken. */
  z.strictObject({ type: z.literal('test') }),
  /** Phase 4: a request is waiting for this device. The app fetches the details itself. */
  z.strictObject({ type: z.literal('session_request'), sessionId: z.uuid() }),
]);

export type PushPayload = z.infer<typeof pushPayloadSchema>;

/** FCM data values must all be strings. Every key of the payload goes through unchanged. */
export function toFcmData(payload: PushPayload): Record<string, string> {
  return { ...payload };
}
