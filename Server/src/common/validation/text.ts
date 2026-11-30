import { z } from 'zod';

/** Control, format (zero-width, bidi override...) and line/paragraph separator characters. */
export const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * A short piece of display text: trimmed, within `min`..`max` characters, with no control or
 * invisible formatting characters (they would let a name impersonate another one on screen).
 */
export function displayText(min: number, max: number): z.ZodType<string> {
  return z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !CONTROL_OR_FORMAT.test(value));
}
