import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureRunsDir,
  listRuns,
  agenticreplayDir,
  resolveRunSelector,
  runDirFor,
  runsDir,
} from '../src/paths.js';
import { TraceWriter } from '../src/writer.js';

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'agenticreplay-paths-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function seedRun(runId: string, createdAt?: string): Promise<string> {
  const dir = runDirFor(cwd, runId);
  await mkdir(dir, { recursive: true });
  if (createdAt !== undefined) {
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({ run_id: runId, created_at: createdAt }),
    );
  }
  return dir;
}

describe('selectors with legacy provenance', () => {
  // Legacy provenance is readable data. Selection follows the newest trace, and an explicit
  // selector still opens its original recording without generating or executing another run.
  async function writeRun(dir: string, opts: { parentRun?: string; forkPoint?: number } = {}) {
    const writer = await TraceWriter.create(join(dir, '.agenticreplay', 'runs'), {
      adapter: { id: 'claude-code', version: '0.0.0' },
      argv: ['claude-code'],
      cwd: dir,
      agenticreplayVersion: '0.0.0',
    });
    await writer.close(0);
    if (opts.parentRun !== undefined) {
      const path = join(writer.runDir, 'manifest.json');
      await writeFile(
        path,
        JSON.stringify({
          ...JSON.parse(await readFile(path, 'utf8')),
          parent_run: opts.parentRun,
          ...(opts.forkPoint === undefined ? {} : { fork_point: opts.forkPoint }),
        }),
      );
    }
    // `created_at` has second-ish resolution in the sort; make the order unambiguous.
    await new Promise((r) => setTimeout(r, 5));
    return writer.runId;
  }

  it('resolves the newest legacy trace and permits explicitly selecting the recording', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agenticreplay-last-'));
    try {
      const recording = await writeRun(dir);
      const replay = await writeRun(dir, { parentRun: recording });
      expect((await listRuns(dir))[0]!.runId, 'the replay is newest').toBe(replay);

      expect((await resolveRunSelector(dir, 'last')).runId).toBe(replay);
      expect((await resolveRunSelector(dir, recording)).runId).toBe(recording);
      // Naming the legacy trace explicitly still works.
      expect((await resolveRunSelector(dir, replay)).runId).toBe(replay);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still resolves a fork, which is a run you act on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agenticreplay-last-'));
    try {
      const recording = await writeRun(dir);
      const fork = await writeRun(dir, { parentRun: recording, forkPoint: 4 });
      expect((await resolveRunSelector(dir, 'last')).runId).toBe(fork);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to a replay trace rather than failing when it is all there is', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agenticreplay-last-'));
    try {
      const only = await writeRun(dir, { parentRun: 'run_000000000000' });
      expect((await resolveRunSelector(dir, 'last')).runId).toBe(only);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ensureRunsDir on a store that already exists', () => {
  /**
   * The Windows ACL was applied only when this call created `.agenticreplay/runs`, and `mkdir` returns
   * undefined for a directory that already exists — so a store skipped once was skipped forever.
   * That is every install predating the fix, and every store `agenticreplay quickstart` laid down.
   *
   * POSIX keeps create-only semantics: there the mode is not load-bearing (every file beneath gets
   * its own 0600 from the writer) and a directory the user opened up deliberately is theirs.
   */
  it.runIf(process.platform === 'win32')(
    'restricts a directory it did not create, because an inherited ACL is nobody’s choice',
    async () => {
      const dir = join(cwd, '.agenticreplay', 'runs');
      await mkdir(dir, { recursive: true });
      const icacls = join(process.env['SystemRoot']!, 'System32', 'icacls.exe');
      const read = async (): Promise<string> => (await promisify(execFile)(icacls, [dir])).stdout;

      expect(await read(), 'precondition: a hand-made store inherits').toContain('(I)');

      await ensureRunsDir(cwd);

      expect(await read()).not.toContain('(I)');
    },
  );
});

describe('ensureRunsDir and the directory the store stands in', () => {
  /**
   * The store's container, not only the store. Modify on `.agenticreplay` is enough to delete `runs` — a
   * child's own DACL does not decide whether its parent may remove it — and leave a junction in
   * its place, which needs no privilege on Windows. `mkdir(…, { recursive: true })` then accepts
   * the junction as an existing directory, and `icacls` does not follow a reparse point: the
   * narrowing lands on the junction while every trace is written through it into whatever it
   * points at, under that directory's ACL, with `restrictToOwner` reporting success throughout.
   */
  it.runIf(process.platform === 'win32')(
    'narrows the directory the store stands in, not only the store',
    async () => {
      await mkdir(join(cwd, '.agenticreplay', 'runs'), { recursive: true });
      const icacls = join(process.env['SystemRoot']!, 'System32', 'icacls.exe');
      const read = async (path: string): Promise<string> =>
        (await promisify(execFile)(icacls, [path])).stdout;

      expect(await read(join(cwd, '.agenticreplay')), 'precondition').toContain('(I)');

      await ensureRunsDir(cwd);

      for (const path of [join(cwd, '.agenticreplay'), join(cwd, '.agenticreplay', 'runs')]) {
        expect(await read(path), path).not.toContain('(I)');
      }
    },
  );

  /**
   * A link already in place, which narrowing the container does nothing about — and that is the
   * population this exists for. `icacls` does not follow a reparse point, so the permissions
   * would land on the link entry while the recording went through it into whatever it points at.
   */
  it.runIf(process.platform === 'win32')('refuses a store that is a link', async () => {
    const elsewhere = join(cwd, 'elsewhere');
    await mkdir(elsewhere);
    await mkdir(join(cwd, '.agenticreplay'));
    await promisify(execFile)('cmd.exe', [
      '/d',
      '/s',
      '/c',
      'mklink',
      '/J',
      join(cwd, '.agenticreplay', 'runs'),
      elsewhere,
    ]);

    // `is a link`, not `is a link to <target>`: the check is `lstat` on the entry now, which
    // answers whether this is a reparse point without resolving where it points. That is
    // deliberate — `realpath` resolves, and a path that resolves elsewhere without being a link
    // (a `subst` drive, a mapped drive, an 8.3 short name) was being refused as one.
    await expect(ensureRunsDir(cwd)).rejects.toThrow(/is a link,/);
  });

  /**
   * The container, which is the half the store's protection now rests on: it is created and
   * narrowed *before* `runs` exists, so that nothing else can delete or replace what goes under
   * it. A link standing there is refused before a single directory is made inside it.
   */
  it.runIf(process.platform === 'win32')(
    'refuses a store whose container is a link, before making anything inside it',
    async () => {
      const elsewhere = join(cwd, 'elsewhere');
      await mkdir(elsewhere);
      await promisify(execFile)('cmd.exe', [
        '/d',
        '/s',
        '/c',
        'mklink',
        '/J',
        join(cwd, '.agenticreplay'),
        elsewhere,
      ]);

      await expect(ensureRunsDir(cwd)).rejects.toThrow(/is a link,/);
      // And nothing was written through it on the way to finding out.
      expect(await readdir(elsewhere)).toEqual([]);
    },
  );
});

describe('path helpers', () => {
  it('puts everything under .agenticreplay', () => {
    expect(agenticreplayDir('/w')).toBe(join('/w', '.agenticreplay'));
    expect(runsDir('/w')).toBe(join('/w', '.agenticreplay', 'runs'));
    expect(runDirFor('/w', 'run_9f2c14')).toBe(join('/w', '.agenticreplay', 'runs', 'run_9f2c14'));
  });

  it('refuses a run id that does not match the spec pattern', () => {
    expect(() => runDirFor('/w', '../../etc')).toThrow(/run id/i);
    expect(() => runDirFor('/w', 'RUN_9F2C14')).toThrow(/run id/i);
  });
});

describe('listRuns', () => {
  it('returns nothing for a workspace that has never recorded', async () => {
    expect(await listRuns(cwd)).toEqual([]);
  });

  it('lists runs newest first', async () => {
    await seedRun('run_aaaaaa', '2026-08-01T00:00:00.000Z');
    await seedRun('run_cccccc', '2026-08-29T00:00:00.000Z');
    await seedRun('run_bbbbbb', '2026-08-15T00:00:00.000Z');
    expect((await listRuns(cwd)).map((r) => r.runId)).toEqual([
      'run_cccccc',
      'run_bbbbbb',
      'run_aaaaaa',
    ]);
  });

  it('reports the directory alongside the id', async () => {
    const dir = await seedRun('run_abc123', '2026-08-01T00:00:00.000Z');
    const [run] = await listRuns(cwd);
    expect(run?.dir).toBe(dir);
    expect(run?.createdAt).toBe('2026-08-01T00:00:00.000Z');
  });

  it('ignores strays that are not runs', async () => {
    await seedRun('run_abc123', '2026-08-01T00:00:00.000Z');
    await mkdir(join(runsDir(cwd), 'not-a-run'), { recursive: true });
    await writeFile(join(runsDir(cwd), 'README'), 'hi');
    expect((await listRuns(cwd)).map((r) => r.runId)).toEqual(['run_abc123']);
  });

  it('falls back to the directory time when the manifest is missing or unreadable', async () => {
    const dir = await seedRun('run_abc123');
    await utimes(dir, new Date('2026-07-04T00:00:00.000Z'), new Date('2026-07-04T00:00:00.000Z'));
    await seedRun('run_def456', 'not-a-date-at-all');
    const runs = await listRuns(cwd);
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.runId === 'run_abc123')?.createdAt).toBe('2026-07-04T00:00:00.000Z');
  });
});

describe('resolveRunSelector', () => {
  it('resolves "last" to the newest run', async () => {
    await seedRun('run_aaaaaa', '2026-08-01T00:00:00.000Z');
    const newest = await seedRun('run_bbbbbb', '2026-08-29T00:00:00.000Z');
    const run = await resolveRunSelector(cwd, 'last');
    expect(run.runId).toBe('run_bbbbbb');
    expect(run.dir).toBe(newest);
  });

  it('resolves anything else as a run id', async () => {
    const dir = await seedRun('run_aaaaaa', '2026-08-01T00:00:00.000Z');
    await seedRun('run_bbbbbb', '2026-08-29T00:00:00.000Z');
    const run = await resolveRunSelector(cwd, 'run_aaaaaa');
    expect(run.runId).toBe('run_aaaaaa');
    expect(run.dir).toBe(dir);
    expect(run.createdAt).toBe('2026-08-01T00:00:00.000Z');
  });

  it('names the command to run when the workspace has no runs', async () => {
    await expect(resolveRunSelector(cwd, 'last')).rejects.toThrow(/agenticreplay record/);
  });

  it('names the missing run and how to list runs', async () => {
    await seedRun('run_aaaaaa', '2026-08-01T00:00:00.000Z');
    await expect(resolveRunSelector(cwd, 'run_beef99')).rejects.toThrow(/run_beef99/);
    await expect(resolveRunSelector(cwd, 'run_beef99')).rejects.toThrow(/agenticreplay list/);
  });

  it('rejects a selector that is not a run id at all', async () => {
    await seedRun('run_aaaaaa', '2026-08-01T00:00:00.000Z');
    await expect(resolveRunSelector(cwd, '../../etc/passwd')).rejects.toThrow(/run id/i);
  });
});

describe('ensureRunsDir', () => {
  it('makes the trace store ignore itself, so a recording cannot be committed by accident', async () => {
    // A trace is the conversation the model saw — your source — plus shell output, a snapshot of
    // the whole workspace and an environment allowlist. It was landing in `git status` as an
    // untracked directory, one `git add -A` away from being pushed, in the repo it just recorded.
    const cwd = await mkdtemp(join(tmpdir(), 'agenticreplay-ignore-'));
    try {
      const dir = await ensureRunsDir(cwd);
      expect(dir).toBe(join(cwd, '.agenticreplay', 'runs'));
      const ignore = await readFile(join(cwd, '.agenticreplay', '.gitignore'), 'utf8');
      // `*` is git's own idiom for a directory that excludes itself: no edit to the user's
      // .gitignore, and it works in a repo agenticreplay has never seen before.
      expect(ignore.split('\n')).toContain('*');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('never rewrites one the user changed, so opting back in sticks', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agenticreplay-ignore-'));
    try {
      await ensureRunsDir(cwd);
      // Someone who deliberately wants their traces tracked empties this. AgenticReplay must not undo that
      // on the next recording.
      await writeFile(join(cwd, '.agenticreplay', '.gitignore'), '', { mode: 0o600 });
      await ensureRunsDir(cwd);
      expect(await readFile(join(cwd, '.agenticreplay', '.gitignore'), 'utf8')).toBe('');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('is safe to call repeatedly', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agenticreplay-ignore-'));
    try {
      await expect(ensureRunsDir(cwd)).resolves.toBeDefined();
      await expect(ensureRunsDir(cwd)).resolves.toBeDefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

it('exact selectors agree with listing across colliding IDs, titles, and missing manifests', async () => {
  for (let i = 0; i < 12; i++) {
    const suffix = i.toString(16).padStart(6, '0');
    await seedRun('run_' + suffix, '2026-01-01T00:00:00Z');
    for (let j = 0; j < 2; j++) {
      const dir = join(runsDir(cwd), `20261101000000-agent-title-${j}-${suffix}`);
      await mkdir(dir);
      if (i % 3 !== 0)
        await writeFile(
          join(dir, 'manifest.json'),
          JSON.stringify({ created_at: new Date(1800000000000 + j).toISOString() }),
        );
    }
  }
  const runs = await listRuns(cwd);
  expect(runs.length).toBe(36);
  for (const run of runs) {
    expect(await resolveRunSelector(cwd, run.runId)).toEqual(
      runs.find((r) => r.runId === run.runId),
    );
    if (!run.dir.endsWith(run.runId))
      expect(await resolveRunSelector(cwd, run.dir.slice(runsDir(cwd).length + 1))).toEqual(run);
  }
  expect(await resolveRunSelector(cwd, 'last')).toEqual(runs[0]);
});
