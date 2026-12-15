import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { PrismaService } from '../../common/database/prisma.service.js';
import { isUniqueViolation } from '../../common/database/unique-violation.js';
import { AppException } from '../../common/errors/app.exception.js';
import type { Actor } from '../../common/guards/actor.js';
import { requireDeviceId } from '../../common/guards/actor.js';
import { LOGGER } from '../../common/logger.module.js';
import { RateLimitService } from '../../common/rate-limit/rate-limit.service.js';
import type { components } from '../../generated/openapi.js';
import { AuditService } from '../audit/audit.service.js';
import { AccessTokenService } from '../auth/access-token.service.js';
import { RefreshTokenService } from '../auth/refresh-token.service.js';
import { IntegrityService } from '../integrity/integrity.service.js';
import { PresenceService, type PresenceStatus } from '../realtime/presence.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { DeviceStatusService } from './device-status.service.js';
import { PUBLIC_DEVICE_SELECT, toPublicDevice, type PublicDevice } from './device.mapper.js';
import type { PushTokenBody, RegisterDeviceBody, RenameDeviceBody } from './devices.schemas.js';
import { PUBLIC_ID_GENERATOR, type PublicIdGenerator } from './public-id.js';

type RegisterDeviceResponse = components['schemas']['RegisterDeviceResponse'];

/** At most this many devices that have not been removed, per user. */
export const MAX_ACTIVE_DEVICES = 10;
/** A public-id collision is a one-in-hundreds-of-millions event; five tries is more than enough. */
const MAX_REGISTER_ATTEMPTS = 5;
const ONE_HOUR = 60 * 60;

@Injectable()
export class DevicesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RefreshTokenService) private readonly refreshTokens: RefreshTokenService,
    @Inject(AccessTokenService) private readonly accessTokens: AccessTokenService,
    @Inject(IntegrityService) private readonly integrity: IntegrityService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(DeviceStatusService) private readonly deviceStatus: DeviceStatusService,
    @Inject(PresenceService) private readonly presence: PresenceService,
    @Inject(PUBLIC_ID_GENERATOR) private readonly newPublicId: PublicIdGenerator,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * Registers the caller's phone. The caller holds an access token that is not bound to a device
   * (it came from login or registration); the response replaces it with a device-bound pair.
   *
   * One transaction: the caller's refresh family is ended (under the family lock, so a second
   * registration with the same token loses), the 10-device limit is checked (under a per-user lock,
   * so concurrent registrations cannot exceed it), the device is created with a random public id,
   * and a new family bound to the device starts with the old family's expiry.
   */
  async register(actor: Actor, body: RegisterDeviceBody): Promise<RegisterDeviceResponse> {
    if (actor.deviceId !== null) {
      throw AppException.conflict('This sign-in already belongs to a device');
    }
    // Limited before the integrity check: that check spends Play Integrity quota.
    await this.rateLimit.consume('device-register:user', actor.userId, 10, ONE_HOUR);
    await this.integrity.require({
      action: 'device_register',
      nonce: body.integrityNonce,
      token: body.integrityToken,
      binding: actor.userId,
    });

    for (let attempt = 1; attempt <= MAX_REGISTER_ATTEMPTS; attempt++) {
      try {
        const created = await this.createDevice(actor, body);
        this.audit.record('device_registered', {
          userId: actor.userId,
          deviceId: created.device.id,
        });
        return {
          device: toPublicDevice(created.device, {
            status: 'offline',
            currentDeviceId: created.device.id,
          }),
          accessToken: await this.accessTokens.sign(
            actor.userId,
            created.device.id,
            created.familyId,
          ),
          refreshToken: created.refreshToken,
        };
      } catch (error) {
        // A random public id collided with an existing one (or, just as rarely, a concurrent
        // registration took the same push token). The whole transaction rolled back: try again
        // with a new id.
        if (!isUniqueViolation(error)) throw error;
        this.logger.warn({ attempt }, 'device registration hit a unique constraint, retrying');
      }
    }
    // Cannot happen with a healthy random generator. Retryable, because nothing was changed.
    throw AppException.serviceUnavailable();
  }

  /** The caller's devices that have not been removed. */
  async list(actor: Actor): Promise<{ devices: PublicDevice[] }> {
    const rows = await this.prisma.device.findMany({
      where: { userId: actor.userId, revokedAt: null },
      select: PUBLIC_DEVICE_SELECT,
      orderBy: { createdAt: 'asc' },
    });

    // Presence is a convenience on top of the registry. If Redis cannot answer, the list is still
    // returned with `unknown`, so a user can find and remove a lost phone during an outage.
    let statuses: Map<string, PresenceStatus> | undefined;
    try {
      statuses = await this.presence.statuses(rows.map((row) => row.id));
    } catch (error) {
      this.logger.warn({ name: (error as Error).name }, 'presence unavailable, listing as unknown');
    }

    return {
      devices: rows.map((row) =>
        toPublicDevice(row, {
          status: statuses === undefined ? 'unknown' : (statuses.get(row.id) ?? 'offline'),
          currentDeviceId: actor.deviceId,
        }),
      ),
    };
  }

  /** Renames a device of the caller. Someone else's device, a removed one and an unknown id are all 404. */
  async rename(
    actor: Actor,
    id: string,
    body: RenameDeviceBody,
  ): Promise<{ device: PublicDevice }> {
    const rows = await this.prisma.device.updateManyAndReturn({
      where: { id, userId: actor.userId, revokedAt: null },
      data: { name: body.name },
      select: PUBLIC_DEVICE_SELECT,
    });
    const row = rows[0];
    if (row === undefined) throw AppException.notFound();

    let status: PublicDevice['status'] = 'unknown';
    try {
      status = (await this.presence.statuses([id])).get(id) ?? 'offline';
    } catch {
      // Presence is best effort here: the rename itself succeeded.
    }
    return { device: toPublicDevice(row, { status, currentDeviceId: actor.deviceId }) };
  }

  /**
   * Removes a device of the caller: it can no longer sign in, refresh or connect, its sockets are
   * closed and it loses its push token. Removing the device the caller is using is a logout.
   *
   * Everything that matters is decided by the database in one transaction. Dropping the sockets
   * and the cached status afterwards is best effort and cannot fail the request: with Redis down
   * the device is still removed, and it is caught at its next heartbeat or request.
   */
  async remove(actor: Actor, id: string): Promise<void> {
    const removed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.device.updateMany({
        where: { id, userId: actor.userId, revokedAt: null },
        data: { revokedAt: new Date(), fcmToken: null },
      });
      if (count === 0) return false;
      await this.refreshTokens.revokeAllForDevice(tx, id);
      return true;
    });
    if (!removed) throw AppException.notFound();

    // Order matters: clear the cached status first, so a socket that connects between the commit
    // and the disconnect below is refused (or caught by the check right after connecting).
    await this.deviceStatus.invalidate(id);
    await this.realtime.disconnectDevice(id);
    this.audit.record('device_removed', {
      userId: actor.userId,
      deviceId: id,
      removedCurrentDevice: actor.deviceId === id,
    });
  }

  /**
   * Sets the push token of the caller's own device. Only the device itself may do it: `id` must be
   * the device in the access token. An FCM token belongs to one device at a time, so it is first
   * taken away from any other row that holds it (a phone that changed hands).
   */
  async setPushToken(actor: Actor, id: string, body: PushTokenBody): Promise<void> {
    const deviceId = requireDeviceId(actor);
    if (deviceId !== id) throw AppException.notFound();

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.device.updateMany({
          where: { fcmToken: body.fcmToken, NOT: { id } },
          data: { fcmToken: null },
        });
        const { count } = await tx.device.updateMany({
          where: { id, userId: actor.userId, revokedAt: null },
          data: { fcmToken: body.fcmToken },
        });
        if (count === 0) throw AppException.notFound();
      });
    } catch (error) {
      // Two devices claimed the same token at the same moment: the loser retries.
      if (isUniqueViolation(error)) throw AppException.conflict();
      throw error;
    }
  }

  private async createDevice(actor: Actor, body: RegisterDeviceBody) {
    return this.prisma.$transaction(async (tx) => {
      const { expiresAt } = await this.refreshTokens.endUnboundFamily(
        tx,
        actor.userId,
        actor.familyId,
      );

      // Serialises "count the devices, then add one" per user. Taken after the family lock; no
      // other code takes both, so the order cannot deadlock.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`devices:${actor.userId}`}, 0))`;
      const active = await tx.device.count({ where: { userId: actor.userId, revokedAt: null } });
      if (active >= MAX_ACTIVE_DEVICES) throw AppException.deviceLimitReached();

      if (body.fcmToken !== undefined) {
        await tx.device.updateMany({
          where: { fcmToken: body.fcmToken },
          data: { fcmToken: null },
        });
      }
      const device = await tx.device.create({
        data: {
          publicId: this.newPublicId(),
          userId: actor.userId,
          name: body.name,
          model: body.model,
          fcmToken: body.fcmToken ?? null,
        },
        select: PUBLIC_DEVICE_SELECT,
      });
      const family = await this.refreshTokens.issueFamily(tx, actor.userId, device.id, expiresAt);
      return { device, familyId: family.familyId, refreshToken: family.refreshToken };
    });
  }
}
