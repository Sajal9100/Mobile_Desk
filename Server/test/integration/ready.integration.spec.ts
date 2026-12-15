import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitFor, startStack, stopStack, type Stack } from './helpers/stack.js';

// Needs Docker. Each describe block gets its own Postgres 16 + Redis 7 so one scenario cannot
// affect another.

async function ready(app: NestFastifyApplication) {
  const res = await app.inject({ method: 'GET', url: '/ready' });
  return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
}

/** Polls /ready until it returns `status` (a stopped container needs a moment to be noticed). */
function waitForStatus(app: NestFastifyApplication, status: number) {
  return waitFor(
    () => ready(app),
    (result) => result.status === status,
  );
}

describe('GET /health and /ready with real Postgres and Redis', () => {
  let stack: Stack | undefined;
  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stopStack(stack);
  });

  it('/health is 200 without a token', async () => {
    const res = await stack?.app.inject({ method: 'GET', url: '/health' });
    expect(res?.statusCode).toBe(200);
    expect(res?.json()).toEqual({ status: 'ok' });
  });

  it('/ready is 200 without a token when both dependencies are up', async () => {
    const result = await ready(stack!.app);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ status: 'ok', checks: { database: 'ok', redis: 'ok' } });
  });

  it('the migrations created app_meta and the Phase 2 and 3 tables', async () => {
    const rows = await stack!.prisma.$queryRaw<{ name: string }[]>`
      SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
       ORDER BY table_name`;
    expect(rows.map((row) => row.name)).toEqual([
      'app_meta',
      'devices',
      'refresh_tokens',
      'user_settings',
      'users',
    ]);
  });

  it('the database refuses an email that is not trimmed and lower-cased', async () => {
    const insert = (email: string) =>
      stack!.prisma.$executeRaw`
        INSERT INTO users (id, email, password_hash, display_name)
        VALUES (gen_random_uuid(), ${email}, 'x', 'Check')`;
    await expect(insert('Upper@Example.com')).rejects.toThrow();
    await expect(insert(' padded@example.com ')).rejects.toThrow();
    await expect(insert('fine@example.com')).resolves.toBe(1);
  });

  it('the database itself refuses a malformed public id, a repeated public id and a shared push token', async () => {
    const userId = randomUUID();
    await stack!.prisma.$executeRaw`
      INSERT INTO users (id, email, password_hash, display_name)
      VALUES (${userId}::uuid, ${`devices-${userId}@example.com`}, 'x', 'Check')`;
    const insert = (publicId: string, fcmToken: string | null) =>
      stack!.prisma.$executeRaw`
        INSERT INTO devices (id, public_id, user_id, name, fcm_token)
        VALUES (gen_random_uuid(), ${publicId}, ${userId}::uuid, 'Check', ${fcmToken})`;

    // The shape: 9 or 10 digits, never a leading zero, digits only.
    for (const bad of ['012345678', '12345678', '12345678901', 'abcdefghi', '12345678a', '']) {
      await expect(insert(bad, null), `public id "${bad}"`).rejects.toThrow();
    }
    await expect(insert('123456789', null)).resolves.toBe(1);
    await expect(insert('1234567890', null)).resolves.toBe(1);

    // One public id belongs to one device; one push token belongs to one device.
    await expect(insert('123456789', null)).rejects.toThrow();
    await expect(insert('223456789', 'shared-push-token-0000')).resolves.toBe(1);
    await expect(insert('323456789', 'shared-push-token-0000')).rejects.toThrow();
    // Devices without a push token do not collide with each other.
    await expect(insert('423456789', null)).resolves.toBe(1);
  });

  it('a refresh token can only belong to a device that exists', async () => {
    const userId = randomUUID();
    await stack!.prisma.$executeRaw`
      INSERT INTO users (id, email, password_hash, display_name)
      VALUES (${userId}::uuid, ${`fk-${userId}@example.com`}, 'x', 'Check')`;
    await expect(
      stack!.prisma.$executeRaw`
        INSERT INTO refresh_tokens (id, user_id, device_id, family_id, token_hash, expires_at)
        VALUES (gen_random_uuid(), ${userId}::uuid, ${randomUUID()}::uuid, gen_random_uuid(),
                ${randomUUID()}, now() + interval '1 day')`,
    ).rejects.toThrow();
  });
});

describe('/ready when Redis is stopped', () => {
  let stack: Stack | undefined;
  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stopStack(stack);
  });

  it('returns 503 service_unavailable in the standard shape', async () => {
    expect((await ready(stack!.app)).status).toBe(200);

    await stack!.redis.stop({ remove: false });

    const result = await waitForStatus(stack!.app, 503);
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ error: { code: 'service_unavailable' } });
  });
});

describe('/ready when Postgres is stopped', () => {
  let stack: Stack | undefined;
  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stopStack(stack);
  });

  it('returns 503 service_unavailable', async () => {
    expect((await ready(stack!.app)).status).toBe(200);

    await stack!.postgres.stop({ remove: false });

    const result = await waitForStatus(stack!.app, 503);
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ error: { code: 'service_unavailable' } });
  });
});
