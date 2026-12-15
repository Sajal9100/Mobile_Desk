import { describe, expect, it } from 'vitest';
import { parsePingArgs } from '../../src/modules/realtime/gateway/inbound-events.js';
import {
  EVENT_LIMIT,
  SocketLimits,
  VIOLATION_LIMIT,
} from '../../src/modules/realtime/gateway/socket-limits.js';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe('SocketLimits', () => {
  it('states the limits of the brief: 50 events per 10 s, 20 violations per minute', () => {
    expect(EVENT_LIMIT).toEqual({ max: 50, windowMs: 10_000 });
    expect(VIOLATION_LIMIT).toEqual({ max: 20, windowMs: 60_000 });
  });

  it('allows exactly 50 events in a window and refuses the 51st', () => {
    const time = clock();
    const limits = new SocketLimits(time.now);
    for (let i = 1; i <= 50; i++) expect(limits.allowEvent(), `event ${i}`).toBe(true);
    expect(limits.allowEvent()).toBe(false);
    expect(limits.allowEvent()).toBe(false);
  });

  it('starts a new window after 10 s', () => {
    const time = clock();
    const limits = new SocketLimits(time.now);
    for (let i = 0; i < 51; i++) limits.allowEvent();
    expect(limits.allowEvent()).toBe(false);

    time.advance(9_999);
    expect(limits.allowEvent()).toBe(false);
    time.advance(1);
    expect(limits.allowEvent()).toBe(true);
  });

  it('allows 20 violations in a minute and refuses the 21st', () => {
    const time = clock();
    const limits = new SocketLimits(time.now);
    for (let i = 1; i <= 20; i++) expect(limits.allowViolation(), `violation ${i}`).toBe(true);
    expect(limits.allowViolation()).toBe(false);

    time.advance(60_000);
    expect(limits.allowViolation()).toBe(true);
  });

  it('counts events and violations separately', () => {
    const limits = new SocketLimits(clock().now);
    for (let i = 0; i < 21; i++) limits.allowViolation();
    expect(limits.allowEvent()).toBe(true);
  });
});

describe('parsePingArgs', () => {
  it('accepts no arguments', () => {
    expect(parsePingArgs([])).toEqual({ ok: true, ack: undefined });
  });

  it('accepts one acknowledgement callback and hands it back', () => {
    const ack = () => undefined;
    expect(parsePingArgs([ack])).toEqual({ ok: true, ack });
  });

  it.each<[string, unknown[]]>([
    ['an object', [{ deviceId: 'x' }]],
    ['a string', ['hello']],
    ['null', [null]],
    ['a callback and something else', [() => undefined, 1]],
    ['two things', [1, 2]],
    ['something before the callback', ['x', () => undefined]],
  ])('refuses %s', (_label, args) => {
    expect(parsePingArgs(args)).toEqual({ ok: false });
  });
});
