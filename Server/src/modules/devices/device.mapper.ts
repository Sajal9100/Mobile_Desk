import type { components } from '../../generated/openapi.js';

export type PublicDevice = components['schemas']['Device'];

/** The columns that are safe to return. `fcmToken` is never selected for a response. */
export const PUBLIC_DEVICE_SELECT = {
  id: true,
  publicId: true,
  name: true,
  model: true,
  platform: true,
  lastSeenAt: true,
  createdAt: true,
} as const;

type DeviceRow = {
  id: string;
  publicId: string;
  name: string;
  model: string | null;
  platform: string;
  lastSeenAt: Date | null;
  createdAt: Date;
};

export function toPublicDevice(
  device: DeviceRow,
  view: { status: PublicDevice['status']; currentDeviceId: string | null },
): PublicDevice {
  return {
    id: device.id,
    publicId: device.publicId,
    name: device.name,
    model: device.model,
    platform: device.platform,
    status: view.status,
    isCurrentDevice: device.id === view.currentDeviceId,
    lastSeenAt: device.lastSeenAt === null ? null : device.lastSeenAt.toISOString(),
    createdAt: device.createdAt.toISOString(),
  };
}
