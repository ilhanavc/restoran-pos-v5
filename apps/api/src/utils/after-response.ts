import type { Response } from 'express';

/** Runs `task` once the response has been handed to the socket (or the client went away). */
export function afterResponse(res: Response, task: () => Promise<unknown>): void {
  let started = false;
  const run = (): void => {
    if (started) return;
    started = true;
    void task().catch(() => undefined);
  };
  res.once('finish', run);
  res.once('close', run);
}
