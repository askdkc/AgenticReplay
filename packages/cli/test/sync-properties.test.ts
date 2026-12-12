import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceWriter, runsDir } from '@agenticreplay/core';
import { afterEach, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/args.js';
import { writeArchive } from '../src/archive.js';
import { listGatewayRuns, pullCommand } from '../src/commands/sync.js';
import { Output } from '../src/out.js';

const gateway = {
  AGENTICREPLAY_GATEWAY_URL: 'https://fixture.invalid',
  AGENTICREPLAY_GATEWAY_KEY: 'test',
};
afterEach(() => {
  vi.unstubAllGlobals();
});

// 7bdef90. Exercise the actual archive, lock, staging and replacement with no HTTP server.
it('refuses every damaged segment before replacing a local recording', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'ar-pull-'));
  try {
    const writer = await TraceWriter.create(runsDir(cwd), {
      cwd,
      argv: [],
      adapter: { id: 'test' },
      agenticreplayVersion: 'test',
      storageLimits: { eventBytes: 480, runEventBytes: 64000 },
    });
    for (let i = 0; i < 4; i++)
      await writer.append({
        type: 'note',
        actor: 'agenticreplay',
        attrs: { text: '例'.repeat(60) },
      });
    const manifest = await writer.close();
    const segments = manifest.integrity!.segments!;
    expect(segments.length).toBeGreaterThan(1);
    const before = await readFile(join(writer.runDir, 'manifest.json'), 'utf8');
    const id = writer.runId;
    const files = await Promise.all(
      segments.map(async (s) => ({
        name: id + '/' + s.name,
        bytes: await readFile(join(writer.runDir, s.name)),
      })),
    );
    const out = new Output({ write: () => {} });
    for (const [i] of files.entries()) {
      const changed = structuredClone(manifest);
      changed.integrity!.segments![i]!.sha256 = '0'.repeat(64);
      const zip = await writeArchive([
        { name: id + '/manifest.json', bytes: Buffer.from(JSON.stringify(changed)) },
        ...files,
      ]);
      vi.stubGlobal('fetch', async () => new Response(zip));
      await expect(
        pullCommand(parseArgs(['pull', id, '--force']), out, cwd, {
          ...gateway,
          XDG_CONFIG_HOME: cwd,
        }),
      ).rejects.toThrow(/damaged/);
      expect(await readFile(join(writer.runDir, 'manifest.json'), 'utf8')).toBe(before);
      expect(await readdir(runsDir(cwd))).toHaveLength(1);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// cb76386, 9bb4f81, e890955. Preserve order and units even when rows are interleaved with junk.
it('keeps valid gateway rows and normalizes the first usable timestamp', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'ar-list-'));
  try {
    const rows = [];
    const times = [];
    for (const key of ['started_at', 'first_ts', 'created_at'])
      for (const scale of [1, 1000, 1000000]) {
        const time = 1700000000 + times.length;
        times.push(time);
        rows.push(null, {}, false, {
          run_key: String(time),
          started_at: -1,
          first_ts: 0,
          created_at: 1800000000,
          [key]: time * scale,
        });
      }
    vi.stubGlobal('fetch', async () => Response.json({ data: { items: rows } }));
    const { runs, skipped } = await listGatewayRuns(parseArgs(['list', '--remote']), {
      ...gateway,
      XDG_CONFIG_HOME: cwd,
    });
    expect(skipped).toBe(3 * times.length);
    expect(runs.map((r) => r.startedAt)).toEqual(times);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
