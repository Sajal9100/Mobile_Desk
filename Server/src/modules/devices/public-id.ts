import { randomInt } from 'node:crypto';

/**
 * How many digits a device's public id has. One constant (docs/DECISIONS.md A9): the database
 * constraint allows 9 or 10, so changing it before launch is this line, the contract pattern and
 * the app's display grouping.
 */
export const PUBLIC_ID_LENGTH: 9 | 10 = 9;

/**
 * A random public id: the first digit 1-9, the rest 0-9, all from the CSPRNG. Never derived from a
 * counter, a timestamp, a phone number or a hardware id: knowing one id must say nothing about
 * another.
 */
export function newPublicId(length: 9 | 10 = PUBLIC_ID_LENGTH): string {
  let id = String(randomInt(1, 10));
  for (let i = 1; i < length; i++) id += String(randomInt(0, 10));
  return id;
}

/** Injection token so tests can force collisions. Production uses `newPublicId`. */
export const PUBLIC_ID_GENERATOR = Symbol('PUBLIC_ID_GENERATOR');
export type PublicIdGenerator = () => string;
