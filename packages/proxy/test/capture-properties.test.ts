import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { expect, it } from 'vitest';
import { captureFailures, type CaptureDiagnostic } from '../src/capture-failure.js';
import { fetchWithReconnect } from '../src/upstream-reconnect.js';

it('217ea5b reports powers of two and exactly one pending final count per phase', () => {
  for (let n = 1; n <= 65; n++) {
    const reports: CaptureDiagnostic[] = [];
    const failures = captureFailures((d) => {
      if (d.emit) reports.push(d);
    });
    const phases = ['request_start', 'observation', 'exchange'] as const;
    for (let i = 0; i < n; i++)
      for (const phase of phases) failures.record(phase, new Error('private'));
    failures.finish();
    failures.finish();
    const counts = Array.from({ length: n }, (_, i) => i + 1).filter(
      (k) => Number.isInteger(Math.log2(k)) || k === n,
    );
    for (const phase of phases)
      expect(reports.filter((r) => r.phase === phase).map((r) => r.count)).toEqual(counts);
    expect(JSON.stringify(reports)).not.toContain('private');
  }
});

it('e180adf never retries a mixed failure if any address may already have sent bytes', async () => {
  for (const syscall of ['read', 'write', 'send'])
    for (let bad = 0; bad < 4; bad++) {
      const client = new EventEmitter();
      const failure = new AggregateError(
        Array.from({ length: 4 }, (_, i) =>
          Object.assign(new Error(), {
            code: 'ECONNRESET',
            syscall: i === bad ? syscall : 'connect',
          }),
        ),
      );
      let sends = 0;
      const send = async () => {
        if (++sends > 1) throw new Error('unexpected retry');
        throw failure;
      };
      await expect(
        fetchWithReconnect(
          send,
          'https://fixture.invalid',
          { body: 'test' },
          client as ServerResponse,
          new AbortController().signal,
        ),
      ).rejects.toBe(failure);
      expect(sends).toBe(1);
      expect(client.listenerCount('close')).toBe(0);
    }
});
