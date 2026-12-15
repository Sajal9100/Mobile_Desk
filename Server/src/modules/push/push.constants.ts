import type { JobsOptions } from 'bullmq';

export const PUSH_QUEUE = 'push';
export const PUSH_JOB = 'send';

/**
 * Three retries after the first attempt, with exponential backoff from 1 s (1 s, 2 s, 4 s). A
 * push that cannot be delivered within about 8 s is not worth delivering: the request it announces
 * expires after 60 s and Google drops the message after 60 s anyway.
 */
export const PUSH_JOB_OPTIONS: JobsOptions = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 1_000 },
  // Finished jobs are kept briefly (to debug a missing push), then removed: they hold only ids.
  removeOnComplete: { age: 60 * 60, count: 1_000 },
  removeOnFail: { age: 24 * 60 * 60, count: 5_000 },
};
