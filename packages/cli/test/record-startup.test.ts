import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceReader, listRuns } from '@agenticreplay/core';
import { it, expect, vi } from 'vitest';
import { parseArgs } from '../src/args.js';
import { recordCommand } from '../src/commands/record.js';
import { Output } from '../src/out.js';
import { createProxy } from '@agenticreplay/proxy';

vi.mock('@agenticreplay/proxy', async (original) => ({
  ...(await original<typeof import('@agenticreplay/proxy')>()),
  createProxy: vi.fn(),
}));

it.each(['EPERM', 'EACCES', 'EADDRINUSE'])(
  'leaves a recoverable trace after a %s startup failure',
  async (code) => {
    const cwd = await mkdtemp(join(tmpdir(), 'ar-record-startup-'));
    try {
      const error = Object.assign(new Error('listen failed'), { code });
      vi.mocked(createProxy).mockRejectedValueOnce(error);
      const args = parseArgs([
        'record',
        'generic-openai',
        '--no-fs',
        '--no-shell',
        '--no-agent-spans',
        '--',
        process.execPath,
      ]);
      await expect(recordCommand(args, new Output({ write: () => {} }), cwd)).rejects.toBe(error);
      const [run] = await listRuns(cwd);
      const reader = await TraceReader.open(run!.dir);
      expect(reader.manifest().capture?.status).toBe('incomplete');
      expect((await reader.verifyIntegrity()).state).toBe('unsealed');
      expect(await reader.events()).toEqual([]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
