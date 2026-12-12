import type { TraceEvent } from '@agenticreplay/schema';

export interface Turn {
  turn: number;
  startSeq: number;
  endSeq: number;
  events: TraceEvent[];
}

function bySeq(events: TraceEvent[]): TraceEvent[] {
  return [...events].sort((a, b) => a.seq - b.seq);
}

/** The events of a run grouped into model turns, in turn order. */
export function turnsOf(events: TraceEvent[]): Turn[] {
  const byTurn = new Map<number, TraceEvent[]>();
  for (const e of bySeq(events)) {
    const bucket = byTurn.get(e.turn);
    if (bucket) bucket.push(e);
    else byTurn.set(e.turn, [e]);
  }
  return [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, group]) => ({
      turn,
      startSeq: group[0]?.seq ?? 0,
      endSeq: group[group.length - 1]?.seq ?? 0,
      events: group,
    }));
}

/** The event at `seq` and everything transitively named by `causes`, oldest first. */
export function causalChain(events: TraceEvent[], seq: number): TraceEvent[] {
  const index = new Map(events.map((e) => [e.seq, e]));
  const start = index.get(seq);
  if (!start) throw new Error(`no event with seq ${seq} in this trace`);

  const seen = new Set<number>([seq]);
  const chain = [start];
  for (const event of chain) {
    for (const cause of event.causes ?? []) {
      // A cycle is malformed, and an ancestor may be missing because the reader skipped an
      // unknown event type. Neither may stop the walk.
      if (seen.has(cause)) continue;
      seen.add(cause);
      const parent = index.get(cause);
      if (parent) chain.push(parent);
    }
  }
  return chain.sort((a, b) => a.seq - b.seq);
}

/** Where an edge came from. The distinction is the whole honesty mechanism — see `runGraph`. */
export type EdgeKind = 'recorded' | 'inferred';

export interface GraphNode {
  seq: number;
  turn: number;
  type: TraceEvent['type'];
  attrs?: Record<string, unknown>;
}

export interface GraphEdge {
  /** The cause. Always less than `to`, as spec §2.1 requires of `causes`. */
  from: number;
  to: number;
  kind: EdgeKind;
  /** Why this edge exists. For an inferred edge, the rule that produced it. */
  rule: string;
}

export interface RunGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/**
 * What a recorded pair means, when the pair is one agenticreplay itself writes.
 *
 * `causes` says *that* one event caused another and never *why*, so this is a post-hoc reading of
 * the type pair rather than anything the trace claims. An unrecognised pair says `causes` and
 * stops there, which is the honest answer for an edge written by a reader we do not know.
 */
const RECORDED_RULES: Record<string, string> = {
  'tool.call→tool.result': 'tool result answers its call',
  'shell.exec→shell.result': 'shell result answers its exec',
  'net.request→net.response': 'network response answers its request',
  'net.response→model.thinking': 'thinking summary from a partial response',
  'model.request→model.response': 'the model answered this request',
  'model.response→tool.call': 'tool_use block in the response',
  'model.response→model.thinking': 'thinking blocks in the response',
  'tool.result→model.request': 'tool_result block in the request',
};

const ARGV_RULE = 'argv matches tool input, same or previous turn';
const PATH_RULE = 'changed path appears in tool input, same or previous turn';

/** The longest string in an argv array — in practice the command, not the shell that ran it. */
function commandOf(argv: unknown): string {
  if (!Array.isArray(argv)) return '';
  let longest = '';
  for (const part of argv) {
    if (typeof part === 'string' && part.length > longest.length) longest = part;
  }
  return longest;
}

function inputText(call: TraceEvent): string {
  const input = (call.attrs ?? {})['input'];
  if (input === undefined) return '';
  try {
    return typeof input === 'string' ? input : (JSON.stringify(input) ?? '');
  } catch {
    return '';
  }
}

// A snapshot may lag by one turn. Ambiguity in the nearer turn blocks fallback.
function soleMatchingCall(calls: Map<number, TraceEvent[]>, effect: TraceEvent, needle: string) {
  if (!needle) return;
  for (const turn of [effect.turn, effect.turn - 1]) {
    let match: TraceEvent | undefined;
    for (const call of calls.get(turn) ?? []) {
      if (call.seq >= effect.seq || !inputText(call).includes(needle)) continue;
      if (match) return;
      match = call;
    }
    if (match) return match;
  }
}

/** Only the node label is clamped. Inference uses the original input. */
const ATTR_MAX = 200;

function clampValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length <= ATTR_MAX ? value : `${value.slice(0, ATTR_MAX)}…`;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '…';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => clampValue(v, depth + 1));
  const out: Record<string, unknown> = Object.hasOwn(value, '__proto__') ? Object.create(null) : {};
  for (const key of Object.keys(value)) {
    out[key] = clampValue((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function clampAttrs(attrs: Record<string, unknown>): Record<string, unknown> {
  return clampValue(attrs) as Record<string, unknown>;
}

/** Only explicit causes are recorded. Inferred links never go back into the trace. */
export function runGraph(events: TraceEvent[]): RunGraph {
  const ordered = bySeq(events);
  const calls = new Map<number, TraceEvent[]>();
  const nodes: GraphNode[] = ordered.map((e) => ({
    seq: e.seq,
    turn: e.turn,
    type: e.type,
    ...(e.attrs === undefined ? {} : { attrs: clampAttrs(e.attrs) }),
  }));

  const byType = new Map<number, TraceEvent['type']>();
  const edges: GraphEdge[] = [];

  for (const event of ordered) {
    for (const cause of event.causes ?? []) {
      // A reader may have dropped an event type it did not know (spec §2.3), so an edge can name
      // an ancestor that is not here. Naming a node that does not exist is worse than no edge.
      if (cause >= event.seq || !byType.has(cause)) continue;
      const pair = `${byType.get(cause)}→${event.type}`;
      edges.push({
        from: cause,
        to: event.seq,
        kind: 'recorded',
        rule: RECORDED_RULES[pair] ?? 'causes',
      });
    }
    byType.set(event.seq, event.type);
    if (event.type === 'tool.call') {
      const bucket = calls.get(event.turn);
      if (bucket) bucket.push(event);
      else calls.set(event.turn, [event]);
    } else if (event.type === 'shell.exec' || event.type === 'fs.change') {
      const shell = event.type === 'shell.exec';
      const needle = shell ? commandOf(event.attrs?.argv) : event.attrs?.path;
      if (typeof needle !== 'string') continue;
      const match = soleMatchingCall(calls, event, needle);
      if (match)
        edges.push({
          from: match.seq,
          to: event.seq,
          kind: 'inferred',
          rule: shell ? ARGV_RULE : PATH_RULE,
        });
    }
  }

  edges.sort((a, b) => a.to - b.to || a.from - b.from);
  return { nodes, edges };
}

/**
 * The sub-graph that produced `seq`: that event and everything transitively behind it.
 *
 * `causalChain` walks `causes` alone and so stops at the first inferred hop, which in a real run
 * is the hop from a tool call to the shell command it ran — exactly the one a person following a
 * failure backwards needs. This walks the derived graph instead, so it crosses both kinds.
 */
export function chainTo(graph: RunGraph, seq: number): RunGraph {
  if (!graph.nodes.some((n) => n.seq === seq)) {
    throw new Error(`no event with seq ${seq} in this graph`);
  }
  const incoming = new Map<number, GraphEdge[]>();
  for (const edge of graph.edges) {
    const bucket = incoming.get(edge.to);
    if (bucket) bucket.push(edge);
    else incoming.set(edge.to, [edge]);
  }

  const kept = new Set<number>([seq]);
  const edges: GraphEdge[] = [];
  for (const at of kept) {
    for (const edge of incoming.get(at) ?? []) {
      edges.push(edge);
      // A cycle is malformed rather than impossible, and it must not hang the walk.
      kept.add(edge.from);
    }
  }

  return {
    nodes: graph.nodes.filter((n) => kept.has(n.seq)),
    edges: edges.sort((a, b) => a.to - b.to || a.from - b.from),
  };
}

/** Prefer the last failure in the highest priority class, then the last file change. */
export function pickChainTarget(events: TraceEvent[]): number | undefined {
  let best = Infinity;
  let seq: number | undefined;
  for (const e of events) {
    let rank: number;
    switch (e.type) {
      case 'shell.result':
        if ((e.attrs?.exit_code ?? 0) === 0) continue;
        rank = 0;
        break;
      case 'tool.result':
        if (e.attrs?.is_error !== true) continue;
        rank = 1;
        break;
      case 'error':
        rank = 2;
        break;
      case 'divergence':
        rank = 3;
        break;
      case 'fs.change':
        rank = 4;
        break;
      default:
        continue;
    }
    if (seq === undefined || rank < best || (rank === best && e.seq > seq)) {
      best = rank;
      seq = e.seq;
    }
  }
  return seq;
}

/** Tool calls that hand work to another agent, by the argument every harness gives them. */
export function isDelegation(event: TraceEvent): boolean {
  if (event.type !== 'tool.call') return false;
  const input = event.attrs?.input;
  if (input === null || typeof input !== 'object') return false;
  const shape = input as Record<string, unknown>;
  return typeof shape['subagent_type'] === 'string' || typeof shape['agent'] === 'string';
}

/**
 * The delegation whose span encloses `seq`, if any.
 *
 * A replay that halts inside one is the hardest kind of miss to read: the distance is small, the
 * trace is intact, and nothing on the line says why the same run asked a different question. The
 * answer is that the harness wrote the delegate's prompt itself and writes a fresh one every time,
 * so that request genuinely was not the recorded one. Naming the delegation turns a number into
 * that sentence.
 */
export function enclosingDelegation(
  events: TraceEvent[],
  seq: number,
): { seq: number; subagent: string } | undefined {
  const closesAt = new Map<number, number>();
  for (const event of events) {
    if (event.type !== 'tool.result') continue;
    for (const cause of event.causes ?? []) closesAt.set(cause, event.seq);
  }
  let found: { seq: number; subagent: string } | undefined;
  for (const event of events) {
    if (event.seq > seq) break;
    if (!isDelegation(event)) continue;
    const closes = closesAt.get(event.seq);
    // Still open at `seq`: an unclosed delegation ran to the end of the trace.
    if (closes !== undefined && closes < seq) continue;
    const input = event.attrs?.input as Record<string, unknown> | undefined;
    const subagent = String(input?.['subagent_type'] ?? input?.['agent'] ?? 'sub-agent');
    found = { seq: event.seq, subagent };
  }
  return found;
}
