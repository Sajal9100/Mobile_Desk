import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pushPayloadSchema, toFcmData } from '../../src/modules/push/push.payload.js';

// A push passes through Google and sits on a lock screen: ids and a type, nothing readable.

describe('push payload allow-list', () => {
  it('a test push is a type and nothing else', () => {
    const payload = pushPayloadSchema.parse({ type: 'test' });
    expect(Object.keys(toFcmData(payload))).toEqual(['type']);
  });

  it('a session request is a type and an opaque session id, nothing else', () => {
    const sessionId = randomUUID();
    const payload = pushPayloadSchema.parse({ type: 'session_request', sessionId });
    const data = toFcmData(payload);
    expect(Object.keys(data).sort()).toEqual(['sessionId', 'type']);
    expect(data).toEqual({ type: 'session_request', sessionId });
  });

  it.each([
    ['an unknown type', { type: 'chat' }],
    ['a name', { type: 'session_request', sessionId: randomUUID(), controllerName: 'Alice' }],
    ['an email', { type: 'test', email: 'alice@example.com' }],
    ['a message', { type: 'test', message: 'hello' }],
    ['a session id that is not a UUID', { type: 'session_request', sessionId: 'Alice is calling' }],
    ['no session id on a session request', { type: 'session_request' }],
    ['a device name', { type: 'test', deviceName: "Alice's phone" }],
    ['no type', {}],
    ['a string instead of an object', 'test'],
  ])('refuses %s', (_label, payload) => {
    expect(pushPayloadSchema.safeParse(payload).success).toBe(false);
  });

  it('every value that reaches FCM is a string (FCM data messages allow nothing else)', () => {
    const data = toFcmData(
      pushPayloadSchema.parse({ type: 'session_request', sessionId: randomUUID() }),
    );
    for (const value of Object.values(data)) expect(typeof value).toBe('string');
  });
});
