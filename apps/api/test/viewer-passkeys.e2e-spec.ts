// SPDX-License-Identifier: AGPL-3.0-only
//
// End-to-end tests of passkeys for viewers: adding one, signing in with it,
// and what is refused. The device is a virtual one that makes real keys and
// real signatures, so the checks are the ones a browser would meet.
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
import { VirtualPasskey } from './support/virtual-authenticator.js';

const MODULES = [AssetsModule, AdminsModule, CatalogModule, ViewersModule, MaintenanceModule];
const ANNA = { email: 'anna@example.com', displayName: 'Anna', password: 'correct-horse' };
const SITE = 'https://watch.example.com';
const RP_ID = 'watch.example.com';

function cookieOf(response: Response): string {
  const header = response.headers['set-cookie'] as unknown as string[] | undefined;
  const cookie = header?.find((value) => value.startsWith('onyx_viewer='));
  if (!cookie) {
    throw new Error('The response set no session cookie');
  }
  return cookie.split(';')[0] as string;
}

describe.skipIf(!TEST_DATABASE_URL)('Passkeys of viewers (e2e)', () => {
  let testApp: TestApp;
  let workDirectory: string;
  const http = () => testApp.http();

  async function register() {
    const response = await http().post('/v1/viewer/register').send(ANNA).expect(201);
    return { id: response.body.viewer.id as string, cookie: cookieOf(response) };
  }

  /** Adds a passkey to the signed-in viewer, as the settings page does. */
  async function addPasskey(
    cookie: string,
    device = new VirtualPasskey(RP_ID, SITE),
    name = 'Laptop',
  ) {
    const options = await http()
      .post('/v1/viewer/passkeys/options')
      .set('Cookie', cookie)
      .send({ password: ANNA.password })
      .expect(200);
    const added = await http()
      .post('/v1/viewer/passkeys')
      .set('Cookie', cookie)
      .send({ credential: device.register(options.body), name });
    return { device, added };
  }

  const signInOptions = async () =>
    (await http().post('/v1/viewer/passkeys/sign-in/options').expect(200)).body as {
      challenge: string;
    };

  beforeAll(async () => {
    workDirectory = await mkdtemp(path.join(tmpdir(), 'onyx-viewer-passkeys-'));
    testApp = await createTestApp(MODULES, {
      STORAGE_LOCAL_PATH: path.join(workDirectory, 'storage'),
      UPLOAD_TEMP_PATH: path.join(workDirectory, 'uploads'),
      SITE_URL: SITE,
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

  it('says that passkeys work, because the site knows its address', async () => {
    const config = await http().get('/v1/viewer/config').expect(200);
    expect(config.body.passkeys).toBe(true);
  });

  it('needs the password to start adding one', async () => {
    const anna = await register();
    const refused = await http()
      .post('/v1/viewer/passkeys/options')
      .set('Cookie', anna.cookie)
      .send({ password: 'not-the-password' })
      .expect(400);
    expect(refused.body.code).toBe('password_incorrect');
  });

  it('keeps a passkey, lists it, and shows nothing that helps anyone in', async () => {
    const anna = await register();
    const { added } = await addPasskey(anna.cookie);
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ name: 'Laptop', lastUsedAt: null });

    const listed = await http().get('/v1/viewer/passkeys').set('Cookie', anna.cookie).expect(200);
    expect(listed.body).toHaveLength(1);
    expect(Object.keys(listed.body[0]).sort()).toEqual([
      'createdAt',
      'id',
      'lastUsedAt',
      'name',
      'synced',
    ]);
  });

  it('signs in with the passkey alone, and counts the sign-in', async () => {
    const anna = await register();
    const { device } = await addPasskey(anna.cookie);

    const options = await signInOptions();
    const login = await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate(options) })
      .expect(200);
    expect(login.body.viewer.email).toBe(ANNA.email);
    const me = await http().get('/v1/viewer/me').set('Cookie', cookieOf(login)).expect(200);
    expect(me.body.id).toBe(anna.id);

    const passkey = await testApp.prisma.viewerPasskey.findFirstOrThrow();
    expect(passkey.lastUsedAt).not.toBeNull();
    expect(passkey.counter).toBe(1);
  });

  it('does not ask for the code of two-factor sign-in: the device lock was checked', async () => {
    const anna = await register();
    const begun = await http()
      .post('/v1/viewer/two-factor/begin')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(200);
    await http()
      .post('/v1/viewer/two-factor/confirm')
      .set('Cookie', anna.cookie)
      .send({ code: totpAt(begun.body.secret as string, totpStep()) })
      .expect(200);
    // Two-factor sign-in ended the other sessions only; this one still works.
    const { device } = await addPasskey(anna.cookie);

    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate(await signInOptions()) })
      .expect(200);
  });

  it('accepts a challenge once', async () => {
    const anna = await register();
    const { device } = await addPasskey(anna.cookie);
    const options = await signInOptions();
    const answer = device.authenticate(options);
    await http().post('/v1/viewer/passkeys/sign-in').send({ credential: answer }).expect(200);

    const replay = await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: answer })
      .expect(401);
    expect(replay.body.code).toBe('passkey_invalid');
  });

  it('refuses a challenge nobody asked for', async () => {
    const anna = await register();
    const { device } = await addPasskey(anna.cookie);
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate({ challenge: 'bWFkZS11cC1ieS10aGUtY2xpZW50' }) })
      .expect(401);
  });

  it('refuses an answer made for another website', async () => {
    const anna = await register();
    const { device } = await addPasskey(anna.cookie);
    const options = await signInOptions();
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate(options, { origin: 'https://evil.example.net' }) })
      .expect(401);
  });

  it('refuses a passkey the server does not know', async () => {
    await register();
    const stranger = new VirtualPasskey(RP_ID, SITE);
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: stranger.authenticate(await signInOptions()) })
      .expect(401);
  });

  it('refuses a copy of a passkey whose counter went back', async () => {
    const anna = await register();
    const { device } = await addPasskey(anna.cookie);
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate(await signInOptions(), { counter: 5 }) })
      .expect(200);
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate(await signInOptions(), { counter: 3 }) })
      .expect(401);
  });

  it('refuses a device that did not check the person at the device', async () => {
    const anna = await register();
    const { added } = await addPasskey(
      anna.cookie,
      new VirtualPasskey(RP_ID, SITE, { userVerified: false }),
    );
    expect(added.status).toBe(400);
  });

  it('does not keep the same passkey twice', async () => {
    const anna = await register();
    const { device } = await addPasskey(anna.cookie);
    const options = await http()
      .post('/v1/viewer/passkeys/options')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(200);
    // The browser would not offer a device that is excluded; a script might.
    await http()
      .post('/v1/viewer/passkeys')
      .set('Cookie', anna.cookie)
      .send({ credential: device.register(options.body), name: 'Again' })
      .expect(409);
  });

  it('renames and removes a passkey, and only its owner can', async () => {
    const anna = await register();
    const { added } = await addPasskey(anna.cookie);
    const id = added.body.id as string;

    const renamed = await http()
      .patch(`/v1/viewer/passkeys/${id}`)
      .set('Cookie', anna.cookie)
      .send({ name: 'Phone' })
      .expect(200);
    expect(renamed.body.name).toBe('Phone');

    const other = await http()
      .post('/v1/viewer/register')
      .send({ email: 'ben@example.com', displayName: 'Ben', password: 'correct-horse' })
      .expect(201);
    await http().delete(`/v1/viewer/passkeys/${id}`).set('Cookie', cookieOf(other)).expect(404);

    await http().delete(`/v1/viewer/passkeys/${id}`).set('Cookie', anna.cookie).expect(204);
    const listed = await http().get('/v1/viewer/passkeys').set('Cookie', anna.cookie).expect(200);
    expect(listed.body).toEqual([]);
  });

  it('stops working for a passkey that was removed, and for a disabled account', async () => {
    const anna = await register();
    const { device, added } = await addPasskey(anna.cookie);
    await http()
      .delete(`/v1/viewer/passkeys/${added.body.id as string}`)
      .set('Cookie', anna.cookie)
      .expect(204);
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: device.authenticate(await signInOptions()) })
      .expect(401);

    const second = await addPasskey(anna.cookie, new VirtualPasskey(RP_ID, SITE), 'Tablet');
    await testApp.prisma.viewer.update({ where: { id: anna.id }, data: { status: 'DISABLED' } });
    await http()
      .post('/v1/viewer/passkeys/sign-in')
      .send({ credential: second.device.authenticate(await signInOptions()) })
      .expect(401);
  });

  it('keeps at most ten', async () => {
    const anna = await register();
    for (let i = 0; i < 10; i += 1) {
      await addPasskey(anna.cookie, new VirtualPasskey(RP_ID, SITE), `Key ${i}`);
    }
    await http()
      .post('/v1/viewer/passkeys/options')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(409);
  });

  it('goes with the account when it is deleted', async () => {
    const anna = await register();
    await addPasskey(anna.cookie);
    await http()
      .post('/v1/viewer/delete')
      .set('Cookie', anna.cookie)
      .send({ password: ANNA.password })
      .expect(204);
    expect(await testApp.prisma.viewerPasskey.count()).toBe(0);
  });
});
