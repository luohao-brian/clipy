import { describe, expect, it } from 'vitest';
import { formatBytes } from '../src/vendor/i18n/format';

describe('formatBytes', () => {
  it('changes units when the rounded value rolls over', () => {
    expect(formatBytes('en', 1024 ** 2 - 1)).toBe('1 MB');
    expect(formatBytes('en', 1024 ** 3 - 1)).toBe('1 GB');
    expect(formatBytes('en', 1024 ** 4 - 1)).toBe('1 TB');
  });
});
