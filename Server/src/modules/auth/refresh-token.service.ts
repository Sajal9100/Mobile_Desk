import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { newOpaqueToken, sha256Hex } from '../../common/crypto.js';
import { PrismaService } from '../../common/database/prisma.service.js';
import { AppException } from '../../common/errors/app.exception.js';
import { RateLimitService } from '../../common/rate-limit/rate-limit.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

/** A refresh-token family lives 30 days from login, whatever the activity (absolute expiry). */
export const REFRESH_FAMILY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Expired rows are kept this long (for reuse forensics) before the cleanup job deletes them. */
export const EXPIRED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type IssuedFamily = { refreshToken: string; familyId: string };
export type RotatedTokens = {
  userId: string;
  deviceId: string | null;
  familyId: string;
  refreshToken: string;
};

type LockedRow = {
  id: string;
  userId: string;
  deviceId: string | null;
  familyId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  userStatus: string;
  userDeletedAt: Date | null;
  /** Null when the token is not bound to a device, and when the device is still allowed. */
  deviceRevokedAt: Date | null;
};

/** What happened inside the transaction. Exceptions are thrown only AFTER it has committed. */
type RotationOutcome =
  | { kind: 'invalid' }
  | { kind: 'reuse'; userId: string; deviceId: string | null; familyId: string }
  | ({ kind: 'rotated' } & RotatedTokens);

@Injectable()
export class RefreshTokenService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
  ) {}

  /**
   * Starts a new family (login, register, device registration): a random token whose SHA-256 is
   * stored. The family is valid for 30 days from now, unless `expiresAt` is given: device
   * registration passes the expiry of the family it replaces, so registering never extends the
   * 30 days. Pass the transaction client to make it part of a larger unit of work.
   */
  async issueFamily(
    db: Prisma.TransactionClient,
    userId: string,
    deviceId: string | null,
    expiresAt?: Date,
  ): Promise<IssuedFamily> {
    const refreshToken = newOpaqueToken();
    const familyId = randomUUID();
    await db.refreshToken.create({
      data: {
        userId,
        deviceId,
        familyId,
        tokenHash: sha256Hex(refreshToken),
        expiresAt: expiresAt ?? new Date(Date.now() + REFRESH_FAMILY_TTL_MS),
      },
    });
    return { refreshToken, familyId };
  }

  /**
   * Device registration, first half: ends the caller's current family, which must be live and not
   * yet bound to a device. Returns the family's absolute expiry, which the device-bound family
   * inherits.
   *
   * Runs under the family lock (the same one refresh and logout take), so two registrations with
   * the same token cannot both succeed: the second sees a revoked family. A family that is unknown,
   * revoked, expired or someone else's is `401`; one that already belongs to a device is `409`.
   */
  async endUnboundFamily(
    tx: Prisma.TransactionClient,
    userId: string,
    familyId: string,
  ): Promise<{ expiresAt: Date }> {
    await this.lockFamily(tx, familyId);
    const rows = await tx.refreshToken.findMany({
      where: { familyId },
      select: { userId: true, deviceId: true, expiresAt: true, revokedAt: true },
    });
    const now = new Date();
    const first = rows[0];
    if (
      first === undefined ||
      rows.some((row) => row.userId !== userId) ||
      rows.some((row) => row.revokedAt !== null) ||
      first.expiresAt < now
    ) {
      throw AppException.unauthorized();
    }
    if (rows.some((row) => row.deviceId !== null)) {
      throw AppException.conflict('This sign-in already belongs to a device');
    }
    await tx.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: now },
    });
    return { expiresAt: first.expiresAt };
  }

  /**
   * Device removal: revokes every refresh token bound to the device.
   *
   * It takes the family locks first, like refresh and logout do. Without them a refresh that is
   * running while the device is removed could insert its successor token just after the revocation
   * and leave one live token behind (the same race Phase 2 fixed for reuse detection). Locks are
   * taken in sorted order, so two concurrent removals cannot deadlock.
   */
  async revokeAllForDevice(tx: Prisma.TransactionClient, deviceId: string): Promise<void> {
    const families = await tx.refreshToken.findMany({
      where: { deviceId },
      distinct: ['familyId'],
      select: { familyId: true },
    });
    for (const familyId of families.map((family) => family.familyId).sort()) {
      await this.lockFamily(tx, familyId);
    }
    // Read after the locks: a statement sees everything a rotation committed while we waited.
    await tx.refreshToken.updateMany({
      where: { deviceId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * Rotation with reuse detection.
   *
   * Every refresh marks the presented token used and hands out its successor in the same family.
   * Presenting a token that was already used means two parties hold it (a theft, or an app bug that
   * refreshes twice): the whole family is revoked and the caller must sign in again.
   *
   * The work runs in one transaction that first takes a per-family advisory lock and then the row
   * lock. The row lock alone is not enough: a reuse revocation running while the successor token is
   * being refreshed could miss the token that was just inserted and leave one live token behind.
   * There is deliberately no grace window for concurrent refreshes (the app single-flights them).
   */
  async rotate(rawToken: string): Promise<RotatedTokens> {
    const tokenHash = sha256Hex(rawToken);

    // Which family, for the rate limit and the lock. Unknown token: nothing to limit or lock.
    const known = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      select: { familyId: true },
    });
    if (known === null) throw AppException.invalidRefreshToken();

    await this.rateLimit.consume('refresh:family', known.familyId, 30, 15 * 60);

    const outcome = await this.prisma.$transaction((tx) =>
      this.rotateInTransaction(tx, tokenHash, known.familyId),
    );

    if (outcome.kind === 'invalid') throw AppException.invalidRefreshToken();
    if (outcome.kind === 'reuse') {
      this.audit.record('refresh_reuse_detected', {
        userId: outcome.userId,
        familyId: outcome.familyId,
        deviceId: outcome.deviceId,
      });
      if (outcome.deviceId !== null) await this.realtime.disconnectDevice(outcome.deviceId);
      throw AppException.refreshReuseDetected();
    }
    return {
      userId: outcome.userId,
      deviceId: outcome.deviceId,
      familyId: outcome.familyId,
      refreshToken: outcome.refreshToken,
    };
  }

  /**
   * Logout: revoke every token of the presented token's family. Unknown tokens are not an error.
   *
   * A device-bound family also loses its push token: a signed-out phone must not be woken for a
   * session request it has no credentials to answer. The device row itself stays (the owner
   * removes it with DELETE /api/devices/{id}).
   */
  async revokeFamilyOf(rawToken: string): Promise<void> {
    const row = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256Hex(rawToken) },
      select: { familyId: true, deviceId: true },
    });
    if (row === null) return;

    await this.prisma.$transaction(async (tx) => {
      await this.lockFamily(tx, row.familyId);
      await tx.refreshToken.updateMany({
        where: { familyId: row.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (row.deviceId !== null) {
        await tx.device.updateMany({ where: { id: row.deviceId }, data: { fcmToken: null } });
      }
    });
    if (row.deviceId !== null) await this.realtime.disconnectDevice(row.deviceId);
  }

  /** Revoke every family of a user (account deletion, suspension). */
  async revokeAllForUser(db: Prisma.TransactionClient, userId: string): Promise<void> {
    await db.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private async rotateInTransaction(
    tx: Prisma.TransactionClient,
    tokenHash: string,
    familyId: string,
  ): Promise<RotationOutcome> {
    await this.lockFamily(tx, familyId);

    const rows = await tx.$queryRaw<LockedRow[]>`
      SELECT rt.id,
             rt.user_id     AS "userId",
             rt.device_id   AS "deviceId",
             rt.family_id   AS "familyId",
             rt.expires_at  AS "expiresAt",
             rt.used_at     AS "usedAt",
             rt.revoked_at  AS "revokedAt",
             u.status::text AS "userStatus",
             u.deleted_at   AS "userDeletedAt",
             d.revoked_at   AS "deviceRevokedAt"
        FROM refresh_tokens rt
        JOIN users u ON u.id = rt.user_id
        LEFT JOIN devices d ON d.id = rt.device_id
       WHERE rt.token_hash = ${tokenHash}
         FOR UPDATE OF rt`;
    const row = rows[0];
    const now = new Date();

    if (row === undefined) return { kind: 'invalid' };
    if (row.revokedAt !== null || row.expiresAt < now) return { kind: 'invalid' };

    if (row.usedAt !== null) {
      // REUSE: this token was already rotated. Revoke the whole family and COMMIT that: the caller
      // throws only after this transaction has finished, otherwise the rollback would undo it.
      await tx.refreshToken.updateMany({
        where: { familyId: row.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      return { kind: 'reuse', userId: row.userId, deviceId: row.deviceId, familyId: row.familyId };
    }

    // A suspended or deleted account cannot keep a session alive through refresh.
    if (row.userStatus !== 'active' || row.userDeletedAt !== null) return { kind: 'invalid' };

    // A removed device cannot keep a session alive either. Removal also revokes the device's
    // families, but this check is what stays correct if a token ever slips through that.
    if (row.deviceRevokedAt !== null) return { kind: 'invalid' };

    await tx.refreshToken.update({ where: { id: row.id }, data: { usedAt: now } });
    const refreshToken = newOpaqueToken();
    await tx.refreshToken.create({
      data: {
        userId: row.userId,
        deviceId: row.deviceId,
        familyId: row.familyId,
        tokenHash: sha256Hex(refreshToken),
        // The family's absolute expiry is kept: refreshing never extends it.
        expiresAt: row.expiresAt,
      },
    });
    return {
      kind: 'rotated',
      userId: row.userId,
      deviceId: row.deviceId,
      familyId: row.familyId,
      refreshToken,
    };
  }

  /** Serialises every rotation and revocation of one family until the transaction ends. */
  private async lockFamily(tx: Prisma.TransactionClient, familyId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${familyId}, 0))`;
  }
}
