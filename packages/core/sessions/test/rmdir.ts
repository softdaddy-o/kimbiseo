import { rm } from 'node:fs/promises';

/**
 * Remove a test folder, waiting for the processes that still hold it.
 * A test that cancels a run returns while the wrapper and its child are still being stopped, and on Windows a folder
 * that is a process's working folder, or holds an open file, cannot be removed until that process is gone. Under load
 * that takes longer than a fixed short retry covers, so retry with a growing pause until a deadline.
 */
export async function removeDirPatiently(dir: string, deadlineMs = 60_000): Promise<void> {
  const end = Date.now() + deadlineMs;
  let pause = 100;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(code ?? '') || Date.now() > end) throw e;
      await new Promise((r) => setTimeout(r, pause));
      pause = Math.min(pause * 2, 2_000);
    }
  }
}
