import type { IncomingMessage } from 'node:http';
import type { Logger } from 'pino';
import type { DeviceStatusService } from '../../devices/device-status.service.js';
import type { UserStatusService } from '../../users/user-status.service.js';
import { TICKET_FORMAT, type TicketClaim, type TicketStore } from '../ticket.store.js';

/** The only two messages a client ever sees when a handshake fails. */
export const HANDSHAKE_UNAUTHORIZED = 'unauthorized';
/** Redis or Postgres could not answer: the app backs off and retries with a new ticket. */
export const HANDSHAKE_UNAVAILABLE = 'unavailable';

/**
 * Query parameters that would put a credential in the URL. URLs end up in proxy logs, so a
 * handshake that carries one is refused outright, even if it would otherwise be valid.
 */
const FORBIDDEN_QUERY_PARAMETERS = ['token', 'access_token', 'ticket'] as const;

export function carriesCredentialInUrl(url: string | undefined): boolean {
  if (url === undefined) return false;
  const query = url.split('?', 2)[1];
  if (query === undefined) return false;
  const parameters = new URLSearchParams(query);
  return FORBIDDEN_QUERY_PARAMETERS.some((name) => parameters.has(name));
}

/**
 * Engine.IO's `allowRequest` hook: runs on the HTTP upgrade, before any Socket.IO packet. A request
 * with a credential in the URL is answered `403` and never becomes a socket.
 */
export function allowRequest(
  request: IncomingMessage,
  callback: (error: string | null | undefined, success: boolean) => void,
): void {
  if (carriesCredentialInUrl(request.url)) {
    callback('credential in url', false);
    return;
  }
  callback(null, true);
}

export type HandshakeIdentity = TicketClaim;

type HandshakeSocket = {
  handshake: { auth: Record<string, unknown> | undefined };
  data: { actor?: HandshakeIdentity };
};

export type HandshakeDeps = {
  tickets: Pick<TicketStore, 'consume'>;
  devices: Pick<DeviceStatusService, 'isActive'>;
  users: Pick<UserStatusService, 'isActive'>;
  logger: Logger;
};

/**
 * The Socket.IO handshake middleware.
 *
 * The identity of a socket comes from one place only: a ticket that the API issued to an
 * authenticated, device-bound caller. The ticket is consumed first (single use), then the device
 * and the user are checked against the database state, so a ticket fetched just before a removal
 * or a suspension does not open a socket.
 *
 * Every refusal is the same opaque `unauthorized`; if a dependency cannot answer the handshake
 * fails closed with `unavailable`, never "allowed".
 */
export function createHandshakeMiddleware(
  deps: HandshakeDeps,
): (socket: HandshakeSocket, next: (error?: Error) => void) => Promise<void> {
  return async (socket, next) => {
    try {
      const ticket: unknown = socket.handshake.auth?.['ticket'];
      if (typeof ticket !== 'string' || !TICKET_FORMAT.test(ticket)) {
        next(new Error(HANDSHAKE_UNAUTHORIZED));
        return;
      }

      const claim = await deps.tickets.consume(ticket);
      if (claim === null) {
        next(new Error(HANDSHAKE_UNAUTHORIZED));
        return;
      }

      const [deviceActive, userActive] = await Promise.all([
        deps.devices.isActive(claim.deviceId),
        deps.users.isActive(claim.userId),
      ]);
      if (!deviceActive || !userActive) {
        next(new Error(HANDSHAKE_UNAUTHORIZED));
        return;
      }

      socket.data.actor = { userId: claim.userId, deviceId: claim.deviceId };
      next();
    } catch (error) {
      deps.logger.warn({ name: (error as Error).name }, 'handshake failed closed');
      next(new Error(HANDSHAKE_UNAVAILABLE));
    }
  };
}
