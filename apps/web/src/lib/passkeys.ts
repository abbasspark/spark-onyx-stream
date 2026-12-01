// SPDX-License-Identifier: AGPL-3.0-only
//
// What the browser does for passkeys: it asks the device to make one, or to
// sign in with one. The server's options are passed through as they come.
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  WebAuthnError,
} from '@simplewebauthn/browser';
import { ViewerApiError } from './viewer-api';

/** Whether this browser can use passkeys at all. */
export const passkeysSupported = (): boolean =>
  typeof window !== 'undefined' && browserSupportsWebAuthn();

/**
 * Turns what a browser throws into something to show. A person who closes
 * the device's prompt is not an error, which is what `null` stands for.
 */
export function passkeyFailure(caught: unknown): ViewerApiError | null {
  if (caught instanceof ViewerApiError) {
    return caught;
  }
  const name =
    caught instanceof WebAuthnError ? caught.code : caught instanceof Error ? caught.name : '';
  if (name === 'NotAllowedError' || name === 'ERROR_CEREMONY_ABORTED') {
    return null;
  }
  if (name === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || name === 'InvalidStateError') {
    return new ViewerApiError(0, 'This device has a passkey for your account already.');
  }
  return new ViewerApiError(0, 'The passkey could not be used. Try again, or use your password.');
}

/** Asks the device to make a passkey from the server's options. */
export const makePasskey = (optionsJSON: Record<string, unknown>) =>
  startRegistration({ optionsJSON: optionsJSON as never });

/** Asks the device to sign in with one of its passkeys. */
export const signWithPasskey = (optionsJSON: Record<string, unknown>) =>
  startAuthentication({ optionsJSON: optionsJSON as never });
