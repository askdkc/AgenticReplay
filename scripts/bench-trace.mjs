// Run after npm run build. Pass --local to include read-only lookups in this workspace.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listRuns,
  resolveRunSelector,
  runGraph,
  runsDir,
  TraceWriter,
  TraceReader,
} from '@agenticreplay/core';

async function measure(label, fn) {
  await fn();
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  console.log(label, 'median ms', samples.sort((a, b) => a - b)[3].toFixed(3));
}

async function lookup(cwd) {
  const runs = await listRuns(cwd);
  if (!runs.length) return;
  const id = runs.at(-1).runId;
  const expected = runs.find((r) => r.runId === id);
  await measure('exact ID / ' + runs.length, async () =>
    assert.deepEqual(await resolveRunSelector(cwd, id), expected),
  );
  await measure('last / ' + runs.length, async () =>
    assert.deepEqual(await resolveRunSelector(cwd, 'last'), runs[0]),
  );
}

if (process.argv.includes('--local')) {
  await lookup('.');
  // Exclude disk I/O and payload resolution. Report only timings and counts.
  const runs = await listRuns('.');
  const traces = [];
  for (const run of runs) traces.push(await (await TraceReader.open(run.dir)).events());
  await measure('in-memory graphs / ' + traces.length, () => traces.map(runGraph));
}
const cwd = await mkdtemp(join(tmpdir(), 'ar-lookup-'));
try {
  for (let i = 0; i < 1000; i++) {
    const id = i.toString(16).padStart(12, '0');
    const dir = join(runsDir(cwd), '20261101000000-example-title-' + id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({ run_id: 'run_' + id, created_at: new Date(i * 1000).toISOString() }),
    );
  }
  await lookup(cwd);
  for (const eventBytes of [64 * 1024 * 1024, 4096]) {
    await measure('1500 notes + seal / ' + eventBytes + ' bytes per file', async () => {
      const writer = await TraceWriter.create(cwd, {
        adapter: { id: 'test' },
        argv: [],
        cwd,
        envAllowlist: [],
        agenticreplayVersion: 'test',
        storageLimits: { eventBytes, runEventBytes: 64 * 1024 * 1024 },
      });
      for (let i = 0; i < 1500; i++)
        await writer.append({
          type: 'note',
          actor: 'agenticreplay',
          attrs: { i, text: 'example' },
        });
      assert.equal((await writer.close()).counts.events, 1500);
    });
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}

for (const turns of [100, 1000, 20000, 40000]) {
  const events = [];
  for (let turn = 0; turn < turns; turn++) {
    const path = 'src/file-' + turn + '.ts';
    const base = { turn, ts: '2026-11-01T00:00:00Z', mono_us: turn };
    events.push({
      ...base,
      seq: events.length,
      type: 'tool.call',
      actor: 'model',
      attrs: { input: { path } },
    });
    events.push({
      ...base,
      seq: events.length,
      type: 'fs.change',
      actor: 'agenticreplay',
      attrs: { path },
    });
  }
  await measure('graph / ' + turns, () => assert.equal(runGraph(events).edges.length, turns));
}
