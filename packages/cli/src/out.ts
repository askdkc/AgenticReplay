/**
 * Terminal output.
 *
 * The CLI is most of this product's surface, and most of its output ends up somewhere that is not
 * a terminal — a CI log, a pipe into grep, a pasted GitHub issue. So: colour only on a real TTY,
 * no animation that corrupts a log, one greppable `level event key=value` line per fact, and
 * errors that say what happened, what it means, and what to run next.
 */

import { withoutInvisible } from '@agenticreplay/core';

const ESC = String.fromCharCode(27);
const CSI = `${ESC}[`;
const MAX_DEFERRED_BYTES = 64 * 1024;

const STYLE = {
  dim: `${CSI}2m`,
  bold: `${CSI}1m`,
  reset: `${CSI}0m`,
} as const;

/** Matches SGR sequences without embedding a raw control character in source. */
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

// Escape cursor and bidirectional controls. Leave legitimate joiners and emoji intact.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export function tame(text: string): string {
  return text.replace(CONTROL_RE, (c) => {
    const n = c.charCodeAt(0);
    // Spelled at the width it takes to name it, so `\\x0a` stays what it has always been.
    return n < 0x100
      ? `\\x${n.toString(16).padStart(2, '0')}`
      : `\\u${n.toString(16).padStart(4, '0')}`;
  });
}

/** Quote a single path argument. PowerShell expands $ and backticks inside double quotes. */
export function shellArg(value: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32';
  const plain = windows ? /^[\p{L}\p{N}_@%+=:,.\/\\-]+$/u : /^[\p{L}\p{N}_@%+=:,.\/-]+$/u;
  if (value !== '' && plain.test(value)) return value;
  if (!windows) return `'${value.replace(/'/g, `'\\''`)}'`;
  if (/[$`]/.test(value)) return `'${value.replace(/'/g, "''")}'`;
  return `"${value}"`;
}

/** PowerShell expands bracket patterns even in quoted paths unless given -LiteralPath. */
export function removeDirCommand(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32'
    ? `Remove-Item -Recurse -Force -LiteralPath ${shellArg(dir, platform)}`
    : `rm -rf ${shellArg(dir, platform)}`;
}

/** Keep the portable spelling except where PowerShell would interpret a wildcard. */
export function cdCommand(dir: string, platform: NodeJS.Platform = process.platform): string {
  const arg = shellArg(dir, platform);
  return platform === 'win32' && /[[\]]/.test(dir) ? `cd -LiteralPath ${arg}` : `cd ${arg}`;
}

/**
 * Shapes that must never reach a terminal. §7 applies to output, not only to disk: terminals
 * scroll into screenshots, and a key printed once is a key leaked forever.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

/** Keys whose value is secret by name, whatever it happens to look like. */
const SECRET_KEYS = /^(api[_-]?key|key|token|secret|password|authorization|cookie)$/i;

export type Scalar = string | number | boolean | null | undefined;
export type Fields = Record<string, Scalar>;

/**
 * One structured fact, before it is turned into a line of text.
 *
 * The same record that becomes `warn capture.empty exchanges=0 …` on a terminal. A caller that
 * embedded agenticreplay has no stdout to read, and an agent asking for `--json` should not be handed
 * prose to parse — so every fact is available as data at the point it is emitted, and the line is
 * a rendering of it rather than the only form it ever takes.
 *
 * Fields arrive redacted, exactly as the terminal would show them: a key must not reach a JSON
 * consumer just because it took a different route out.
 */
export interface LogEntry {
  level: 'info' | 'warn' | 'error' | 'debug';
  event: string;
  fields: Record<string, Scalar>;
}

export interface OutputOptions {
  write: (s: string) => void;
  /** Receives every fact as data, in the order it was emitted. */
  sink?: (entry: LogEntry) => void;
  isTTY?: boolean;
  env?: Record<string, string | undefined>;
  verbose?: boolean;
  ci?: boolean;
  /** Explicit override from `--no-color`. Wins over TTY detection and NO_COLOR alike. */
  color?: boolean;
}

export interface Failure {
  event: string;
  /** What happened. */
  what: string;
  /** What it means — the part that turns a message into an explanation. */
  why?: string;
  /** The next command to run. An error without this is a bug report we will receive instead. */
  next?: string;
}

export class Output {
  readonly #write: (s: string) => void;
  readonly #color: boolean;
  readonly #tty: boolean;
  readonly #verbose: boolean;
  readonly #ci: boolean;
  readonly #sink: ((entry: LogEntry) => void) | undefined;
  #deferDepth = 0;
  #deferred: string[] = [];
  #deferredBytes = 0;
  #omittedWrites = 0;

  constructor(opts: OutputOptions) {
    const env = opts.env ?? {};
    this.#write = opts.write;
    this.#sink = opts.sink;
    this.#tty = opts.isTTY ?? false;
    this.#ci = opts.ci ?? false;
    this.#verbose = opts.verbose ?? false;
    // NO_COLOR is honoured whatever its value; see no-color.org. An explicit `color: false` from
    // `--no-color` overrides everything — it is the flag people reach for when a log has come out
    // unreadable, so it has to win rather than be one input among several.
    this.#color = opts.color ?? (this.#tty && !this.#ci && env.NO_COLOR === undefined);
  }

  get isVerbose(): boolean {
    return this.#verbose;
  }

  /**
   * Let an inherited-terminal child own its screen until it exits. Recorder warnings otherwise
   * move the cursor underneath the child's input editor. Pipes and structured sinks stay live.
   * Keep whole writes within a fixed budget; never retain an unbounded session's diagnostics.
   */
  deferTerminal(): () => void {
    if (!this.#tty) return () => {};
    this.#deferDepth += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.#deferDepth > 0) return;
      const lines = this.#deferred;
      const omitted = this.#omittedWrites;
      this.#deferred = [];
      this.#deferredBytes = 0;
      this.#omittedWrites = 0;
      for (const line of lines) this.#write(line);
      if (omitted > 0)
        this.warn('output.deferred_limit', { omitted, limit_bytes: MAX_DEFERRED_BYTES });
    };
  }

  #emit(text: string): void {
    if (this.#deferDepth === 0) {
      this.#write(text);
      return;
    }
    const bytes = Buffer.byteLength(text);
    if (this.#deferredBytes + bytes > MAX_DEFERRED_BYTES) {
      this.#omittedWrites += 1;
      return;
    }
    this.#deferred.push(text);
    this.#deferredBytes += bytes;
  }

  info(event: string, fields: Fields = {}): void {
    this.#line('info', event, fields);
  }

  warn(event: string, fields: Fields = {}): void {
    this.#line('warn', event, fields, STYLE.bold);
  }

  error(event: string, fields: Fields = {}): void {
    this.#line('error', event, fields, STYLE.bold);
  }

  debug(event: string, fields: Fields = {}): void {
    if (!this.#verbose) return;
    this.#line('debug', event, fields, STYLE.dim);
  }

  /** One line per phase. Always printed, including under --ci. */
  phase(event: string, fields: Fields = {}): void {
    this.#line('info', event, fields);
  }

  /**
   * Transient status. Printed only on an interactive TTY: in a pipe it is noise, and in CI it
   * turns a log into thousands of lines of escape codes.
   */
  progress(message: string): void {
    if (!this.#tty || this.#ci) return;
    this.#emit(`${this.#paint(STYLE.dim)}${message}${this.#paint(STYLE.reset)}\n`);
  }

  /** Free-form text for help and reports, where key=value would be worse than prose. */
  plain(message = ''): void {
    this.#emit(`${message}\n`);
  }

  failure(f: Failure): void {
    this.error(f.event, {});
    // Preserve intentional breaks in the explanation. Tame each line separately.
    this.plain(`  ${tame(f.what)}`);
    if (f.why) this.plain(`  ${f.why.split(/\r?\n/).map(tame).join('\n')}`);
    if (f.next) this.plain(`  next: ${tame(f.next)}`);
  }

  /** Aligned columns, no box drawing — a table people can pipe into awk. */
  table(headers: string[], rows: string[][]): void {
    // Redact before escaping controls, then measure only what will be printed.
    const clean = (c: string): string => (looksSecret(c) ? '<redacted>' : tame(c));
    const heads = headers.map(clean);
    const widths = heads.map((h) => h.length);
    const cells = rows.map((row) =>
      heads.map((_, i) => {
        const value = clean(row[i] ?? '');
        widths[i] = Math.max(widths[i]!, value.length);
        return value;
      }),
    );
    const render = (row: string[]): string =>
      row
        .map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
        .join('  ')
        .trimEnd();
    this.#emit(`${this.#paint(STYLE.dim)}${render(heads)}${this.#paint(STYLE.reset)}\n`);
    for (const row of cells) this.#emit(`${render(row)}\n`);
  }

  #paint(code: string): string {
    return this.#color ? code : '';
  }

  #line(level: string, event: string, fields: Fields, style?: string): void {
    const parts = [level, event];
    const structured: Record<string, Scalar> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      const value = SECRET_KEYS.test(k) || looksSecret(String(v)) ? '<redacted>' : v;
      structured[k] = value;
      const text = String(value);
      parts.push(`${k}=${/[\s"]/.test(text) ? JSON.stringify(text) : text}`);
    }
    this.#sink?.({ level: level as LogEntry['level'], event, fields: structured });
    const body = parts.join(' ');
    this.#emit(
      `${style ? this.#paint(style) : ''}${body}${style ? this.#paint(STYLE.reset) : ''}\n`,
    );
  }
}

// Match both the original and what remains visible after formatting controls.
function looksSecret(raw: string): boolean {
  const stripped = withoutInvisible(raw.replace(CONTROL_RE, ''));
  return SECRET_PATTERNS.some((re) => re.test(raw) || (raw !== stripped && re.test(stripped)));
}
