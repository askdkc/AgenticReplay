import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUN_ID_PATTERN } from '@agenticreplay/schema';
import { runIdFromDirectory } from './run-names.js';
import {
  assertPrivatePathIdentity,
  privatePathIdentity,
  restrictToOwner,
} from './private-files.js';

export interface RunRef {
  runId: string;
  /** RFC3339, from the manifest when it is readable, else the directory's mtime. */
  createdAt: string;
  dir: string;
  /** Historical parent link, retained when reading older run manifests. */
  parentRun?: string;
}

export function agenticreplayDir(cwd: string): string {
  return join(cwd, '.agenticreplay');
}

export function runsDir(cwd: string): string {
  return join(agenticreplayDir(cwd), 'runs');
}

/**
 * Create `.agenticreplay/runs`, and make the store ignore itself.
 *
 * A recording is the conversation the model saw — which is your source — plus shell output, a
 * snapshot of the whole workspace, and an environment allowlist. SECURITY.md says to treat one as
 * roughly as sensitive as a shell history plus a heap dump. It was also landing in `git status` as
 * an untracked directory, one `git add -A` away from being committed and pushed, in the working
 * tree of the project it just recorded.
 *
 * `.agenticreplay/.gitignore` containing `*` is git's own idiom for a directory that excludes itself: no
 * edit to the user's `.gitignore`, nothing to remember, and it works in a repo agenticreplay has never seen
 * before. Written once at creation and never rewritten, so anyone who deliberately wants their
 * traces tracked can delete it and agenticreplay will not put it back.
 */
export async function ensureRunsDir(cwd: string): Promise<string> {
  const dir = runsDir(cwd);
  const agenticreplay = agenticreplayDir(cwd);

  if (process.platform === 'win32') {
    // Secure the container before creating the store inside it. Ownership is checked as well:
    // removing a foreign owner's ACE alone would leave it able to restore its own access.
    await mkdir(agenticreplay, { recursive: true, mode: 0o700 });
    const agenticreplayWas = await privatePathIdentity(agenticreplay);
    await restrictToOwner(agenticreplay, 0o700);
    await assertPrivatePathIdentity(agenticreplay, agenticreplayWas);

    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Check again after making the container non-empty. These checks detect replacement during
    // setup; they do not lock ancestors against an account that can keep replacing them later.
    await assertPrivatePathIdentity(agenticreplay, agenticreplayWas);
    const dirWas = await privatePathIdentity(dir);
    await restrictToOwner(dir, 0o700);
    await assertPrivatePathIdentity(dir, dirWas);
  } else {
    // POSIX, unchanged: only when this call created it, which is what passing `mode` to mkdir
    // already meant. Every file beneath gets its own 0600 from the writer regardless, so the
    // directory's mode is not load-bearing, and one the user has deliberately opened up is theirs
    // to have opened up. `chmod` follows a symlink here, and pointing a store at another disk is
    // an ordinary thing to do, so there is no link check either.
    const created = (await mkdir(dir, { recursive: true, mode: 0o700 })) !== undefined;
    // Swallowed, the way `sync.ts` swallows the same call three times over. `mkdir`'s mode is a
    // request a filesystem without permissions ignores; `chmod` on that same filesystem fails. And
    // `ensureRunsDir` is the first thing `record`, `attach`, `replay`, `pull` and `quickstart` all
    // do, so making it fatal would abort every one of them on an exFAT or vfat workspace that
    // worked before. What it buys is narrow enough to be worth losing there: umask can only clear
    // bits, so `mkdir(0o700)` is already at most 0700 and this only restores what an exotic one
    // took away. On Windows, where the mode is discarded and the ACL is the whole protection, the
    // branch above stays fatal.
    if (created) await restrictToOwner(dir, 0o700).catch(() => undefined);
  }

  const ignore = join(agenticreplay, '.gitignore');
  if (!(await stat(ignore).catch(() => null))) {
    await writeFile(
      ignore,
      '# Recordings hold source, shell output and workspace snapshots. Not for committing.\n*\n',
      { mode: 0o600, flag: 'wx' },
    ).catch(() => undefined);
  }
  // Maintenance is best-effort and runs before the new recording is opened.
  const { autoCompact } = await import('./auto-compact.js');
  await autoCompact(cwd);
  return dir;
}

/** Run ids reach us from argv, so the pattern check is also the path-traversal guard. */
export function runDirFor(cwd: string, runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error(`not a valid run id: ${JSON.stringify(runId)}`);
  return join(runsDir(cwd), runId);
}

/**
 * The manifest facts a listing needs, read in one pass.
 *
 * Everything here degrades rather than throws: a run whose manifest is missing or truncated is
 * still worth listing — that is exactly the crashed run someone is looking for.
 */
async function factsOf(dir: string): Promise<Omit<RunRef, 'runId' | 'dir'>> {
  try {
    const raw = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as {
      created_at?: unknown;
      parent_run?: unknown;
    };
    const at = raw.created_at;
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) {
      return {
        createdAt: at,
        ...(typeof raw.parent_run === 'string' ? { parentRun: raw.parent_run } : {}),
      };
    }
  } catch {
    // Fall through to the directory's mtime.
  }
  return { createdAt: new Date((await stat(dir)).mtimeMs).toISOString() };
}

/** Filter directory names before opening manifests. Duplicate IDs still use listing order. */
async function matchingRuns(cwd: string, selector?: string): Promise<RunRef[]> {
  const root = runsDir(cwd);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const runs: RunRef[] = [];
  const pending: Promise<RunRef>[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runId = runIdFromDirectory(entry.name);
    if (!runId || (selector && selector !== runId && selector !== entry.name)) continue;
    const dir = join(root, entry.name);
    pending.push(factsOf(dir).then((facts) => ({ runId, dir, ...facts })));
    if (pending.length === 16) runs.push(...(await Promise.all(pending.splice(0))));
  }
  runs.push(...(await Promise.all(pending)));
  return runs.sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId),
  );
}

/** Every recorded run in the workspace, newest first. */
export function listRuns(cwd: string): Promise<RunRef[]> {
  return matchingRuns(cwd);
}

export async function resolveRunSelector(cwd: string, selector: string): Promise<RunRef> {
  const last = selector === 'last';
  if (!last && !runIdFromDirectory(selector))
    throw new Error(`not a valid run id: ${JSON.stringify(selector)}`);
  const [found] = await matchingRuns(cwd, last ? undefined : selector);
  if (found) return found;
  throw new Error(
    last
      ? `no runs recorded in ${runsDir(cwd)} — record one first: agenticreplay record -- <your agent>`
      : `no run ${selector} in ${runsDir(cwd)} — list runs with: agenticreplay list`,
  );
}
