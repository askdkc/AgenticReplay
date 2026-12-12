import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobStore, TraceReader, TraceWriter, listRuns } from '@agenticreplay/core';
import { isBlobRef } from '@agenticreplay/schema';
import { parseArgs } from '../src/args.js';
import { Output } from '../src/out.js';
import { stripAnsi } from '../src/out.js';
import { gcCommand, parseDuration } from '../src/commands/gc.js';
import { main } from '../src/main.js';

/**
 * `agenticreplay gc` deletes recorded evidence, so every test here is really asking the same question:
 * does it delete exactly what it said it would, and nothing else?
 */
describe('gc', () => {
  let cwd: string;
  let out: Output;
  let lines: string[];

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'agenticreplay-gc-'));
    lines = [];
    out = new Output({ write: (s) => void lines.push(s), isTTY: false });
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const text = () => stripAnsi(lines.join(''));

  async function makeRun(payloads: unknown[] = ['hello']): Promise<string> {
    const writer = await TraceWriter.create(join(cwd, '.agenticreplay', 'runs'), {
      adapter: { id: 'test' },
      argv: ['test'],
      cwd,
      agenticreplayVersion: '0.1.0',
      // Host environment metadata must not determine the size of an accounting fixture.
      envAllowlist: [],
    });
    await writer.append({ type: 'run.start', actor: 'agenticreplay', turn: 0 });
    for (const payload of payloads) {
      await writer.append({
        type: 'note',
        actor: 'agenticreplay',
        turn: 1,
        payload: payload as never,
      });
    }
    await writer.append({ type: 'run.end', actor: 'agenticreplay', turn: 1 });
    await writer.close(0);
    return writer.runDir;
  }

  /** Runs recorded milliseconds apart sort unstably; every test states the age it means. */
  async function ageRun(runDir: string, ageMs: number): Promise<void> {
    await patchManifest(runDir, { created_at: new Date(Date.now() - ageMs).toISOString() });
  }

  async function patchManifest(runDir: string, patch: Record<string, unknown>): Promise<void> {
    const path = join(runDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, `${JSON.stringify({ ...manifest, ...patch }, null, 2)}\n`);
  }

  async function exists(path: string): Promise<boolean> {
    return stat(path).then(
      () => true,
      () => false,
    );
  }

  /** Independent byte count, so bytesReclaimed is checked against a second implementation. */
  async function fileBytes(dir: string): Promise<number> {
    let total = 0;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) total += await fileBytes(path);
      else total += (await stat(path)).size;
    }
    return total;
  }

  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  describe('duration parsing', () => {
    it('accepts the units the help text advertises', () => {
      expect(parseDuration('30m')).toBe(30 * 60_000);
      expect(parseDuration('24h')).toBe(24 * HOUR);
      expect(parseDuration('7d')).toBe(7 * DAY);
      expect(parseDuration('2w')).toBe(14 * DAY);
      expect(parseDuration('90s')).toBe(90_000);
    });

    it('rejects anything it cannot read, rather than guessing a unit', () => {
      // A silently-guessed unit here deletes the wrong runs; every one of these must be a no.
      expect(parseDuration('7')).toBeNull();
      expect(parseDuration('soon')).toBeNull();
      expect(parseDuration('')).toBeNull();
      expect(parseDuration('d7')).toBeNull();
      expect(parseDuration('-3d')).toBeNull();
      expect(parseDuration('7 days')).toBeNull();
      expect(parseDuration('7y')).toBeNull();
    });

    it('fails the command with an example, not just "invalid"', async () => {
      await makeRun();
      await expect(gcCommand(parseArgs(['gc', '--older-than', 'soon']), out, cwd)).rejects.toThrow(
        /7d/,
      );
    });

    it('rejects --older-than with no value instead of treating it as a boolean', async () => {
      await makeRun();
      await expect(gcCommand(parseArgs(['gc', '--older-than']), out, cwd)).rejects.toThrow(
        /older-than/,
      );
    });

    it('rejects a negative --keep', async () => {
      await makeRun();
      await expect(gcCommand(parseArgs(['gc', '--keep', '-1']), out, cwd)).rejects.toThrow(/keep/);
    });
  });

  describe('--older-than', () => {
    it('removes runs older than the window and keeps the rest', async () => {
      const old = await makeRun();
      const fresh = await makeRun();
      await ageRun(old, 9 * DAY);
      await ageRun(fresh, 1 * HOUR);

      const result = await gcCommand(parseArgs(['gc', '--older-than', '7d']), out, cwd);

      expect(result.runsRemoved).toBe(1);
      expect(await exists(old)).toBe(false);
      expect(await exists(fresh)).toBe(true);
    });

    it('leaves a run that is exactly inside the window alone', async () => {
      const run = await makeRun();
      await ageRun(run, 6 * DAY);
      const result = await gcCommand(parseArgs(['gc', '--older-than', '7d']), out, cwd);
      expect(result.runsRemoved).toBe(0);
      expect(await exists(run)).toBe(true);
    });
  });

  describe('--keep', () => {
    it('protects the newest directory when a legacy copy has the same ID', async () => {
      const fresh = await makeRun();
      const [run] = await listRuns(cwd);
      const legacy = join(cwd, '.agenticreplay', 'runs', run!.runId);
      await cp(fresh, legacy, { recursive: true });
      await ageRun(legacy, DAY);
      for (const dry of [true, false]) {
        const result = await gcCommand(
          parseArgs(['gc', '--keep', '1', ...(dry ? ['--dry-run'] : [])]),
          out,
          cwd,
        );
        expect(result.runsRemoved).toBe(1);
        expect(await exists(fresh)).toBe(true);
        expect(await exists(legacy)).toBe(dry);
      }
    });

    it('preserves the full parent closure in every three-run functional graph', async () => {
      const dirs = await Promise.all([makeRun(), makeRun(), makeRun()]);
      for (const [i, dir] of dirs.entries()) await ageRun(dir, i * DAY);
      const runs = await listRuns(cwd);
      for (let code = 0; code < 27; code++) {
        const parent = dirs.map((_, i) => Math.floor(code / 3 ** i) % 3);
        for (const [i, dir] of dirs.entries())
          await patchManifest(dir, { parent_run: runs[parent[i]!]!.runId });
        // Every reachable vertex is within two edges of the one protected run.
        const reachable = new Set([0, parent[0], parent[parent[0]!]!]);
        const result = await gcCommand(parseArgs(['gc', '--keep', '1', '--dry-run']), out, cwd);
        expect(result.runsRemoved, String(code)).toBe(3 - reachable.size);
      }
    });

    it('keeps the n most recent runs and removes the rest', async () => {
      const a = await makeRun();
      const b = await makeRun();
      const c = await makeRun();
      await ageRun(a, 3 * DAY);
      await ageRun(b, 2 * DAY);
      await ageRun(c, 1 * DAY);

      const result = await gcCommand(parseArgs(['gc', '--keep', '1']), out, cwd);

      expect(result.runsRemoved).toBe(2);
      expect(await exists(a)).toBe(false);
      expect(await exists(b)).toBe(false);
      expect(await exists(c)).toBe(true);
    });

    it('keeps the n most recent even when they are older than --older-than', async () => {
      // Both flags are constraints, not alternatives: --keep is a floor under --older-than.
      const a = await makeRun();
      const b = await makeRun();
      await ageRun(a, 30 * DAY);
      await ageRun(b, 20 * DAY);

      const result = await gcCommand(
        parseArgs(['gc', '--older-than', '7d', '--keep', '1']),
        out,
        cwd,
      );

      expect(result.runsRemoved).toBe(1);
      expect(await exists(b), 'the newest run is under the --keep floor').toBe(true);
    });
  });

  describe('with neither flag', () => {
    it('removes no runs at all', async () => {
      const a = await makeRun();
      const b = await makeRun();
      await ageRun(a, 400 * DAY);

      const result = await gcCommand(parseArgs(['gc']), out, cwd);

      expect(result.runsRemoved).toBe(0);
      expect(await exists(a)).toBe(true);
      expect(await exists(b)).toBe(true);
    });

    it('reports what it found and how to actually remove something', async () => {
      await makeRun();
      await gcCommand(parseArgs(['gc']), out, cwd);
      expect(text()).toMatch(/--older-than|--keep/);
    });

    it('says so plainly when there are no runs at all', async () => {
      const result = await gcCommand(parseArgs(['gc']), out, cwd);
      expect(result).toEqual({
        runsRemoved: 0,
        blobsRemoved: 0,
        bytesReclaimed: 0,
      });
      expect(text()).toMatch(/no runs/i);
    });
  });

  describe('orphaned blobs', () => {
    it('removes only the blob no event references', async () => {
      // A payload over the 4096-byte inline limit spills to a blob, so the run has a real
      // referenced blob to confuse an over-eager sweep.
      const runDir = await makeRun([`referenced ${'x'.repeat(5000)}`]);
      const store = new BlobStore(join(runDir, 'blobs'));
      const referencedBefore = await store.count();
      const orphan = await store.put(`orphan ${'y'.repeat(5000)}`);

      const result = await gcCommand(parseArgs(['gc']), out, cwd);

      expect(result.blobsRemoved).toBe(1);
      expect(await store.has(orphan), 'the unreferenced blob must go').toBe(false);
      expect(await store.count(), 'every referenced blob must stay').toBe(referencedBefore);
      expect(await exists(runDir), 'pruning blobs must not remove the run').toBe(true);
    });

    it('retains a full blob reachable only through a request delta', async () => {
      const writer = await TraceWriter.create(join(cwd, '.agenticreplay', 'runs'), {
        adapter: { id: 'test' },
        argv: [],
        cwd,
        agenticreplayVersion: '0.1.0',
      });
      const store = new BlobStore(join(writer.runDir, 'blobs'));
      const history = 'history '.repeat(10000);
      const base = store.prepare(history, 'text/plain', true);
      await base.publish();
      const delta = store.prepare(history + 'next', 'text/plain', true);
      await delta.publish();
      await writer.append({ type: 'model.request', actor: 'agent', payload: delta.ref });
      const manifest = await writer.close();
      expect(manifest.counts?.blobs).toBe(2);
      expect(
        (await readdir(join(writer.runDir, 'blobs'), { recursive: true })).some((path) =>
          path.endsWith('.delta'),
        ),
      ).toBe(true);
      const orphan = await new BlobStore(join(writer.runDir, 'blobs')).put('discard me');

      expect((await gcCommand(parseArgs(['gc']), out, cwd)).blobsRemoved).toBe(1);
      const reader = await TraceReader.open(writer.runDir);
      expect(await reader.resolvePayload((await reader.events())[0]!)).toBe(history + 'next');
      expect(await new BlobStore(join(writer.runDir, 'blobs')).has(orphan)).toBe(false);
    });

    it('counts the orphan bytes it reclaimed', async () => {
      const runDir = await makeRun();
      const store = new BlobStore(join(runDir, 'blobs'));
      const body = 'z'.repeat(1234);
      await store.put(body);

      const result = await gcCommand(parseArgs(['gc']), out, cwd);

      expect(result.bytesReclaimed).toBe(Buffer.byteLength(body));
    });

    it('leaves blobs alone for a run that was never sealed, which may still be recording', async () => {
      // A live recording writes the blob before the event that references it. Sweeping an
      // in-flight run would delete a payload the writer is about to point at.
      const writer = await TraceWriter.create(join(cwd, '.agenticreplay', 'runs'), {
        adapter: { id: 'test' },
        argv: ['test'],
        cwd,
        agenticreplayVersion: '0.1.0',
      });
      try {
        await writer.append({ type: 'run.start', actor: 'agenticreplay', turn: 0 });
        const store = new BlobStore(join(writer.runDir, 'blobs'));
        await store.put('a payload whose event has not been written yet');

        const result = await gcCommand(parseArgs(['gc']), out, cwd);

        expect(result.blobsRemoved).toBe(0);
        expect(await store.count()).toBe(1);
      } finally {
        // Keep the run unsealed during the assertions, but release its file before teardown.
        await writer.close(0);
      }
    });

    it('leaves blobs alone when events.jsonl cannot be read', async () => {
      // Without a readable event log every blob looks unreferenced. Deleting them would destroy
      // the payloads of a crashed run — exactly the run someone is trying to debug.
      const runDir = await makeRun([`spilled ${'x'.repeat(5000)}`]);
      const store = new BlobStore(join(runDir, 'blobs'));
      const before = await store.count();
      await rm(join(runDir, 'events.jsonl'));

      const result = await gcCommand(parseArgs(['gc']), out, cwd);

      expect(result.blobsRemoved).toBe(0);
      expect(await store.count()).toBe(before);
      expect(text()).toMatch(/events\.jsonl|unreadable/i);
    });
  });

  describe('--dry-run', () => {
    it('reports what it would remove and removes nothing', async () => {
      const a = await makeRun();
      const b = await makeRun();
      await ageRun(a, 3 * DAY);
      await ageRun(b, 1 * DAY);
      const store = new BlobStore(join(b, 'blobs'));
      await store.put('orphan blob content');

      const planned = await gcCommand(parseArgs(['gc', '--keep', '1', '--dry-run']), out, cwd);

      expect(planned.runsRemoved).toBe(1);
      expect(planned.blobsRemoved).toBe(1);
      expect(planned.bytesReclaimed).toBeGreaterThan(0);
      expect(await exists(a), 'a dry run must not delete anything').toBe(true);
      expect(await store.count()).toBe(1);
      expect(text()).toMatch(/dry.run/i);
    });

    it('reports the same numbers the real run then delivers', async () => {
      const a = await makeRun();
      const b = await makeRun();
      await ageRun(a, 3 * DAY);
      await ageRun(b, 1 * DAY);
      await new BlobStore(join(b, 'blobs')).put('orphan blob content');

      const planned = await gcCommand(parseArgs(['gc', '--keep', '1', '--dry-run']), out, cwd);
      const done = await gcCommand(parseArgs(['gc', '--keep', '1']), out, cwd);

      expect(done).toEqual(planned);
    });
  });

  describe('accounting', () => {
    it.each(['raw', 'gzip'] as const)(
      'reports actual stored bytes when removing a run with %s blobs',
      async (format) => {
        const a = await makeRun([`padding ${'x'.repeat(9000)}`]);
        const b = await makeRun();
        const reader = await TraceReader.open(a);
        const ref = (await reader.events()).find((event) => isBlobRef(event.payload))?.payload;
        if (!isBlobRef(ref)) throw new Error('accounting fixture must contain a blob');
        const hex = ref.$blob.slice(7);
        const rawPath = join(a, 'blobs', hex.slice(0, 2), hex);
        const gzipPath = `${rawPath}.gz`;
        expect((await stat(gzipPath)).size).toBeLessThan(ref.bytes);
        if (format === 'raw') {
          // Emulate the legacy on-disk representation without changing the logical content.
          await writeFile(rawPath, await reader.blob(ref), { mode: 0o600 });
          await rm(gzipPath);
        }
        const storedBytes = (await stat(format === 'raw' ? rawPath : gzipPath)).size;
        if (format === 'raw') expect(storedBytes).toBe(ref.bytes);
        else expect(storedBytes).toBeLessThan(ref.bytes);
        await ageRun(a, 30 * DAY);
        await ageRun(b, 1 * DAY);
        const expected = await fileBytes(a);

        const result = await gcCommand(parseArgs(['gc', '--older-than', '7d']), out, cwd);

        // Include metadata too; never assume the raw payload length is a lower bound.
        expect(expected).toBeGreaterThan(storedBytes);
        expect(result).toEqual({ runsRemoved: 1, blobsRemoved: 0, bytesReclaimed: expected });
        expect(await exists(a)).toBe(false);
        expect(await exists(b)).toBe(true);
      },
    );
  });

  describe('cli wiring', () => {
    it('is reachable as `agenticreplay gc`, not an unknown command', async () => {
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        await makeRun();
        expect(await main(['gc', '--dry-run'], cwd)).toBe(0);
      } finally {
        stdout.mockRestore();
      }
    });

    it('exits non-zero when the arguments make no sense', async () => {
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        await makeRun();
        expect(await main(['gc', '--older-than', 'whenever'], cwd)).toBe(1);
      } finally {
        stdout.mockRestore();
      }
    });
  });

  describe('what survives', () => {
    it('leaves a surviving run readable and passing its own integrity check', async () => {
      const old = await makeRun();
      const keep = await makeRun([`spilled ${'x'.repeat(5000)}`, 'inline note']);
      await ageRun(old, 30 * DAY);
      await ageRun(keep, 1 * DAY);
      await new BlobStore(join(keep, 'blobs')).put(
        'an orphan that must not take a payload with it',
      );

      await gcCommand(parseArgs(['gc', '--older-than', '7d']), out, cwd);

      const reader = await TraceReader.open(keep);
      const events = await reader.events();
      expect(reader.problems()).toEqual([]);
      expect(events.length).toBeGreaterThan(2);
      const integrity = await reader.verifyIntegrity();
      expect(integrity.ok, 'gc must never touch events.jsonl').toBe(true);

      // The spilled payload is the one that lives in a blob; resolving it proves the sweep did
      // not take a referenced blob with the orphan.
      const spilled = events.find((e) => e.type === 'note' && e.payload !== undefined);
      expect(await reader.resolvePayload(spilled!)).toContain('spilled');
    });
  });
});

/**
 * gc decides what is unreferenced by reading the event log. A rotated run keeps its later events
 * in later files, and collecting a blob that only those files name is the one mistake this command
 * cannot take back.
 */
describe('gc on a rotated run', () => {
  it.each(['intact', 'missing', 'truncated'])(
    'keeps blobs from a later segment (%s)',
    async (mode) => {
      const root = await mkdtemp(join(tmpdir(), 'agenticreplay-gc-rot-'));
      const out = new Output({ write: () => {}, isTTY: false });
      const writer = await TraceWriter.create(join(root, '.agenticreplay', 'runs'), {
        adapter: { id: 'test' },
        argv: ['test'],
        cwd: root,
        agenticreplayVersion: '0.1.0',
        storageLimits: { eventBytes: 700, runEventBytes: 64 * 1024 },
      });
      try {
        await writer.append({ type: 'run.start', actor: 'agenticreplay' });
        for (let i = 0; i < 6; i++) {
          await writer.append({
            type: 'note',
            actor: 'agenticreplay',
            attrs: { pad: 'g'.repeat(150) },
          });
        }
        // Spilled to a blob, and only this later segment names its digest.
        const referenced = await writer.append({
          type: 'model.response',
          actor: 'model',
          payload: 'blob referenced only past the boundary '.repeat(400),
        });
        await writer.append({ type: 'run.end', actor: 'agenticreplay' });
        await writer.close(0);

        const names = (await readdir(writer.runDir)).filter((n) =>
          /^events(\.\d{6})?\.jsonl$/.test(n),
        );
        expect(names.length).toBeGreaterThan(1);
        const blobsBefore = await readdir(join(writer.runDir, 'blobs'), { recursive: true });
        expect(blobsBefore.length).toBeGreaterThan(0);
        const digest = isBlobRef(referenced.payload)
          ? referenced.payload.$blob.slice('sha256:'.length)
          : undefined;
        expect(digest, 'the payload should have spilled').toBeDefined();
        if (mode !== 'intact') {
          const paths = writer.eventPaths.slice(1);
          const segments = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
          const index = segments.findIndex((text) => text.includes(digest!));
          expect(index).toBeGreaterThanOrEqual(0);
          if (mode === 'missing') await rm(paths[index]!);
          else await writeFile(paths[index]!, '');
        }

        await gcCommand(parseArgs(['gc']), out, root);

        const blobsAfter = await readdir(join(writer.runDir, 'blobs'), { recursive: true });
        expect(blobsAfter).toEqual(blobsBefore);
        expect(
          blobsAfter.some((name) => String(name).includes(digest!)),
          'gc deleted a blob that a later segment references',
        ).toBe(true);
        // GC preserves both intact recordings and the evidence of prior damage.
        const reader = await TraceReader.open(writer.runDir);
        expect((await reader.verifyIntegrity()).ok).toBe(mode === 'intact');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
