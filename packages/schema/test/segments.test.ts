import { it, expect } from 'vitest';
import { eventSegmentFileName, eventSegmentIndex } from '../src/constants.js';

it('7cd8c7a has one reversible name for every six-digit segment position', () => {
  for (let i = 1; i <= 999999; i++) {
    const name = eventSegmentFileName(i);
    if (eventSegmentIndex(name) !== i) throw new Error('unreadable segment ' + name);
  }
  for (const invalid of [0, -1, 0.5, NaN, Infinity, 1000000, Number.MAX_SAFE_INTEGER])
    expect(() => eventSegmentFileName(invalid)).toThrow();
  for (const invalid of ['000000', '000001', '1', '2', '0000002', '1000000'])
    expect(eventSegmentIndex('events.' + invalid + '.jsonl')).toBeUndefined();
});
