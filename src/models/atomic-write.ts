import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Atomically persist UTF-8 text to disk using a same-directory temp file + rename.
 * Prevents partial/corrupted JSON snapshots when multiple CLI terminals or subagents
 * refresh model catalogs concurrently.
 */
export async function writeTextFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  if (dir) {
    await mkdir(dir, { recursive: true }).catch(() => {});
  }
  const nonce = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${nonce}`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf-8", mode: 0o600 });
    try {
      await rename(tmpPath, targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST" || code === "EPERM") {
        await unlink(targetPath).catch(() => {});
        await rename(tmpPath, targetPath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
