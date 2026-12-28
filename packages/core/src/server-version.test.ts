import { describe, expect, it } from 'vitest';
import { assertSupportedVersion, UnsupportedServerError } from './server-version.js';

describe('assertSupportedVersion', () => {
  it.each([160000, 160016, 170002])('accepts %i', (versionNum) => {
    expect(() => {
      assertSupportedVersion(versionNum);
    }).not.toThrow();
  });

  it.each([159999, 150008, 90624])('rejects %i', (versionNum) => {
    expect(() => {
      assertSupportedVersion(versionNum);
    }).toThrow(UnsupportedServerError);
  });

  it('rejects a version it could not read', () => {
    expect(() => {
      assertSupportedVersion(Number.NaN);
    }).toThrow(UnsupportedServerError);
  });
});
