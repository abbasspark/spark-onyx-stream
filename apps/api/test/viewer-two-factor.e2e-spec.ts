// SPDX-License-Identifier: AGPL-3.0-only
//
// End-to-end tests of two-factor sign-in for viewers: setting it up, the code
// at sign-in, recovery codes, switching it off, and an admin taking it off.
//
// Skipped unless TEST_DATABASE_URL is set.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Response } from 'supertest';
import { AdminsModule } from '../src/admins/admins.module.js';
import { AssetsModule } from '../src/assets/assets.module.js';
import { totpAt, totpStep } from '../src/auth/totp.js';
import { CatalogModule } from '../src/catalog/catalog.module.js';
import { MaintenanceModule } from '../src/maintenance/maintenance.module.js';
import { ViewersModule } from '../src/viewers/viewers.module.js';
import { createTestApp, TEST_DATABASE_URL, type TestApp } from './support/test-app.js';

const MODULES = [AssetsModule, AdminsModule, CatalogModule, ViewersModule, MaintenanceModule];
const ANNA = { email: 'anna@example.com', displayName: 'Anna', password: 'correct-horse' };

function cookieOf(response: Response): string {
  const header = response.headers['set-cookie'] as unknown as string[] | undefined;
  const cookie = header?.find((value) => value.startsWith('onyx_viewer='));
  if (!cookie) {
    throw new Error('The response set no session cookie');
  }
  return cookie.split(';')[0] as string;
}

describe.skipIf(!TEST_DATABASE_URL)('Two-factor sign-in of viewers (e2e)', () => {
  let testApp: TestApp;
  let workDirectory: string;
  const http = () => testApp.http();

  async function register() {
    const response = await http().post('/v1/viewer/register').send(ANNA).expect(201);
    return { id: response.body.viewer.id as string, cookie: cookieOf(response) };
  }

  /** A viewer with two-factor sign-in on, and what they need to sign in. */
  async function withTwoFactor() {
    const anna = await register();
    const begun = await http()
      .post('/v1/viewer/two-factor/begin')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(200);
    const secret = begun.body.secret as string;
    const confirmed = await http()
      .post('/v1/viewer/two-factor/confirm')
      .set('Cookie', anna.cookie)
      .send({ code: totpAt(secret, totpStep()) })
      .expect(200);
    return { ...anna, secret, recoveryCodes: confirmed.body.recoveryCodes as string[] };
  }

  /** A code that has not been used: the last step is cleared, as a minute passing would. */
  async function freshCode(id: string, secret: string): Promise<string> {
    await testApp.prisma.viewer.update({ where: { id }, data: { totpLastStep: null } });
    return totpAt(secret, totpStep());
  }

  const signIn = (body: Record<string, unknown> = {}) =>
    http()
      .post('/v1/viewer/login')
      .send({ email: ANNA.email, password: ANNA.password, ...body });

  beforeAll(async () => {
    workDirectory = await mkdtemp(path.join(tmpdir(), 'onyx-viewer-2fa-'));
    testApp = await createTestApp(MODULES, {
      STORAGE_LOCAL_PATH: path.join(workDirectory, 'storage'),
      UPLOAD_TEMP_PATH: path.join(workDirectory, 'uploads'),
    });
  });

  beforeEach(async () => {
    await testApp.resetDatabase();
  });

  afterAll(async () => {
    await testApp.resetDatabase();
    await testApp.close();
    await rm(workDirectory, { recursive: true, force: true });
  });

  it('is off until a viewer sets it up, and sign-in needs no code', async () => {
    await register();
    const login = await signIn().expect(200);
    expect(login.body.viewer.twoFactor).toBe(false);
  });

  it('needs the password to begin, and a code made from the secret to switch on', async () => {
    const anna = await register();
    const refused = await http()
      .post('/v1/viewer/two-factor/begin')
      .set('Cookie', anna.cookie)
      .send({ password: 'not-the-password' })
      .expect(400);
    expect(refused.body.code).toBe('password_incorrect');

    const begun = await http()
      .post('/v1/viewer/two-factor/begin')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(200);
    expect(begun.body.uri).toContain('otpauth://totp/');
    expect(begun.body.uri).toContain(encodeURIComponent(ANNA.email));

    // Not on yet: nothing asks for a code.
    await signIn().expect(200);
    const wrong = await http()
      .post('/v1/viewer/two-factor/confirm')
      .set('Cookie', anna.cookie)
      .send({ code: '000000' })
      .expect(400);
    expect(wrong.body.code).toBe('two_factor_invalid');

    const confirmed = await http()
      .post('/v1/viewer/two-factor/confirm')
      .set('Cookie', anna.cookie)
      .send({ code: totpAt(begun.body.secret, totpStep()) })
      .expect(200);
    expect(confirmed.body.recoveryCodes).toHaveLength(10);
    const status = await http().get('/v1/viewer/two-factor').set('Cookie', anna.cookie).expect(200);
    expect(status.body).toEqual({ enabled: true, recoveryCodesLeft: 10 });
  });

  it('asks for the code at sign-in, once the password is right', async () => {
    const anna = await withTwoFactor();

    const asked = await signIn().expect(401);
    expect(asked.body.code).toBe('two_factor_required');
    // A wrong password does not reveal that there is a second step.
    const wrongPassword = await signIn({ password: 'nope-nope-nope' }).expect(401);
    expect(wrongPassword.body.code).toBeUndefined();

    const wrong = await signIn({ code: '123456' }).expect(401);
    expect(wrong.body.code).toBe('two_factor_invalid');

    const ok = await signIn({ code: await freshCode(anna.id, anna.secret) }).expect(200);
    expect(ok.body.viewer.twoFactor).toBe(true);
    expect(ok.body.token).toEqual(expect.any(String));
  });

  it('accepts a code once', async () => {
    const anna = await withTwoFactor();
    const code = await freshCode(anna.id, anna.secret);
    await signIn({ code }).expect(200);
    const again = await signIn({ code }).expect(401);
    expect(again.body.code).toBe('two_factor_invalid');
  });

  it('lets a recovery code in once, and counts what is left', async () => {
    const anna = await withTwoFactor();
    const [first] = anna.recoveryCodes;
    await signIn({ code: first }).expect(200);
    await signIn({ code: first }).expect(401);

    const status = await http().get('/v1/viewer/two-factor').set('Cookie', anna.cookie).expect(200);
    expect(status.body.recoveryCodesLeft).toBe(9);
  });

  it('signs the other devices out when it is switched on', async () => {
    const anna = await register();
    const other = cookieOf(await signIn().expect(200));
    await http().get('/v1/viewer/me').set('Cookie', other).expect(200);

    const begun = await http()
      .post('/v1/viewer/two-factor/begin')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(200);
    await http()
      .post('/v1/viewer/two-factor/confirm')
      .set('Cookie', anna.cookie)
      .send({ code: totpAt(begun.body.secret, totpStep()) })
      .expect(200);

    await http().get('/v1/viewer/me').set('Cookie', other).expect(401);
    await http().get('/v1/viewer/me').set('Cookie', anna.cookie).expect(200);
  });

  it('makes new recovery codes and switches off, each with the password and a code', async () => {
    const anna = await withTwoFactor();
    const prove = async () => ({
      password: ANNA.password,
      code: await freshCode(anna.id, anna.secret),
    });

    await http()
      .post('/v1/viewer/two-factor/recovery-codes')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password, code: '000000' })
      .expect(400);
    const fresh = await http()
      .post('/v1/viewer/two-factor/recovery-codes')
      .set('Cookie', anna.cookie)
      .send(await prove())
      .expect(200);
    expect(fresh.body.recoveryCodes).toHaveLength(10);
    // The old ones stopped working.
    await signIn({ code: anna.recoveryCodes[0] }).expect(401);

    await http()
      .post('/v1/viewer/two-factor/disable')
      .set('Cookie', anna.cookie)
      .send({ password: 'not-the-password', code: await freshCode(anna.id, anna.secret) })
      .expect(400);
    await http()
      .post('/v1/viewer/two-factor/disable')
      .set('Cookie', anna.cookie)
      .send(await prove())
      .expect(204);
    const login = await signIn().expect(200);
    expect(login.body.viewer.twoFactor).toBe(false);
  });

  it('is for signed-in viewers only', async () => {
    await http().post('/v1/viewer/two-factor/begin').send({ password: 'x' }).expect(401);
    await http().get('/v1/viewer/two-factor').expect(401);
  });

  it('can be taken off by an admin, who signs the viewer out', async () => {
    const anna = await withTwoFactor();
    const owner = await testApp.setupOwner();

    await http()
      .post(`/v1/viewers/${anna.id}/two-factor/reset`)
      .set(testApp.bearer(owner))
      .expect(200);
    await http().get('/v1/viewer/me').set('Cookie', anna.cookie).expect(401);
    const login = await signIn().expect(200);
    expect(login.body.viewer.twoFactor).toBe(false);

    // Nothing left to take off.
    await http()
      .post(`/v1/viewers/${anna.id}/two-factor/reset`)
      .set(testApp.bearer(owner))
      .expect(409);
    const audit = await testApp.prisma.auditLog.findMany({
      where: { action: 'viewer.two_factor_reset' },
    });
    expect(audit).toHaveLength(1);
  });
});
