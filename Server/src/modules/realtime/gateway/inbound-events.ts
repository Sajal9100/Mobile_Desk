/**
 * The inbound events this server understands. Anything else is ignored and counted as a violation
 * (more than 20 a minute disconnects the socket). Later phases add their events here
 * (`webrtc:*` in Phase 5), each with its own zod schema.
 */
export const INBOUND_EVENTS: ReadonlySet<string> = new Set(['ping']);

export type PingArgs = { ok: true; ack: (() => void) | undefined } | { ok: false };

/**
 * `ping` carries no payload. A client may pass an acknowledgement callback (Socket.IO appends it as
 * the last argument), which the server calls with no arguments; anything else is invalid.
 */
export function parsePingArgs(args: readonly unknown[]): PingArgs {
  if (args.length === 0) return { ok: true, ack: undefined };
  const [only] = args;
  if (args.length === 1 && typeof only === 'function') {
    return { ok: true, ack: only as () => void };
  }
  return { ok: false };
}
