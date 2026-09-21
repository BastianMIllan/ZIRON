// Where state lives.
//
// A container's own filesystem does not survive a deploy, so anything written
// there is lost the next time the code changes. That is fine for a cache and
// catastrophic for a record of what has been published: redeploy and every
// launch disappears.
//
// So state goes on a mounted volume when there is one (ZIRON_DATA, /var/data
// on the deployment) and falls back to .ziron/ in the working tree for local
// use. Nothing here decides what is stored — only where.

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));

/** The directory state is kept in. Absolute, with a trailing separator. */
export function dataDir() {
  const fromEnv = process.env.ZIRON_DATA;
  if (fromEnv) return fromEnv.endsWith('/') ? fromEnv : `${fromEnv}/`;
  // A mounted volume, if one is there but unnamed.
  if (existsSync('/var/data')) return '/var/data/';
  return join(REPO, '.ziron') + '/';
}

export const dataPath = (name) => join(dataDir(), name);

/** Read JSON, or a fallback. A missing file is not an error. */
export async function readJson(name, fallback = null) {
  try {
    return JSON.parse(await readFile(dataPath(name), 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Write JSON atomically.
 *
 * Through a temporary file and a rename, because a process that dies partway
 * through writing the record of what it published leaves a truncated file, and
 * a truncated record store reads as "nothing was ever published".
 */
export async function writeJson(name, value) {
  const target = dataPath(name);
  await mkdir(dirname(target), { recursive: true }).catch(() => {});
  const temp = `${target}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2));
  await rename(temp, target);
  return target;
}

/**
 * A lock shared between the server and the indexer child process.
 *
 * They are separate processes calling one rate-limited node, so each paces
 * itself and neither knows about the other. Three calls from the relay
 * interleaved with three from a scan is six in a window that serves about
 * three, and the user-facing one is the one that fails.
 *
 * The relay holds this while it works. The indexer skips a cycle rather than
 * compete. A stale lock expires, because a process that dies mid-publish must
 * not stop indexing forever.
 */
const LOCK = 'relay.lock';
const LOCK_STALE_MS = 3 * 60_000;

export async function holdRelayLock() {
  await writeJson(LOCK, { at: Date.now(), pid: process.pid }).catch(() => {});
  return async () => {
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(dataPath(LOCK));
    } catch { /* already gone */ }
  };
}

/** Is a relay operation in flight right now? */
export async function relayBusy() {
  const held = await readJson(LOCK, null);
  if (!held?.at) return false;
  return Date.now() - held.at < LOCK_STALE_MS;
}
