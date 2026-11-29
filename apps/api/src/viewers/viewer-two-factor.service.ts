// SPDX-License-Identifier: AGPL-3.0-only
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaClient, type Viewer } from '@onyx/database';
import { verifyPassword } from '../auth/password-hasher.js';
import {
  generateRecoveryCode,
  generateTotpSecret,
  hashRecoveryCode,
  looksLikeTotp,
  otpauthUri,
  RECOVERY_CODE_COUNT,
  verifyTotp,
} from '../auth/totp.js';
import { BrandingService } from '../branding/branding.service.js';
import { SecretBox } from '../crypto/secret-box.js';
import { ViewerSessionService, type ViewerIdentity } from './viewer-session.service.js';

/** What an authenticator app needs to make the codes. Shown once, while setting up. */
export interface ViewerTwoFactorSetup {
  /** The secret as base32, for typing it in by hand. */
  secret: string;
  /** The same as an address for a QR code. */
  uri: string;
}

/** How a second factor was given at sign-in. */
export type ViewerSecondFactor = 'totp' | 'recovery';

export const wrongViewerCode = () =>
  new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: 'two_factor_invalid',
    message: 'This code is not right. Codes change every 30 seconds: enter the one shown now.',
  });

/**
 * Two-factor sign-in for viewers: a code from an authenticator app on top of
 * the password, with recovery codes for a phone that is lost. It works like
 * the one of admins, and is up to each viewer.
 */
@Injectable()
export class ViewerTwoFactorService {
  constructor(
    @Inject(PrismaClient) private readonly prisma: PrismaClient,
    @Inject(BrandingService) private readonly branding: BrandingService,
    @Inject(SecretBox) private readonly secrets: SecretBox,
    @Inject(ViewerSessionService) private readonly sessions: ViewerSessionService,
  ) {}

  /** Recovery codes that were not used yet. */
  recoveryCodesLeft(viewerId: string): Promise<number> {
    return this.prisma.viewerRecoveryCode.count({ where: { viewerId, usedAt: null } });
  }

  /**
   * Starts setting it up: makes a secret for the authenticator app. Nothing
   * changes at sign-in until a code made from it was entered.
   *
   * @throws BadRequestException when the password is wrong.
   * @throws ConflictException when it is on already.
   */
  async begin(identity: ViewerIdentity, password: string): Promise<ViewerTwoFactorSetup> {
    const viewer = await this.verified(identity.viewer.id, password);
    if (viewer.totpEnabledAt) {
      throw new ConflictException('Two-factor sign-in is on already');
    }
    const secret = generateTotpSecret();
    await this.prisma.viewer.update({
      where: { id: viewer.id },
      data: { totpSecret: this.secrets.encrypt(secret), totpLastStep: null },
    });
    return { secret, uri: otpauthUri(secret, await this.branding.siteName(), viewer.email) };
  }

  /**
   * Switches it on, once a code shows that the app has the secret. Signs the
   * viewer out of every other device.
   *
   * @returns The recovery codes. They are shown this once.
   * @throws ConflictException when nothing was started, or it is on already.
   * @throws BadRequestException when the code is wrong.
   */
  async confirm(identity: ViewerIdentity, code: string): Promise<{ recoveryCodes: string[] }> {
    const viewer = await this.prisma.viewer.findUniqueOrThrow({
      where: { id: identity.viewer.id },
    });
    if (viewer.totpEnabledAt) {
      throw new ConflictException('Two-factor sign-in is on already');
    }
    if (!viewer.totpSecret) {
      throw new ConflictException('Start setting it up first');
    }
    const step = verifyTotp(this.secrets.decrypt(viewer.totpSecret), code);
    if (step === null) {
      throw wrongViewerCode();
    }
    const recoveryCodes = await this.prisma.$transaction(async (tx) => {
      await tx.viewer.update({
        where: { id: viewer.id },
        data: { totpEnabledAt: new Date(), totpLastStep: step },
      });
      return this.newRecoveryCodes(tx, viewer.id);
    });
    await this.sessions.revokeAll(viewer.id, identity.session.id);
    return { recoveryCodes };
  }

  /**
   * Switches it off. Needs the password and a code, so that a device left
   * signed in is not enough.
   *
   * @throws BadRequestException when the password or the code is wrong.
   */
  async disable(identity: ViewerIdentity, password: string, code: string): Promise<void> {
    const viewer = await this.verified(identity.viewer.id, password);
    if (!viewer.totpEnabledAt) {
      throw new ConflictException('Two-factor sign-in is not on');
    }
    if (!(await this.check(viewer, code))) {
      throw wrongViewerCode();
    }
    await this.clear(viewer.id);
  }

  /**
   * Makes new recovery codes. The old ones stop working.
   *
   * @throws BadRequestException when the password or the code is wrong.
   */
  async regenerate(
    identity: ViewerIdentity,
    password: string,
    code: string,
  ): Promise<{ recoveryCodes: string[] }> {
    const viewer = await this.verified(identity.viewer.id, password);
    if (!viewer.totpEnabledAt) {
      throw new ConflictException('Two-factor sign-in is not on');
    }
    if (!(await this.check(viewer, code))) {
      throw wrongViewerCode();
    }
    return {
      recoveryCodes: await this.prisma.$transaction((tx) => this.newRecoveryCodes(tx, viewer.id)),
    };
  }

  /**
   * Checks the second factor of a viewer who has it on: a code from the app,
   * or a recovery code. Either counts once.
   *
   * @returns How it was given, or null when it is wrong or was used before.
   */
  async check(viewer: Viewer, code: string, now = new Date()): Promise<ViewerSecondFactor | null> {
    if (!viewer.totpSecret || !viewer.totpEnabledAt) {
      return null;
    }
    if (looksLikeTotp(code)) {
      const step = verifyTotp(
        this.secrets.decrypt(viewer.totpSecret),
        code,
        now,
        viewer.totpLastStep,
      );
      if (step === null) {
        return null;
      }
      // Only one of two requests with the same code gets through.
      const { count } = await this.prisma.viewer.updateMany({
        where: { id: viewer.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data: { totpLastStep: step },
      });
      return count === 1 ? 'totp' : null;
    }
    const { count } = await this.prisma.viewerRecoveryCode.updateMany({
      where: { viewerId: viewer.id, codeHash: hashRecoveryCode(code), usedAt: null },
      data: { usedAt: now },
    });
    return count === 1 ? 'recovery' : null;
  }

  /**
   * Takes two-factor sign-in off a viewer who lost their phone and their
   * recovery codes, and signs them out. Done by an admin.
   *
   * @throws NotFoundException
   * @throws ConflictException when the viewer has none.
   */
  async reset(viewerId: string): Promise<number> {
    const viewer = await this.prisma.viewer.findUnique({ where: { id: viewerId } });
    if (!viewer) {
      throw new NotFoundException('Viewer not found');
    }
    if (!viewer.totpEnabledAt && !viewer.totpSecret) {
      throw new ConflictException('This viewer has no two-factor sign-in to take off');
    }
    await this.clear(viewerId);
    return this.sessions.revokeAll(viewerId);
  }

  /** Forgets the secret and the recovery codes of a viewer. */
  async clear(viewerId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.viewerRecoveryCode.deleteMany({ where: { viewerId } }),
      this.prisma.viewer.update({
        where: { id: viewerId },
        data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null },
      }),
    ]);
  }

  private async verified(viewerId: string, password: string): Promise<Viewer> {
    const viewer = await this.prisma.viewer.findUniqueOrThrow({ where: { id: viewerId } });
    if (!(await verifyPassword(password, viewer.passwordHash))) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'password_incorrect',
        message: 'The password is incorrect',
      });
    }
    return viewer;
  }

  private async newRecoveryCodes(
    tx: Pick<PrismaClient, 'viewerRecoveryCode'>,
    viewerId: string,
  ): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    await tx.viewerRecoveryCode.deleteMany({ where: { viewerId } });
    await tx.viewerRecoveryCode.createMany({
      data: codes.map((code) => ({ viewerId, codeHash: hashRecoveryCode(code) })),
    });
    return codes;
  }
}
