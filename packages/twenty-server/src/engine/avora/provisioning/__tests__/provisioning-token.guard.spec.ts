import { randomBytes } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  isProvisioningTokenValid,
  readProvisioningToken,
} from 'src/engine/avora/provisioning/provisioning-token.guard';

describe('provisioning token', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'provisioning-token-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const writeToken = (content: string) => {
    const path = join(directory, 'token');

    writeFileSync(path, content);

    return path;
  };

  it('reads the token from the file, without the trailing newline', () => {
    const token = randomBytes(32).toString('hex');

    expect(readProvisioningToken(writeToken(`${token}\n`))).toBe(token);
  });

  it.each([
    ['no path', () => undefined],
    ['an empty path', () => ' '],
    ['a missing file', () => join(directory, 'missing')],
    ['an empty file', () => writeToken('')],
    ['a short token', () => writeToken('short')],
  ])('has no expected token for %s', (_label, path) => {
    expect(readProvisioningToken(path())).toBeUndefined();
  });

  it('accepts only the exact token', () => {
    const token = randomBytes(32).toString('hex');

    expect(isProvisioningTokenValid(token, token)).toBe(true);
    expect(isProvisioningTokenValid(`${token}x`, token)).toBe(false);
    expect(isProvisioningTokenValid(token.slice(1), token)).toBe(false);
    expect(isProvisioningTokenValid(undefined, token)).toBe(false);
    expect(isProvisioningTokenValid(token, undefined)).toBe(false);
    expect(isProvisioningTokenValid(undefined, undefined)).toBe(false);
  });
});
