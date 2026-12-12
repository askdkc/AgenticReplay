import type { EventType, TraceEvent } from '@agenticreplay/schema';
import { describe, expect, it } from 'vitest';
import { causalChain, chainTo, pickChainTarget, runGraph, turnsOf } from '../src/graph.js';

function ev(seq: number, type: EventType, over: Partial<TraceEvent> = {}): TraceEvent {
  return {
    seq,
    ts: '2026-08-29T10:00:00.000Z',
    mono_us: seq * 1000,
    turn: 0,
    type,
    actor: 'agenticreplay',
    ...over,
  };
}

describe('turnsOf', () => {
  it('groups events into turns with their span', () => {
    const events = [
      ev(0, 'run.start'),
      ev(1, 'note'),
      ev(2, 'note', { turn: 1 }),
      ev(3, 'run.end', { turn: 1 }),
    ];
    const turns = turnsOf(events);
    expect(turns.map((t) => [t.turn, t.startSeq, t.endSeq])).toEqual([
      [0, 0, 1],
      [1, 2, 3],
    ]);
    expect(turns[1]?.events.map((e) => e.seq)).toEqual([2, 3]);
  });

  it('orders turns numerically even when the log interleaves them', () => {
    const events = [
      ev(0, 'note', { turn: 2 }),
      ev(1, 'note', { turn: 1 }),
      ev(2, 'note', { turn: 2 }),
    ];
    expect(turnsOf(events).map((t) => t.turn)).toEqual([1, 2]);
    expect(turnsOf(events)[1]?.events).toHaveLength(2);
  });

  it('handles an empty trace', () => {
    expect(turnsOf([])).toEqual([]);
  });
});

describe('causalChain', () => {
  const events = [
    ev(0, 'run.start'),
    ev(1, 'model.request', { causes: [0] }),
    ev(2, 'model.response', { causes: [1] }),
    ev(3, 'tool.call', { causes: [2] }),
    ev(4, 'note'),
  ];

  it('walks causes transitively, oldest first, ending at the event asked about', () => {
    expect(causalChain(events, 3).map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  });

  it('returns just the event when nothing caused it', () => {
    expect(causalChain(events, 4).map((e) => e.seq)).toEqual([4]);
  });

  it('visits a shared ancestor once', () => {
    const diamond = [
      ev(0, 'run.start'),
      ev(1, 'tool.call', { causes: [0] }),
      ev(2, 'tool.call', { causes: [0] }),
      ev(3, 'note', { causes: [1, 2] }),
    ];
    expect(causalChain(diamond, 3).map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  });

  it('terminates on a malformed cycle instead of hanging', () => {
    const cyclic = [ev(0, 'note', { causes: [1] }), ev(1, 'note', { causes: [0] })];
    expect(causalChain(cyclic, 1).map((e) => e.seq)).toEqual([0, 1]);
  });

  it('skips a cause that is not in the trace, since readers may drop unknown events', () => {
    const gapped = [ev(0, 'run.start'), ev(2, 'note', { causes: [1, 0] })];
    expect(causalChain(gapped, 2).map((e) => e.seq)).toEqual([0, 2]);
  });

  it('reports a seq that is not in the trace', () => {
    expect(() => causalChain(events, 42)).toThrow(/42/);
  });
});

describe('runGraph', () => {
  /** One turn: the model calls a tool, the tool edits a file and runs a check that fails. */
  const turn: TraceEvent[] = [
    ev(3, 'model.response', { turn: 1, actor: 'model' }),
    ev(4, 'tool.call', {
      turn: 1,
      actor: 'model',
      attrs: { name: 'bash', input: { command: 'node --check auth.ts' } },
    }),
    ev(5, 'fs.change', { turn: 1, attrs: { path: 'auth.ts', status: 'modified' } }),
    ev(6, 'shell.exec', { turn: 1, attrs: { argv: ['sh', '-c', 'node --check auth.ts'] } }),
    ev(7, 'shell.result', { turn: 1, causes: [6], attrs: { exit_code: 1 } }),
  ];

  it('makes one node per event, carrying what a reader needs to label it', () => {
    const g = runGraph([ev(0, 'run.start'), ev(1, 'note', { turn: 2 })]);
    expect(g.nodes).toEqual([
      { seq: 0, turn: 0, type: 'run.start' },
      { seq: 1, turn: 2, type: 'note' },
    ]);
  });

  it('turns every recorded cause into a forward edge, because a reader wants "9 caused 10"', () => {
    const g = runGraph([ev(0, 'shell.exec'), ev(1, 'shell.result', { causes: [0] })]);
    expect(g.edges).toEqual([
      { from: 0, to: 1, kind: 'recorded', rule: 'shell result answers its exec' },
    ]);
  });

  it('falls back to naming the field when a recorded pair has no known explanation', () => {
    const g = runGraph([ev(0, 'note'), ev(1, 'note', { causes: [0] })]);
    expect(g.edges[0]?.rule).toBe('causes');
  });

  it('infers a shell command from the tool call whose input carries its argv', () => {
    const g = runGraph(turn);
    expect(g.edges).toContainEqual({
      from: 4,
      to: 6,
      kind: 'inferred',
      rule: 'argv matches tool input, same or previous turn',
    });
  });

  it('infers a file change from the tool call whose input names the path', () => {
    const g = runGraph(turn);
    expect(g.edges).toContainEqual({
      from: 4,
      to: 5,
      kind: 'inferred',
      rule: 'changed path appears in tool input, same or previous turn',
    });
  });

  /**
   * The case a fixture would never have produced, and an end-to-end recording did on its second
   * run: the agent had not finished writing when the turn's snapshot was taken, so the change it
   * made surfaced in the *next* turn's snapshot. A same-turn rule made the graph differ between
   * two identical runs, which is worse than a rule that is merely approximate.
   */
  it('attributes a change the snapshot only got round to reporting a turn later', () => {
    const late = [
      ev(4, 'tool.call', { turn: 1, attrs: { name: 'edit', input: { path: 'auth.ts' } } }),
      ev(5, 'fs.snapshot', { turn: 1, attrs: { changes: 0 } }),
      ev(10, 'fs.change', { turn: 2, attrs: { path: 'auth.ts' } }),
    ];
    expect(runGraph(late).edges).toContainEqual({
      from: 4,
      to: 10,
      kind: 'inferred',
      rule: 'changed path appears in tool input, same or previous turn',
    });
  });

  it('reaches back one turn and no further, since an earlier snapshot would have reported it', () => {
    const stale = [
      ev(4, 'tool.call', { turn: 1, attrs: { name: 'edit', input: { path: 'auth.ts' } } }),
      ev(20, 'fs.change', { turn: 3, attrs: { path: 'auth.ts' } }),
    ];
    expect(runGraph(stale).edges).toEqual([]);
  });

  it('prefers the nearest turn when an older call also names the path', () => {
    const twice = [
      ev(4, 'tool.call', { turn: 1, attrs: { name: 'edit', input: { path: 'auth.ts' } } }),
      ev(8, 'tool.call', { turn: 2, attrs: { name: 'edit', input: { path: 'auth.ts' } } }),
      ev(10, 'fs.change', { turn: 2, attrs: { path: 'auth.ts' } }),
    ];
    expect(runGraph(twice).edges.filter((e) => e.kind === 'inferred')).toEqual([
      {
        from: 8,
        to: 10,
        kind: 'inferred',
        rule: 'changed path appears in tool input, same or previous turn',
      },
    ]);
  });

  // Refusing beats guessing: a wrong edge is worse than a missing one, because the missing one
  // is visible and the wrong one is not.
  it('refuses to infer when two tool calls in the nearest turn both match', () => {
    const ambiguous = [
      ev(4, 'tool.call', { turn: 1, attrs: { name: 'bash', input: { command: 'npm test' } } }),
      ev(5, 'tool.call', { turn: 1, attrs: { name: 'bash', input: { command: 'npm test' } } }),
      ev(6, 'shell.exec', { turn: 1, attrs: { argv: ['sh', '-c', 'npm test'] } }),
    ];
    expect(runGraph(ambiguous).edges.filter((e) => e.kind === 'inferred')).toEqual([]);
  });

  it('never points an edge backwards in time, which the spec forbids of causes', () => {
    const backwards = [
      ev(6, 'shell.exec', { turn: 1, attrs: { argv: ['sh', '-c', 'npm test'] } }),
      ev(9, 'tool.call', { turn: 1, attrs: { name: 'bash', input: { command: 'npm test' } } }),
    ];
    expect(runGraph(backwards).edges).toEqual([]);
  });

  it('handles an empty trace', () => {
    expect(runGraph([])).toEqual({ nodes: [], edges: [] });
  });
});

describe('chainTo', () => {
  /** The README's bug: the check failed and the run exited 0 anyway. */
  const run: TraceEvent[] = [
    ev(9, 'model.response', { turn: 2, attrs: { stop_reason: 'tool_use' } }),
    ev(10, 'tool.call', {
      turn: 2,
      causes: [9],
      attrs: { name: 'bash', input: { command: 'node --check x.ts' } },
    }),
    ev(11, 'shell.exec', { turn: 2, attrs: { argv: ['sh', '-c', 'node --check x.ts'] } }),
    ev(12, 'shell.result', { turn: 2, causes: [11], attrs: { exit_code: 1 } }),
    ev(13, 'note', { turn: 2 }),
  ];

  it('walks recorded and inferred edges alike, which is the point of deriving the graph', () => {
    expect(chainTo(runGraph(run), 12).nodes.map((n) => n.seq)).toEqual([9, 10, 11, 12]);
  });

  it('drops events that did not contribute, so the chain is the claim', () => {
    expect(chainTo(runGraph(run), 12).nodes.map((n) => n.seq)).not.toContain(13);
  });

  it('keeps the edges between the events it kept, and no others', () => {
    expect(chainTo(runGraph(run), 12).edges.map((e) => [e.from, e.to])).toEqual([
      [9, 10],
      [10, 11],
      [11, 12],
    ]);
  });

  it('returns just the event when nothing caused it', () => {
    expect(chainTo(runGraph(run), 9).nodes.map((n) => n.seq)).toEqual([9]);
  });

  it('reports a seq that is not in the trace', () => {
    expect(() => chainTo(runGraph(run), 42)).toThrow(/42/);
  });
});

describe('pickChainTarget', () => {
  it('picks a shell command that exited non-zero, which is usually the story', () => {
    const events = [
      ev(1, 'fs.change', { attrs: { path: 'a.ts' } }),
      ev(2, 'shell.result', { attrs: { exit_code: 1 } }),
    ];
    expect(pickChainTarget(events)).toBe(2);
  });

  it('ignores a shell command that succeeded', () => {
    const events = [ev(1, 'shell.result', { attrs: { exit_code: 0 } })];
    expect(pickChainTarget(events)).toBeUndefined();
  });

  it('takes the last failure when several failed, since that is where the run ended up', () => {
    const events = [
      ev(1, 'shell.result', { attrs: { exit_code: 1 } }),
      ev(5, 'shell.result', { attrs: { exit_code: 2 } }),
    ];
    expect(pickChainTarget(events)).toBe(5);
  });

  it('falls back to a tool that reported an error', () => {
    const events = [
      ev(1, 'fs.change', { attrs: { path: 'a.ts' } }),
      ev(2, 'tool.result', { attrs: { is_error: true } }),
    ];
    expect(pickChainTarget(events)).toBe(2);
  });

  it('falls back to the last file the run changed when nothing failed', () => {
    const events = [
      ev(1, 'fs.change', { attrs: { path: 'a.ts' } }),
      ev(4, 'fs.change', { attrs: { path: 'b.ts' } }),
      ev(5, 'model.response'),
    ];
    expect(pickChainTarget(events)).toBe(4);
  });

  // Refusing beats drawing something arbitrary: a card gets screenshotted whether or not it is
  // the interesting one, so a bad pick travels further than no card at all.
  it('picks nothing from a run where nothing stands out', () => {
    expect(
      pickChainTarget([ev(0, 'run.start'), ev(1, 'model.request'), ev(2, 'run.end')]),
    ).toBeUndefined();
  });
});

/**
 * Found in review. A graph is about structure, and `agenticreplay_graph` answers an agent whose context the
 * answer lands in — so copying `attrs` whole put every `tool.call`'s complete `input`, file bodies
 * and all, into the reply. `agenticreplay show` clamps every field for the same reason; the full value is a
 * `agenticreplay events` away.
 */
describe('runGraph node attrs', () => {
  const body = 'x'.repeat(5000);

  it('clamps a long value rather than carrying a whole file into an answer', () => {
    const g = runGraph([
      ev(1, 'tool.call', { attrs: { name: 'edit', input: { path: 'a.ts', content: body } } }),
    ]);
    expect(JSON.stringify(g.nodes).length).toBeLessThan(1000);
  });

  it('says a value was clamped instead of quietly truncating it', () => {
    const g = runGraph([ev(1, 'tool.call', { attrs: { input: { content: body } } })]);
    expect(JSON.stringify(g.nodes[0]?.attrs)).toContain('…');
  });

  it('leaves the short values a reader actually labels nodes with alone', () => {
    const g = runGraph([
      ev(1, 'shell.result', { attrs: { exit_code: 1, duration_ms: 43 } }),
      ev(2, 'fs.change', { attrs: { path: 'src/auth.ts', status: 'modified' } }),
    ]);
    expect(g.nodes[0]?.attrs).toEqual({ exit_code: 1, duration_ms: 43 });
    expect(g.nodes[1]?.attrs).toEqual({ path: 'src/auth.ts', status: 'modified' });
  });

  it('keeps the shape of a nested value, since a label may read a key inside it', () => {
    const g = runGraph([ev(1, 'tool.call', { attrs: { input: { path: 'a.ts', content: body } } })]);
    const input = (g.nodes[0]?.attrs?.['input'] ?? {}) as Record<string, unknown>;
    expect(input['path']).toBe('a.ts');
    expect(String(input['content']).length).toBeLessThan(300);
  });
});

it('agrees with the nearest unique earlier call for every four-call turn assignment', () => {
  for (let code = 0; code < 5 ** 4; code++) {
    const effect = ev(4, 'fs.change', { turn: 2, attrs: { path: 'file' } });
    const calls = [0, 1, 3, 5].map((seq, i) => {
      const variant = Math.floor(code / 5 ** i) % 5;
      return ev(seq, 'tool.call', {
        turn: variant % 4,
        attrs: { input: variant === 4 ? 'other' : 'file' },
      });
    });
    const eligible = calls.filter(
      (c) => c.seq < 4 && [1, 2].includes(c.turn) && c.attrs?.input === 'file',
    );
    const nearest = eligible.filter((c) => c.turn === Math.max(...eligible.map((x) => x.turn)));
    const edges = runGraph([effect, ...calls.reverse()]).edges;
    expect(
      edges.map((e) => e.from),
      String(code),
    ).toEqual(nearest.length === 1 ? [nearest[0]!.seq] : []);
  }
});

it('never draws a self or future cause, even on malformed input', () => {
  for (let seq = 0; seq < 6; seq++) {
    const events = Array.from({ length: 6 }, (_, i) =>
      ev(i, 'note', { causes: i === seq ? [0, 1, 2, 3, 4, 5] : [] }),
    );
    expect(runGraph(events).edges.map((e) => e.from)).toEqual(
      Array.from({ length: seq }, (_, i) => i),
    );
  }
});

it('keeps nested tool bodies out of graph labels at any depth', () => {
  for (let depth = 0; depth < 10; depth++) {
    let input: unknown = 'x'.repeat(5000);
    for (let i = 0; i < depth; i++) input = { part: input };
    const event = ev(0, 'tool.call', { attrs: { input } });
    expect(JSON.stringify(runGraph([event])).length).toBeLessThan(500);
    expect(JSON.stringify(event)).toContain('x'.repeat(5000));
  }
});

it('preserves reserved JSON keys as ordinary data in labels', () => {
  const attrs = JSON.parse('{"__proto__":{"label":"data"},"constructor":"text"}');
  const label = runGraph([ev(0, 'note', { attrs })]).nodes[0]!.attrs!;
  expect(JSON.stringify(label)).toBe(JSON.stringify(attrs));
  expect(label.label).toBeUndefined();
});
