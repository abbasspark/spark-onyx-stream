// SPDX-License-Identifier: AGPL-3.0-only
import { assertUnrestricted } from '../audience/audience.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth.decorators.js';
import { requestInfo } from '../auth/request-info.js';
import { ZodValidationPipe } from '../common/zod-validation.pipe.js';
import { RateLimit } from '../rate-limit/rate-limit.guard.js';
import { VIEWER_COOKIE, viewerCookieOptions } from './cookies.js';
import {
  type ChangeViewerEmailInput,
  changeViewerEmailSchema,
  type ChangeViewerPasswordInput,
  changeViewerPasswordSchema,
  type DeleteOwnViewerInput,
  deleteOwnViewerSchema,
  type ForgotViewerPasswordInput,
  forgotViewerPasswordSchema,
  type ResetViewerPasswordByMailInput,
  resetViewerPasswordByMailSchema,
  type VerifyViewerEmailInput,
  verifyViewerEmailSchema,
  type ViewerTwoFactorBeginInput,
  viewerTwoFactorBeginSchema,
  type ViewerTwoFactorConfirmInput,
  viewerTwoFactorConfirmSchema,
  type ViewerTwoFactorProveInput,
  viewerTwoFactorProveSchema,
  type LoginViewerInput,
  type PasskeyAddInput,
  passkeyAddSchema,
  type PasskeyBeginInput,
  passkeyBeginSchema,
  type PasskeyLoginInput,
  passkeyLoginSchema,
  type PasskeyRenameInput,
  passkeyRenameSchema,
  loginViewerSchema,
  type RegisterViewerInput,
  registerViewerSchema,
  type UpdateOwnViewerInput,
  updateOwnViewerSchema,
} from './viewer.schemas.js';
import { toViewerView, type ViewerSessionView, type ViewerView } from './viewer.view.js';
import type { ViewerAccess } from '../billing/entitlement.js';
import { CurrentViewer, ViewerOnly } from './viewer-auth.guard.js';
import {
  type OwnedTitleRef,
  type ViewerAccessConfig,
  ViewerAuthService,
  type ViewerSignIn,
} from './viewer-auth.service.js';
import { type PasskeyView, ViewerPasskeysService } from './viewer-passkeys.service.js';
import { type ViewerTwoFactorSetup, ViewerTwoFactorService } from './viewer-two-factor.service.js';
import { type EmailChangeResult, ViewerEmailService } from './viewer-email.service.js';
import {
  type ProfileView,
  toProfileView,
  ViewerProfilesService,
} from './viewer-profiles.service.js';
import { type ViewerIdentity, ViewerSessionService } from './viewer-session.service.js';

/** Route of the viewer accounts, relative to the API prefix. */
export const VIEWER_ROUTE = 'viewer';

/** New accounts from one address. Generous for a family, tight for a script. */
const REGISTRATIONS = { name: 'viewer-register', limit: 10, windowSeconds: 3600 };
/** Sign-in attempts from one address, on top of the limit per email address. */
const SIGN_INS = { name: 'viewer-login', limit: 30, windowSeconds: 300 };
/** Requests for an email from one address. Each one may send mail to a stranger. */
const MAIL_REQUESTS = { name: 'viewer-mail', limit: 8, windowSeconds: 900 };
/** Codes and passwords tried while setting up or switching off two-factor sign-in. */
const TWO_FACTOR = { name: 'viewer-two-factor', limit: 10, windowSeconds: 900 };
/** Adding passkeys: each one takes two requests, and needs the password. */
const PASSKEY_SETUP = { name: 'viewer-passkey-setup', limit: 30, windowSeconds: 900 };
/** Tries of a link's token from one address. Tokens cannot be guessed; this stops trying anyway. */
const LINK_USES = { name: 'viewer-link', limit: 20, windowSeconds: 900 };

/**
 * Accounts of viewers: sign-up, sign-in and the viewer's own settings.
 * Answers about one person are never cached.
 */
@Controller(VIEWER_ROUTE)
export class ViewerAuthController {
  constructor(
    @Inject(ViewerAuthService) private readonly auth: ViewerAuthService,
    @Inject(ViewerSessionService) private readonly viewerSessions: ViewerSessionService,
    @Inject(ViewerEmailService) private readonly emails: ViewerEmailService,
    @Inject(ViewerProfilesService) private readonly profiles: ViewerProfilesService,
    @Inject(ViewerTwoFactorService) private readonly twoFactor: ViewerTwoFactorService,
    @Inject(ViewerPasskeysService) private readonly passkeys: ViewerPasskeysService,
  ) {}

  /** What the website needs to know to show the right buttons. */
  @Public()
  @Get('config')
  @Header('Cache-Control', 'public, max-age=30')
  config(): ViewerAccessConfig {
    return this.auth.accessConfig();
  }

  /**
   * Who is signed in, or nobody. Unlike "me" this is not an error for a
   * visitor, so the website can ask on every page without filling the
   * browser's console with failed requests.
   */
  @Public()
  @Get('session')
  @Header('Cache-Control', 'no-store')
  async session(@Req() request: Request): Promise<{
    viewer: ViewerView | null;
    profile: ProfileView | null;
    entitled: boolean;
    access: ViewerAccess;
    purchases: OwnedTitleRef[];
    /** Whether a profile has to be chosen before anything else: the main one has a PIN. */
    chooseProfile: boolean;
  }> {
    const identity = await this.viewerSessions.identify(request);
    if (!identity) {
      return {
        viewer: null,
        profile: null,
        entitled: false,
        access: null,
        purchases: [],
        chooseProfile: false,
      };
    }
    const [profile, access, purchases] = await Promise.all([
      this.profiles.current(identity),
      this.auth.subscriptionAccess(identity.viewer.id),
      this.auth.ownedTitles(identity.viewer.id),
    ]);
    const entitled = access !== null;
    return {
      viewer: toViewerView(identity.viewer),
      // Who is watching on this device.
      profile: toProfileView(profile),
      // Whether the viewer has a running subscription, and which paid titles it opens.
      entitled,
      access,
      // Titles rented or bought, which are open whatever the plan.
      purchases,
      chooseProfile: identity.session.profileLocked,
    };
  }

  /** Creates a viewer account and signs it in. */
  @Public()
  @RateLimit(REGISTRATIONS)
  @Post('register')
  @Header('Cache-Control', 'no-store')
  async register(
    @Body(new ZodValidationPipe(registerViewerSchema)) body: RegisterViewerInput,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ViewerSignIn> {
    return this.signedIn(await this.auth.register(body, requestInfo(request)), request, response);
  }

  /** Signs a viewer in. The answer holds the token an app sends from then on. */
  @Public()
  @RateLimit(SIGN_INS)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async login(
    @Body(new ZodValidationPipe(loginViewerSchema)) body: LoginViewerInput,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ViewerSignIn> {
    return this.signedIn(await this.auth.login(body, requestInfo(request)), request, response);
  }

  /** Starts signing in with a passkey: the challenge the device signs. */
  @Public()
  @RateLimit(SIGN_INS)
  @Post('passkeys/sign-in/options')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  passkeySignInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return this.passkeys.beginSignIn();
  }

  /** Signs a viewer in with what the device signed. */
  @Public()
  @RateLimit(SIGN_INS)
  @Post('passkeys/sign-in')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async passkeySignIn(
    @Body(new ZodValidationPipe(passkeyLoginSchema)) body: PasskeyLoginInput,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ViewerSignIn> {
    return this.signedIn(
      await this.auth.loginWithPasskey(body, requestInfo(request)),
      request,
      response,
    );
  }

  /** The passkeys of the viewer. */
  @ViewerOnly()
  @Get('passkeys')
  @Header('Cache-Control', 'no-store')
  listPasskeys(@CurrentViewer() identity: ViewerIdentity): Promise<PasskeyView[]> {
    return this.passkeys.list(identity.viewer.id);
  }

  /** Starts adding a passkey, given the password: the options the browser needs. */
  @ViewerOnly()
  @RateLimit(PASSKEY_SETUP)
  @Post('passkeys/options')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  passkeyOptions(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(passkeyBeginSchema)) body: PasskeyBeginInput,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    assertUnrestricted();
    return this.passkeys.beginRegistration(identity, body.password);
  }

  /** Keeps the passkey the browser made. */
  @ViewerOnly()
  @RateLimit(PASSKEY_SETUP)
  @Post('passkeys')
  @Header('Cache-Control', 'no-store')
  addPasskey(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(passkeyAddSchema)) body: PasskeyAddInput,
  ): Promise<PasskeyView> {
    assertUnrestricted();
    return this.passkeys.finishRegistration(
      identity,
      body.credential as unknown as RegistrationResponseJSON,
      body.name,
    );
  }

  /** Renames a passkey. */
  @ViewerOnly()
  @Patch('passkeys/:id')
  renamePasskey(
    @CurrentViewer() identity: ViewerIdentity,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(passkeyRenameSchema)) body: PasskeyRenameInput,
  ): Promise<PasskeyView> {
    assertUnrestricted();
    return this.passkeys.rename(identity.viewer.id, id, body.name);
  }

  /** Removes a passkey. */
  @ViewerOnly()
  @Delete('passkeys/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removePasskey(
    @CurrentViewer() identity: ViewerIdentity,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    assertUnrestricted();
    await this.passkeys.remove(identity.viewer.id, id);
  }

  /** Signs this device out. */
  @ViewerOnly()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @CurrentViewer() identity: ViewerIdentity,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(identity);
    response.clearCookie(VIEWER_COOKIE, viewerCookieOptions(request));
  }

  /** The signed-in viewer. */
  @ViewerOnly()
  @Get('me')
  @Header('Cache-Control', 'no-store')
  me(@CurrentViewer() identity: ViewerIdentity): ViewerView {
    return toViewerView(identity.viewer);
  }

  /** Changes the viewer's own details. */
  @ViewerOnly()
  @Patch('me')
  updateOwn(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(updateOwnViewerSchema)) body: UpdateOwnViewerInput,
  ): Promise<ViewerView> {
    // An account is managed from a profile without a limit.
    assertUnrestricted();
    return this.auth.updateOwn(identity, body);
  }

  /** Sets a new password, given the current one. */
  @ViewerOnly()
  @Post('password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(changeViewerPasswordSchema)) body: ChangeViewerPasswordInput,
  ): Promise<void> {
    // An account is managed from a profile without a limit.
    assertUnrestricted();
    await this.auth.changePassword(identity, body);
  }

  /** Starts setting up two-factor sign-in: answers the secret for an authenticator app. */
  @ViewerOnly()
  @RateLimit(TWO_FACTOR)
  @Post('two-factor/begin')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async twoFactorBegin(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(viewerTwoFactorBeginSchema)) body: ViewerTwoFactorBeginInput,
  ): Promise<ViewerTwoFactorSetup> {
    assertUnrestricted();
    return this.twoFactor.begin(identity, body.password);
  }

  /** Switches it on with the first code. Answers the recovery codes, this once. */
  @ViewerOnly()
  @RateLimit(TWO_FACTOR)
  @Post('two-factor/confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async twoFactorConfirm(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(viewerTwoFactorConfirmSchema)) body: ViewerTwoFactorConfirmInput,
  ): Promise<{ recoveryCodes: string[] }> {
    assertUnrestricted();
    return this.twoFactor.confirm(identity, body.code);
  }

  /** Switches it off, with the password and a code. */
  @ViewerOnly()
  @RateLimit(TWO_FACTOR)
  @Post('two-factor/disable')
  @HttpCode(HttpStatus.NO_CONTENT)
  async twoFactorDisable(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(viewerTwoFactorProveSchema)) body: ViewerTwoFactorProveInput,
  ): Promise<void> {
    assertUnrestricted();
    await this.twoFactor.disable(identity, body.password, body.code);
  }

  /** Makes new recovery codes, with the password and a code. The old ones stop working. */
  @ViewerOnly()
  @RateLimit(TWO_FACTOR)
  @Post('two-factor/recovery-codes')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async twoFactorRecoveryCodes(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(viewerTwoFactorProveSchema)) body: ViewerTwoFactorProveInput,
  ): Promise<{ recoveryCodes: string[] }> {
    assertUnrestricted();
    return this.twoFactor.regenerate(identity, body.password, body.code);
  }

  /** How many recovery codes are left, for a viewer who has two-factor sign-in on. */
  @ViewerOnly()
  @Get('two-factor')
  @Header('Cache-Control', 'no-store')
  async twoFactorStatus(
    @CurrentViewer() identity: ViewerIdentity,
  ): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
    const enabled = identity.viewer.totpEnabledAt !== null;
    return {
      enabled,
      recoveryCodesLeft: enabled ? await this.twoFactor.recoveryCodesLeft(identity.viewer.id) : 0,
    };
  }

  /**
   * Asks for a link to set a new password. The answer is the same whether or
   * not the address belongs to an account.
   */
  @Public()
  @RateLimit(MAIL_REQUESTS)
  @Post('password/forgot')
  @HttpCode(HttpStatus.NO_CONTENT)
  async forgotPassword(
    @Body(new ZodValidationPipe(forgotViewerPasswordSchema)) body: ForgotViewerPasswordInput,
  ): Promise<void> {
    await this.emails.requestPasswordReset(body.email);
  }

  /** Sets a new password with the token of the link. Signs the viewer out everywhere. */
  @Public()
  @RateLimit(LINK_USES)
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetPassword(
    @Body(new ZodValidationPipe(resetViewerPasswordByMailSchema))
    body: ResetViewerPasswordByMailInput,
  ): Promise<void> {
    await this.emails.resetPassword(body.token, body.newPassword);
  }

  /**
   * Confirms the address with the token of the link. Needs no sign-in: the
   * link is often opened on another device than the one that signed up.
   */
  @Public()
  @RateLimit(LINK_USES)
  @Post('email/verify')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  verifyEmail(
    @Body(new ZodValidationPipe(verifyViewerEmailSchema)) body: VerifyViewerEmailInput,
  ): Promise<{ email: string }> {
    return this.emails.verifyEmail(body.token);
  }

  /** Sends the link to confirm the address again. */
  @ViewerOnly()
  @RateLimit(MAIL_REQUESTS)
  @Post('email/send')
  @HttpCode(HttpStatus.NO_CONTENT)
  async sendVerification(@CurrentViewer() identity: ViewerIdentity): Promise<void> {
    await this.emails.sendVerification(identity.viewer);
  }

  /**
   * Asks to use another email address, with the password of the account. With
   * email set up, a link goes to the new address and nothing changes until it is
   * opened. Without, the address changes at once.
   */
  @ViewerOnly()
  @RateLimit(MAIL_REQUESTS)
  @Post('email/change')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async changeEmail(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(changeViewerEmailSchema)) body: ChangeViewerEmailInput,
  ): Promise<EmailChangeResult> {
    // An account is managed from a profile without a limit.
    assertUnrestricted();
    await this.auth.assertPassword(identity, body.password);
    return this.emails.requestChange(identity.viewer, body.newEmail);
  }

  /**
   * Uses the new address with the token of the link sent to it. Needs no
   * sign-in: the link is often opened on another device.
   */
  @Public()
  @RateLimit(LINK_USES)
  @Post('email/change/confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  confirmEmailChange(
    @Body(new ZodValidationPipe(verifyViewerEmailSchema)) body: VerifyViewerEmailInput,
  ): Promise<{ email: string }> {
    return this.emails.confirmChange(body.token);
  }

  /** The devices the viewer is signed in on. */
  @ViewerOnly()
  @Get('sessions')
  @Header('Cache-Control', 'no-store')
  sessions(@CurrentViewer() identity: ViewerIdentity): Promise<ViewerSessionView[]> {
    return this.auth.listSessions(identity);
  }

  /** Signs another device of the account out. */
  @ViewerOnly()
  @Delete('sessions/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revokeSession(
    @CurrentViewer() identity: ViewerIdentity,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    // An account is managed from a profile without a limit.
    assertUnrestricted();
    if (!(await this.auth.revokeSession(identity, id))) {
      throw new NotFoundException('Session not found');
    }
  }

  /** Deletes the viewer's own account. POST, because it carries the password. */
  @ViewerOnly()
  @Post('delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteOwn(
    @CurrentViewer() identity: ViewerIdentity,
    @Body(new ZodValidationPipe(deleteOwnViewerSchema)) body: DeleteOwnViewerInput,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    // An account is managed from a profile without a limit.
    assertUnrestricted();
    await this.auth.deleteOwn(identity, body.password);
    response.clearCookie(VIEWER_COOKIE, viewerCookieOptions(request));
  }

  /** Hands the new session to the browser as a cookie, and to apps in the answer. */
  private signedIn(result: ViewerSignIn, request: Request, response: Response): ViewerSignIn {
    response.cookie(VIEWER_COOKIE, result.token, viewerCookieOptions(request, result.expiresAt));
    return result;
  }
}
