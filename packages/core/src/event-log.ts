import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Manifest, TraceSegment } from '@agenticreplay/schema';
import { EVENT_LOG_FILE, eventSegmentFileName, eventSegmentIndex } from '@agenticreplay/schema';
import { sha256File } from './blobs.js';

/**
 * One run's event log, which is one file or a rotation of them (spec §1).
 *
 * A recording that outgrows its file continues in the next one under the same `run_id` and the
 * same dense `seq` order, so every reader has to treat "the log" as the ordered concatenation
 * rather than as `events.jsonl`. That is what this module is: the single place that answers which
 * files a run's events live in, in which order, and whether the set is intact.
 *
 * The manifest records the segments of a sealed run that has more than one. Discovery is the
 * fallback rather than the primary source, because a directory listing cannot tell a rotated run
 * from a run whose third file was deleted — and only the manifest can.
 */
export interface EventSegment {
  /** File name inside the run directory; `events.jsonl` for the first. */
  name: string;
  path: string;
  /** 1-based position in the log. */
  index: number;
  /** From the manifest, when it recorded them. */
  firstSeq?: number;
  lastSeq?: number;
  bytes?: number;
  sha256?: string;
}

export interface EventLogLayout {
  /** Files to read, in `seq` order. A file the manifest names but the disk lacks is absent here. */
  segments: EventSegment[];
  /**
   * What is wrong with the set as a whole: a gap in the numbering, a file the manifest names and
   * the directory does not hold, or an unlisted file after a sealed set. Empty when intact.
   *
   * Kept apart from the segments so a caller can read what survived without presenting it as the
   * complete log — the distinction the manifest's segment list exists to make.
   */
  problems: string[];
  /** Names the manifest recorded, for a caller that has to tell "short" from "different". */
  recorded: TraceSegment[];
}

/** Names in the directory that are event segments, by index, regardless of gaps. */
async function discovered(runDir: string): Promise<{ name: string; index: number }[]> {
  const entries = await readdir(runDir, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  const found: { name: string; index: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const index = eventSegmentIndex(entry.name);
    if (index === undefined) continue;
    // A segment is a regular file this user owns like every other file in the run; a symlink here
    // would let one run read another's or any path at all.
    const info = await lstat(join(runDir, entry.name)).catch(() => undefined);
    if (!info?.isFile()) continue;
    found.push({ name: entry.name, index });
  }
  return found.sort((a, b) => a.index - b.index);
}

/**
 * Which files hold this run's events, in order, and what is wrong with the set.
 *
 * `manifest` is optional because the writer asks before the manifest is sealed, and because a run
 * whose manifest cannot be read is still worth reading event by event.
 */
export async function eventLogLayout(runDir: string, manifest?: Manifest): Promise<EventLogLayout> {
  const problems: string[] = [];
  const present = await discovered(runDir);
  const byName = new Map(present.map((entry) => [entry.name, entry]));
  const recorded = manifest?.integrity?.segments ?? [];

  if (recorded.length > 0) {
    const segments: EventSegment[] = [];
    let nextSeq = 0;
    for (const [i, segment] of recorded.entries()) {
      if (
        eventSegmentIndex(segment.name) !== i + 1 ||
        segment.first_seq !== nextSeq ||
        segment.last_seq < segment.first_seq
      )
        problems.push(`invalid segment order or range at ${segment.name}`);
      nextSeq = segment.last_seq + 1;
      const found = byName.get(segment.name);
      if (!found) {
        problems.push(`${segment.name} is missing`);
        continue;
      }
      byName.delete(found.name);
      segments.push({
        ...found,
        path: join(runDir, found.name),
        firstSeq: segment.first_seq,
        lastSeq: segment.last_seq,
        bytes: segment.bytes,
        sha256: segment.sha256,
      });
    }
    if (manifest?.counts && nextSeq !== manifest.counts.events)
      problems.push('segment ranges disagree with event count');
    // An unlisted event file after a sealed set is either a recorder that rotated after sealing
    // (impossible: sealing is the last write) or a file put there afterwards. Either way the
    // manifest's account of the run is no longer the whole of it.
    for (const name of byName.keys()) problems.push(`${name} is not recorded in the manifest`);
    if (problems.length) segments.sort((a, b) => a.index - b.index);
    return { segments, problems, recorded };
  }

  if (present.length === 0) {
    problems.push(`${join(runDir, EVENT_LOG_FILE)} is missing`);
    return { segments: [], problems, recorded };
  }
  if (manifest?.integrity && present.length > 1)
    problems.push('sealed run has unlisted event segments');
  for (const [position, entry] of present.entries()) {
    const expected = position + 1;
    if (entry.index !== expected) {
      problems.push(
        `${entry.name} is segment ${entry.index}, expected ${eventSegmentFileName(expected)}`,
      );
    }
  }
  return {
    segments: present.map((entry) => ({
      name: entry.name,
      path: join(runDir, entry.name),
      index: entry.index,
    })),
    problems,
    recorded,
  };
}

/** The files a run's events live in, in order. Throws only when there is nothing to read. */
export async function eventLogPaths(runDir: string, manifest?: Manifest): Promise<string[]> {
  const { segments, problems } = await eventLogLayout(runDir, manifest);
  if (segments.length === 0) {
    throw new Error(problems[0] ?? `no event log in ${runDir}`);
  }
  return segments.map((segment) => segment.path);
}

/** Hash the concatenation and, when requested, its parts in one streaming pass. */
export async function hashEventLog(
  paths: readonly string[],
  onPart?: (i: number, bytes: number, sha256: string, lines: number) => void,
): Promise<string> {
  const root = createHash('sha256');
  for (const [i, path] of paths.entries()) {
    const part = onPart ? createHash('sha256') : undefined;
    let bytes = 0,
      lines = 0;
    let terminated = true;
    for await (const chunk of createReadStream(path)) {
      root.update(chunk);
      if (part) {
        part.update(chunk);
        bytes += chunk.length;
        for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) lines++;
        terminated = chunk[chunk.length - 1] === 10;
      }
    }
    if (part && onPart) onPart(i, bytes, part.digest('hex'), lines + Number(!terminated));
  }
  return root.digest('hex');
}

/** Compare segment identities as well as the root. Moving a boundary leaves the root unchanged. */
export async function checkEventLog(layout: EventLogLayout) {
  const problems = [...layout.problems];
  const files = layout.segments.map((s) => s.path);
  const actual = await hashEventLog(
    files,
    layout.recorded.length
      ? (i, bytes, hash, lines) => {
          const s = layout.segments[i]!;
          if (
            s.firstSeq === undefined ||
            s.lastSeq === undefined ||
            s.lastSeq - s.firstSeq + 1 !== lines
          )
            problems.push(`${s.name} does not match its recorded event range`);
          if (s.bytes !== bytes || s.sha256 !== hash)
            problems.push(`${s.name} does not match its recorded size or digest`);
        }
      : undefined,
  );
  return { actual, files, problems };
}

/** The integrity root of a run directory, whatever its log is split into. */
export async function hashRunEventLog(runDir: string, manifest?: Manifest): Promise<string> {
  const { segments } = await eventLogLayout(runDir, manifest);
  return hashEventLog(segments.map((segment) => segment.path));
}

/** One file's digest and size, for recording a segment in the manifest. */
export async function describeSegment(path: string, name: string): Promise<TraceSegment> {
  const [sha256, info] = await Promise.all([sha256File(path), stat(path)]);
  return {
    name,
    first_seq: 0,
    last_seq: 0,
    bytes: info.size,
    sha256,
  };
}
