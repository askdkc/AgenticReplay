import type { IncomingMessage } from 'node:http';
import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { responseCapture } from '../src/codex-websocket.js';
import type {
  InterceptFailure,
  NetExchange,
  TlsInterceptOptions,
  WebSocketObservation,
} from '../src/intercept.js';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const create = () => encode({ type: 'response.create', model: 'fixture', input: [] });
const terminal = (id: string) =>
  encode({ type: 'response.completed', response: { id, status: 'completed', output: [] } });
function fixture(
  maxCaptured = 4096,
  available = 1e6,
  save?: (event: WebSocketObservation) => Promise<void>,
  callbacks?: Partial<TlsInterceptOptions>,
) {
  const exchanges: NetExchange[] = [];
  const observations: WebSocketObservation[] = [];
  let held = 0;
  const capture = responseCapture({ headers: {}, url: '/responses' } as IncomingMessage, {
    target: { host: 'fixture.invalid', port: 443 },
    ca: undefined,
    maxCaptured,
    secretHeaders: new Set(),
    capture: true,
    budget: {
      reserve(bytes) {
        const n = Math.min(bytes, available - held);
        held += n;
        return n;
      },
      release(bytes) {
        held -= bytes;
      },
    },
    callbacks: {
      onNetExchange(exchange) {
        exchanges.push(exchange);
      },
      onWebSocketObservation(event) {
        observations.push(event);
        return save?.(event);
      },
      ...callbacks,
    },
  });
  return { capture, exchanges, observations, held: () => held };
}

it('keeps Codex connection notifications separate from warmup and model responses', async () => {
  const { capture, exchanges, observations } = fixture();
  const notifications = [
    { type: 'codex.rate_limits', rate_limits: {} },
    { type: 'codex.response.metadata', headers: {} },
    { type: 'responsesapi.websocket_timing', timing_metrics: { response_id: 'warmup' } },
  ];
  capture.response(encode(notifications[0]), false);
  capture.request(encode({ type: 'response.create', generate: false, input: [] }), false);
  capture.response(encode(notifications[0]), false);
  capture.response(encode(notifications[1]), false);
  capture.response(encode({ type: 'response.created', response: { id: 'warmup' } }), false);
  capture.response(encode(notifications[2]), false);
  capture.response(terminal('warmup'), false);
  capture.response(encode(notifications[2]), false);
  capture.request(create(), false);
  capture.response(encode(notifications[0]), false);
  capture.response(encode(notifications[1]), false);
  capture.response(encode({ type: 'response.created', response: { id: 'answer' } }), false);
  capture.response(terminal('answer'), false);
  capture.close();
  await capture.drained;
  expect(exchanges).toHaveLength(2);
  expect(exchanges.every((e) => e.responseComplete && e.correlation === 'matched')).toBe(true);
  expect(exchanges[0]?.codexWarmup).toBe(true);
  expect(observations.some((e) => e.state === 'lost')).toBe(false);
  for (const notification of notifications) {
    expect(observations.some((e) => e.payload === JSON.stringify(notification))).toBe(true);
    expect(exchanges.every((e) => !e.responseBody?.includes(notification.type))).toBe(true);
  }
});

it('drains a normal cancellation by its known response ID and retains the incomplete exchange', async () => {
  const { capture, exchanges, observations, held } = fixture();
  capture.request(create(), false);
  capture.response(encode({ type: 'response.created', response: { id: 'old' } }), false);
  capture.request(encode({ type: 'response.cancel', response_id: 'old' }), false);
  capture.response(
    encode({ type: 'response.incomplete', response: { id: 'old', status: 'cancelled' } }),
    false,
  );
  capture.request(create(), false);
  capture.response(terminal('new'), false);
  capture.close();
  capture.close();
  capture.frameFailure('server', Buffer.from('late parser shutdown'));
  await tick();
  expect(exchanges).toHaveLength(2);
  expect(exchanges[0]).toMatchObject({
    correlation: 'matched',
    responseComplete: false,
    captureReasons: ['cancel_observed'],
  });
  expect(exchanges[0]!.abandoned).toBeUndefined();
  expect(exchanges[1]).toMatchObject({ correlation: 'matched', responseComplete: true });
  expect(observations.find((o) => o.recovery === 'cancel_terminal')?.state).toBe('ready');
  expect(observations.filter((o) => o.kind === 'close')).toHaveLength(1);
  expect(observations.at(-1)?.kind).toBe('close');
  expect(held()).toBe(0);
});

it('bounds queued metadata under a stalled writer and drains an explicit omission range before close', async () => {
  const release = Promise.withResolvers<void>();
  const { capture, observations, held } = fixture(4096, 1e6, () => release.promise);
  for (let n = 0; n < 1000; n++) capture.response(terminal('unsolicited'), false);
  capture.close();
  expect(observations).toHaveLength(256);
  release.resolve();
  await capture.drained;
  expect(observations).toHaveLength(258);
  expect(observations.at(-2)).toMatchObject({
    kind: 'diagnostic',
    reason: 'buffer_limit',
    omission: 'buffer_limit',
    sequence: 257,
    throughSequence: 1002,
    omittedObservations: 746,
  });
  expect(observations.at(-1)).toMatchObject({ kind: 'close', sequence: 1003 });
  expect(held()).toBe(0);
});

it.each([
  'overlap',
  'cancel-overlap',
  'mismatch',
  'duplicate',
  'unsolicited',
  'invalid-json',
  'binary',
  'missing-id',
  'cancel-mismatch',
])('keeps %s loss sticky and never gives a delayed reply to the next request', async (scenario) => {
  const { capture, exchanges, observations } = fixture();
  if (scenario === 'unsolicited') capture.response(terminal('old'), false);
  else if (scenario === 'invalid-json') capture.request(Buffer.from('{'), false);
  else if (scenario === 'binary') capture.request(Buffer.from('binary'), true);
  else {
    capture.request(create(), false);
    capture.response(encode({ type: 'response.created', response: { id: 'old' } }), false);
    if (scenario === 'overlap') capture.request(create(), false);
    if (scenario === 'cancel-overlap') {
      capture.request(encode({ type: 'response.cancel' }), false);
      capture.request(create(), false);
    }
    if (scenario === 'mismatch') capture.response(terminal('other'), false);
    if (scenario === 'missing-id') capture.response(encode({ type: 'error' }), false);
    if (scenario === 'cancel-mismatch')
      capture.request(encode({ type: 'response.cancel', response_id: 'other' }), false);
    if (scenario === 'duplicate') {
      capture.response(terminal('old'), false);
      capture.request(create(), false);
      capture.response(terminal('old'), false);
    }
  }
  const boundary = observations.find((o) => o.lostAt !== undefined)!;
  expect(boundary.state).toBe('lost');
  capture.request(create(), false);
  capture.response(terminal('old'), false);
  capture.response(terminal('new'), false);
  await tick();
  const last = exchanges.at(-1)!;
  expect(last.correlation).toBe('lost');
  expect(last.requestBody).toBe(create().toString());
  expect(last.captureReasons).toContain('correlation_lost');
  expect(last.requestTruncated).toBe(false);
  expect(last.abandoned).toBeUndefined();
  const after = observations.filter((o) => o.sequence >= boundary.sequence);
  expect(after.every((o) => o.state === 'lost' && o.lostAt === boundary.sequence)).toBe(true);
  expect(after.filter((o) => o.direction === 'server').at(-1)?.payload).toBe(
    terminal('new').toString(),
  );
});

it('rejects reuse of any completed ID, including one older than the last response', async () => {
  const { capture, exchanges } = fixture();
  for (const id of ['first', 'second', 'first']) {
    capture.request(create(), false);
    capture.response(terminal(id), false);
    await tick();
  }
  expect(exchanges.map((e) => e.correlation)).toEqual(['matched', 'matched', 'lost']);
});

it('correlates standard item-ID deltas after response.created and rejects delayed items from the old response', async () => {
  const { capture, exchanges } = fixture();
  capture.request(create(), false);
  capture.response(encode({ type: 'response.created', response: { id: 'first' } }), false);
  capture.response(
    encode({ type: 'response.output_item.added', item: { id: 'item_old', type: 'message' } }),
    false,
  );
  capture.response(
    encode({ type: 'response.output_text.delta', item_id: 'item_old', delta: 'hello' }),
    false,
  );
  capture.response(terminal('first'), false);
  await tick();
  expect(exchanges[0]?.responseComplete).toBe(true);
  expect(exchanges[0]?.responseBody).toContain('hello');
  capture.request(create(), false);
  capture.response(encode({ type: 'response.created', response: { id: 'second' } }), false);
  capture.response(
    encode({ type: 'response.output_text.delta', item_id: 'item_old', delta: 'late' }),
    false,
  );
  capture.response(terminal('second'), false);
  await tick();
  expect(exchanges[1]?.correlation).toBe('lost');
  expect(exchanges[1]?.responseBody).not.toContain('late');
});

it('initializes independent connections without old response IDs or correlation loss', async () => {
  const first = fixture();
  first.capture.response(terminal('same'), false);
  first.capture.close();
  const second = fixture();
  second.capture.request(create(), false);
  second.capture.response(terminal('same'), false);
  await tick();
  expect(second.exchanges[0]?.responseComplete).toBe(true);
  expect(second.observations[0]).toMatchObject({ state: 'ready', recovery: 'new_connection' });
  expect(second.observations[0]?.connectionId).not.toBe(first.observations[0]?.connectionId);
});

it('does not claim a request with no observed response was matched or client-aborted', async () => {
  const { capture, exchanges } = fixture();
  capture.request(create(), false);
  capture.close();
  await capture.drained;
  expect(exchanges[0]).toMatchObject({
    correlation: 'unconfirmed',
    requestBody: create().toString(),
    responseComplete: false,
    captureReasons: ['connection_closed'],
  });
  expect(exchanges[0]?.abandoned).toBeUndefined();
});

it.each(['body_limit', 'buffer_limit'] as const)(
  'distinguishes %s from correlation loss',
  async (reason) => {
    const { capture, observations, exchanges, held } = fixture(
      reason === 'body_limit' ? 20 : 4096,
      reason === 'buffer_limit' ? 10 : 1e6,
    );
    capture.request(create(), false);
    capture.response(terminal('one'), false);
    await tick();
    expect(observations.find((o) => o.kind === 'message')?.omission).toBe(reason);
    expect(exchanges[0]?.captureReasons).toContain(reason);
    expect(exchanges[0]?.correlation).toBe('matched');
    expect(held()).toBe(0);
  },
);

it('coalesces 14,787 callback rejections while attempting every save', async () => {
  const failures: InterceptFailure[] = [];
  const error = Object.assign(new TypeError('fixture-secret'), { code: 'ENOSPC' });
  const { capture, observations, held } = fixture(
    4096,
    1e6,
    async () => {
      throw error;
    },
    {
      onFailure: (failure) => {
        failures.push(failure);
      },
    },
  );
  const notification = encode({ type: 'codex.rate_limits' });
  for (let i = 0; i < 14_785; i++) {
    capture.response(notification, false);
    if (i % 200 === 0) await tick();
  }
  capture.close();
  await capture.drained;

  const emitted = failures.filter((failure) => failure.captureDiagnostic?.emit ?? true);
  expect(observations).toHaveLength(14_787);
  expect(emitted).toHaveLength(15);
  expect(failures).toHaveLength(14_788);
  expect(emitted.at(-1)?.captureDiagnostic).toMatchObject({
    phase: 'observation',
    errorType: 'TypeError',
    errorCode: 'ENOSPC',
    count: 14_787,
    summary: 'final',
  });
  expect(JSON.stringify(failures)).not.toContain('fixture-secret');
  expect(held()).toBe(0);
});

it('classifies each callback phase and isolates failing diagnostic callbacks', async () => {
  const failures: InterceptFailure[] = [];
  const getter = vi.fn(() => {
    throw new Error('secret-getter');
  });
  const proxy = Proxy.revocable(new Error('secret-proxy'), {});
  proxy.revoke();
  let requests = 0;
  let exchanges = 0;
  const { capture, held } = fixture(4096, 1e6, undefined, {
    onWebSocketObservation(event) {
      if (event.kind === 'open')
        throw Object.defineProperty(new SyntaxError('secret-message'), 'code', { get: getter });
      if (event.kind === 'close') throw proxy.proxy;
    },
    onRequestStart() {
      if (++requests === 1)
        throw Object.assign(new RangeError('secret-path'), { code: 'secret-code' });
    },
    async onNetExchange() {
      exchanges++;
      throw Object.assign(new Error('secret-request'), { code: 'EIO' });
    },
    onFailure(failure) {
      failures.push(failure);
      if (failures.length % 2) throw new Error('secret-report');
      return Promise.reject(new Error('secret-report'));
    },
  });
  for (const id of ['one', 'two']) {
    capture.request(create(), false);
    capture.response(terminal(id), false);
  }
  expect(() => capture.close()).not.toThrow();
  await capture.drained;
  expect(requests).toBe(2);
  expect(exchanges).toBe(1);
  expect(failures.map((f) => f.captureDiagnostic)).toMatchObject([
    { phase: 'observation', errorType: 'SyntaxError', errorCode: 'UNKNOWN' },
    { phase: 'request_start', errorType: 'RangeError', errorCode: 'UNKNOWN' },
    { phase: 'observation', errorType: 'Unknown', errorCode: 'UNKNOWN' },
    { phase: 'exchange', errorType: 'Error', errorCode: 'EIO' },
  ]);
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(failures)).not.toContain('secret-');
  expect(held()).toBe(0);
});

it('waits for overflow, deferred close and late exchange rejection before the final summary', async () => {
  const observations = Promise.withResolvers<void>();
  const exchange = Promise.withResolvers<void>();
  const failures: InterceptFailure[] = [];
  const error = new Error('fixture');
  const { capture, held } = fixture(4096, 1e6, undefined, {
    onWebSocketObservation(event) {
      if (event.kind === 'close' || event.kind === 'diagnostic' || event.kind === 'open')
        throw error;
      return observations.promise;
    },
    onNetExchange: () => exchange.promise,
    onFailure: (failure) => {
      failures.push(failure);
    },
  });
  capture.request(create(), false);
  const notification = encode({ type: 'codex.rate_limits' });
  for (let i = 0; i < 260; i++) capture.response(notification, false);
  capture.close();
  observations.resolve();
  await tick();
  expect(failures.map((f) => f.captureDiagnostic?.count)).toEqual([1, 2, 3]);
  expect(failures.every((f) => !f.captureDiagnostic?.summary)).toBe(true);
  expect(held()).toBeGreaterThan(0);
  exchange.reject(error);
  await capture.drained;
  expect(failures.map((f) => f.captureDiagnostic?.count)).toEqual([1, 2, 3, 1, 3]);
  expect(failures.at(-1)?.captureDiagnostic).toMatchObject({
    phase: 'observation',
    summary: 'final',
  });
  expect(held()).toBe(0);
});

it('emits pending cumulative counts every 60 seconds and clears each connection timer', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(100);
    const failures: InterceptFailure[] = [];
    const callbacks = {
      onWebSocketObservation() {
        throw 'fixture-non-error';
      },
      onFailure(failure: InterceptFailure) {
        failures.push(failure);
      },
    };
    const first = fixture(4096, 1e6, undefined, callbacks).capture;
    const second = fixture(4096, 1e6, undefined, callbacks).capture;
    expect(vi.getTimerCount()).toBe(2);
    const notification = encode({ type: 'codex.rate_limits' });
    first.response(notification, false);
    vi.advanceTimersByTime(20_000);
    first.response(notification, false);
    vi.advanceTimersByTime(39_999);
    expect(failures).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(failures.at(-1)?.captureDiagnostic).toMatchObject({
      summary: 'periodic',
      count: 3,
      firstAt: 100,
      lastAt: 20_100,
      errorCode: 'UNKNOWN',
      errorType: 'Unknown',
    });
    vi.advanceTimersByTime(120_000);
    first.close();
    second.close();
    await Promise.all([first.drained, second.drained]);
    expect(failures.filter((f) => f.captureDiagnostic?.summary)).toHaveLength(1);
    expect(failures.map((f) => f.captureDiagnostic?.count)).toEqual([1, 1, 2, 3, 3, 4, 2]);
    expect(failures[0]?.connectionId).not.toBe(failures[1]?.connectionId);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

// f3b5e9b. An uncorrelated frame is a one-way transition on this connection.
it('preserves the loss boundary and releases reservations after any short frame history', async () => {
  for (let code = 0; code < 4 ** 3; code++) {
    const { capture, observations, held } = fixture();
    capture.request(Buffer.from('{'), false);
    for (let i = 0; i < 3; i++) {
      switch (Math.floor(code / 4 ** i) % 4) {
        case 0:
          capture.request(create(), false);
          break;
        case 1:
          capture.response(terminal(String(i)), false);
          break;
        case 2:
          capture.response(encode({ type: 'codex.rate_limits' }), false);
          break;
        case 3:
          capture.request(encode({ type: 'response.cancel' }), false);
          break;
      }
    }
    capture.close();
    await capture.drained;
    const lost = observations.find((o) => o.lostAt !== undefined)!;
    expect(lost).toBeDefined();
    for (const o of observations.filter((o) => o.sequence >= lost.sequence))
      expect([o.state, o.lostAt], String(code)).toEqual([
        o.kind === 'close' ? 'closed' : 'lost',
        lost.sequence,
      ]);
    expect(held()).toBe(0);
  }
});
