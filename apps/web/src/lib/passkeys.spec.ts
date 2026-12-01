// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { passkeyFailure } from './passkeys';
import { ViewerApiError } from './viewer-api';

describe('passkeyFailure', () => {
  it('is nothing when the person closed the prompt of their device', () => {
    const closed = Object.assign(new Error('The operation was cancelled'), {
      name: 'NotAllowedError',
    });
    expect(passkeyFailure(closed)).toBeNull();
  });

  it('keeps what the server said', () => {
    const refused = new ViewerApiError(
      401,
      'This passkey was not accepted.',
      {},
      'passkey_invalid',
    );
    expect(passkeyFailure(refused)).toBe(refused);
  });

  it('says that the device has a passkey already', () => {
    const again = Object.assign(new Error('x'), { name: 'InvalidStateError' });
    expect(passkeyFailure(again)?.message).toContain('already');
  });

  it('points to the password for anything else', () => {
    expect(passkeyFailure(new Error('boom'))?.message).toContain('password');
  });
});
