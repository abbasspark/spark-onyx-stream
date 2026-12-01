// SPDX-License-Identifier: AGPL-3.0-only
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, PrismaClient, type Viewer, type ViewerPasskey } from '@onyx/database';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Redis } from 'ioredis';
import { verifyPassword } from '../auth/password-hasher.js';
import { BrandingService } from '../branding/branding.service.js';
import { AppConfig } from '../config/app-config.js';
import { REDIS_CLIENT } from '../redis/redis.module.js';
import type { ViewerIdentity } from './viewer-session.service.js';

/** How long a challenge can be answered. The browser's own prompt gives up sooner. */
const CHALLENGE_SECONDS = 300;
/** More than a household has devices and keys. */
export const MAX_PASSKEYS = 10;

/** A passkey as its owner sees it. Nothing here helps anyone sign in. */
export interface PasskeyView {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  /** Whether the passkey is kept in a password manager or cloud, so it exists on several devices. */
  synced: boolean;
}

export function toPasskeyView(passkey: ViewerPasskey): PasskeyView {
  return {
    id: passkey.id,
    name: passkey.name,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
    synced: passkey.deviceType === 'multiDevice',
  };
}

const registrationKey = (viewerId: string) => `passkey:register:${viewerId}`;
const signInKey = (challenge: string) => `passkey:sign-in:${challenge}`;

/** The challenge a browser signed, which it puts into the client data of its answer. */
function challengeOf(response: AuthenticationResponseJSON): string | null {
  try {
    const data = JSON.parse(
      Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8'),
    ) as { challenge?: unknown };
    return typeof data.challenge === 'string' ? data.challenge : null;
  } catch {
    return null;
  }
}

const notRecognised = () =>
  new UnauthorizedException({
    statusCode: 401,
    error: 'Unauthorized',
    code: 'passkey_invalid',
    message: 'This passkey was not accepted. Try again, or sign in with your password.',
  });

/**
 * Passkeys for viewers: signing in with a fingerprint, a face or a device
 * lock instead of a password. The key pair is made on the viewer's device and
 * the server keeps only the public half, so a leak of the database gives
 * nobody a way in.
 *
 * A passkey is checked together with the device's own lock (user
 * verification), so it counts as both factors and a viewer with it skips the
 * code of two-factor sign-in.
 */
@Injectable()
export class ViewerPasskeysService {
  constructor(
    @Inject(PrismaClient) private readonly prisma: PrismaClient,
    @Inject(AppConfig) private readonly config: AppConfig,
    @Inject(BrandingService) private readonly branding: BrandingService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * Whether passkeys work here. A passkey belongs to a web address, so the
   * site has to say what its own is (SITE_URL).
   */
  get enabled(): boolean {
    return this.config.siteUrl !== '';
  }

  async list(viewerId: string): Promise<PasskeyView[]> {
    const passkeys = await this.prisma.viewerPasskey.findMany({
      where: { viewerId },
      orderBy: { createdAt: 'asc' },
    });
    return passkeys.map(toPasskeyView);
  }

  /**
   * Starts adding a passkey: the options the browser needs to make one.
   *
   * @throws BadRequestException when the password is wrong, or passkeys are off.
   * @throws ConflictException when there are as many as can be kept.
   */
  async beginRegistration(
    identity: ViewerIdentity,
    password: string,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    this.assertEnabled();
    const viewer = identity.viewer;
    if (!(await verifyPassword(password, viewer.passwordHash))) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'password_incorrect',
        message: 'The password is incorrect',
      });
    }
    const existing = await this.prisma.viewerPasskey.findMany({
      where: { viewerId: viewer.id },
      select: { credentialId: true, transports: true },
    });
    if (existing.length >= MAX_PASSKEYS) {
      throw new ConflictException(
        `At most ${MAX_PASSKEYS} passkeys can be kept. Remove one first.`,
      );
    }
    const options = await generateRegistrationOptions({
      rpName: await this.branding.siteName(),
      rpID: this.rpId,
      userName: viewer.email,
      userDisplayName: viewer.displayName,
      userID: new TextEncoder().encode(viewer.id),
      excludeCredentials: existing.map((key) => ({
        id: key.credentialId,
        transports: key.transports,
      })),
      // A key that can be found without typing an email address, and that the device unlocks.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      attestationType: 'none',
    });
    await this.redis.set(registrationKey(viewer.id), options.challenge, 'EX', CHALLENGE_SECONDS);
    return options;
  }

  /**
   * Finishes adding it, with what the browser made.
   *
   * @throws BadRequestException when it does not match what was asked for.
   * @throws ConflictException when this device's key is already kept.
   */
  async finishRegistration(
    identity: ViewerIdentity,
    response: RegistrationResponseJSON,
    name: string,
  ): Promise<PasskeyView> {
    this.assertEnabled();
    const challenge = await this.redis.getdel(registrationKey(identity.viewer.id));
    if (!challenge) {
      throw new BadRequestException('This took too long. Start again.');
    }
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.config.siteUrl,
        expectedRPID: this.rpId,
        requireUserVerification: true,
      });
    } catch {
      throw new BadRequestException('The passkey could not be checked. Try again.');
    }
    if (!verified.verified) {
      throw new BadRequestException('The passkey could not be checked. Try again.');
    }
    const { credential, credentialDeviceType, credentialBackedUp } = verified.registrationInfo;
    try {
      const created = await this.prisma.viewerPasskey.create({
        data: {
          viewerId: identity.viewer.id,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey),
          counter: credential.counter,
          transports: credential.transports ?? response.response.transports ?? [],
          deviceType: credentialDeviceType,
          backedUp: credentialBackedUp,
          name,
        },
      });
      return toPasskeyView(created);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('This passkey is already kept');
      }
      throw error;
    }
  }

  /** @throws NotFoundException */
  async rename(viewerId: string, id: string, name: string): Promise<PasskeyView> {
    const { count } = await this.prisma.viewerPasskey.updateMany({
      where: { id, viewerId },
      data: { name },
    });
    if (count !== 1) {
      throw new NotFoundException('Passkey not found');
    }
    return toPasskeyView(await this.prisma.viewerPasskey.findUniqueOrThrow({ where: { id } }));
  }

  /** @throws NotFoundException */
  async remove(viewerId: string, id: string): Promise<void> {
    const { count } = await this.prisma.viewerPasskey.deleteMany({ where: { id, viewerId } });
    if (count !== 1) {
      throw new NotFoundException('Passkey not found');
    }
  }

  /**
   * Starts signing in: a challenge to be signed. No email address is asked
   * for; the device offers the passkeys it holds for this site.
   */
  async beginSignIn(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    this.assertEnabled();
    const options = await generateAuthenticationOptions({
      rpID: this.rpId,
      userVerification: 'required',
    });
    await this.redis.set(signInKey(options.challenge), '1', 'EX', CHALLENGE_SECONDS);
    return options;
  }

  /**
   * Checks what the device signed, once.
   *
   * @returns The viewer it belongs to.
   * @throws UnauthorizedException with one message for every cause.
   */
  async finishSignIn(response: AuthenticationResponseJSON): Promise<Viewer> {
    this.assertEnabled();
    const challenge = challengeOf(response);
    // A challenge works once, whether or not the rest turns out right.
    if (!challenge || !(await this.redis.getdel(signInKey(challenge)))) {
      throw notRecognised();
    }
    const passkey = await this.prisma.viewerPasskey.findUnique({
      where: { credentialId: response.id },
      include: { viewer: true },
    });
    if (!passkey || passkey.viewer.status !== 'ACTIVE') {
      throw notRecognised();
    }
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.config.siteUrl,
        expectedRPID: this.rpId,
        requireUserVerification: true,
        credential: {
          id: passkey.credentialId,
          publicKey: new Uint8Array(passkey.publicKey),
          counter: passkey.counter,
          transports: passkey.transports,
        },
      });
    } catch {
      throw notRecognised();
    }
    if (!verified.verified) {
      throw notRecognised();
    }
    await this.prisma.viewerPasskey.update({
      where: { id: passkey.id },
      data: {
        counter: verified.authenticationInfo.newCounter,
        backedUp: verified.authenticationInfo.credentialBackedUp,
        lastUsedAt: new Date(),
      },
    });
    return passkey.viewer;
  }

  private get rpId(): string {
    return new URL(this.config.siteUrl).hostname;
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'passkeys_unavailable',
        message: 'Passkeys need the site address to be set up (SITE_URL).',
      });
    }
  }
}
