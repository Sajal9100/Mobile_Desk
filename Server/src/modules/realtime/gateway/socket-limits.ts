/**
 * Per-socket abuse limits, kept in the memory of the realtime instance that holds the socket.
 * A socket lives on exactly one instance, so nothing needs to be shared through Redis.
 */

/** At most 50 inbound events of any kind per 10 s; more and the socket is disconnected. */
export const EVENT_LIMIT = { max: 50, windowMs: 10_000 } as const;
/** At most 20 unknown or invalid events per minute; more and the socket is disconnected. */
export const VIOLATION_LIMIT = { max: 20, windowMs: 60_000 } as const;

/** A fixed-window counter: `hit()` is true while the window's count is within `max`. */
class WindowCounter {
  private count = 0;
  private windowStart: number;

  constructor(
    private readonly limit: { readonly max: number; readonly windowMs: number },
    private readonly clock: () => number,
  ) {
    this.windowStart = clock();
  }

  hit(): boolean {
    const now = this.clock();
    if (now - this.windowStart >= this.limit.windowMs) {
      this.windowStart = now;
      this.count = 0;
    }
    this.count += 1;
    return this.count <= this.limit.max;
  }
}

export class SocketLimits {
  private readonly events: WindowCounter;
  private readonly violations: WindowCounter;

  /** `clock` is injectable so the tests need no real waiting. */
  constructor(clock: () => number = Date.now) {
    this.events = new WindowCounter(EVENT_LIMIT, clock);
    this.violations = new WindowCounter(VIOLATION_LIMIT, clock);
  }

  /** Counts one inbound event. False: the socket is flooding and must be disconnected. */
  allowEvent(): boolean {
    return this.events.hit();
  }

  /** Counts one unknown or invalid event. False: too many, the socket must be disconnected. */
  allowViolation(): boolean {
    return this.violations.hit();
  }
}
