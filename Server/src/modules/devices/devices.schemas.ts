import { z } from 'zod';
import { displayText } from '../../common/validation/text.js';
import type { components } from '../../generated/openapi.js';
import { OPAQUE_TOKEN } from '../auth/auth.schemas.js';

/**
 * Request shapes of the device endpoints (rule 6: strict objects, sizes enforced, unknown fields
 * rejected). They follow contracts/openapi.yaml; the type checks at the bottom fail the build if
 * they drift.
 */

/** A device's internal id in a path. */
export const deviceIdParamSchema = z.uuid();

/**
 * A Firebase Cloud Messaging registration token: 16-4096 characters of the alphabet FCM uses. The
 * shape is checked so garbage never reaches the database, the queue or the Firebase API.
 */
export const fcmTokenSchema = z
  .string()
  .min(16)
  .max(4096)
  .regex(/^[A-Za-z0-9_:.-]+$/);

export const registerDeviceBodySchema = z.strictObject({
  name: displayText(2, 40),
  model: displayText(1, 100),
  integrityToken: z.string().min(1).max(16_384),
  integrityNonce: z.string().regex(OPAQUE_TOKEN),
  fcmToken: fcmTokenSchema.optional(),
});

export const renameDeviceBodySchema = z.strictObject({ name: displayText(2, 40) });

export const pushTokenBodySchema = z.strictObject({ fcmToken: fcmTokenSchema });

export type RegisterDeviceBody = z.infer<typeof registerDeviceBodySchema>;
export type RenameDeviceBody = z.infer<typeof renameDeviceBodySchema>;
export type PushTokenBody = z.infer<typeof pushTokenBodySchema>;

// ---- compile-time contract check: every body must be assignable to its OpenAPI type ----------
type Schemas = components['schemas'];
type MustMatch<Body extends Contract, Contract> = Body;
export type RegisterDeviceMatchesContract = MustMatch<
  RegisterDeviceBody,
  Schemas['RegisterDeviceRequest']
>;
export type RenameDeviceMatchesContract = MustMatch<
  RenameDeviceBody,
  Schemas['RenameDeviceRequest']
>;
export type PushTokenMatchesContract = MustMatch<PushTokenBody, Schemas['PushTokenRequest']>;
