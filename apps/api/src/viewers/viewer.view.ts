// SPDX-License-Identifier: AGPL-3.0-only
import type { Viewer, ViewerDevice, ViewerSession, ViewerStatus } from '@onyx/database';
import { type DeviceRef, type DeviceView, toDeviceRef } from './viewer-devices.service.js';
import type { ProfileView } from './viewer-profiles.service.js';

/** A viewer as they see themselves. */
export interface ViewerView {
  id: string;
  email: string;
  displayName: string;
  /** Whether the viewer showed that the address is theirs. */
  emailVerified: boolean;
  /** Whether signing in asks for a code from an authenticator app. */
  twoFactor: boolean;
  createdAt: Date;
}

export function toViewerView(viewer: Viewer): ViewerView {
  return {
    id: viewer.id,
    email: viewer.email,
    displayName: viewer.displayName,
    emailVerified: viewer.emailVerifiedAt !== null,
    twoFactor: viewer.totpEnabledAt !== null,
    createdAt: viewer.createdAt,
  };
}

/** A device a viewer is signed in on. */
export interface ViewerSessionView {
  id: string;
  /** The browser or app, as it named itself. */
  userAgent: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  /** Whether this is the session the request came with. */
  current: boolean;
  /** The app it belongs to. Null for a browser. */
  device: DeviceRef | null;
}

export function toViewerSessionView(
  session: ViewerSession & { device?: ViewerDevice | null },
  currentSessionId: string | null,
): ViewerSessionView {
  return {
    id: session.id,
    userAgent: session.userAgent,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
    current: session.id === currentSessionId,
    device: session.device ? toDeviceRef(session.device) : null,
  };
}

/** A viewer as admins see them in the panel. */
export interface ViewerAdminView extends ViewerView {
  status: ViewerStatus;
  emailVerifiedAt: Date | null;
  lastLoginAt: Date | null;
  updatedAt: Date;
  /** Devices signed in right now. */
  activeSessions: number;
  /** Devices that may play at once, when an admin set it for this viewer. Null: not set. */
  maxStreams: number | null;
  /** The plan the viewer watches through right now, if any. */
  plan: ViewerPlanRef | null;
}

export interface ViewerPlanRef {
  id: string;
  name: string;
  /** Until when. Null means it has no end. */
  endsAt: Date | null;
}

export function toViewerAdminView(
  viewer: Viewer,
  activeSessions: number,
  plan: ViewerPlanRef | null,
): ViewerAdminView {
  return {
    ...toViewerView(viewer),
    status: viewer.status,
    emailVerifiedAt: viewer.emailVerifiedAt,
    lastLoginAt: viewer.lastLoginAt,
    updatedAt: viewer.updatedAt,
    activeSessions,
    maxStreams: viewer.maxStreams,
    plan,
  };
}

/** A session as admins see it: with the address it was opened from. */
export interface ViewerSessionAdminView extends Omit<ViewerSessionView, 'current'> {
  ipAddress: string | null;
}

export interface ViewerAdminDetail extends ViewerAdminView {
  /** The people who share the account, the main profile first. */
  profiles: ProfileView[];
  sessions: ViewerSessionAdminView[];
  /** The apps the viewer is, or was, signed in on. */
  devices: Omit<DeviceView, 'current'>[];
}
