# Phase 6: Operations

Phase 6 is about running an installation over years: keeping its data safe, installing it, updating it and seeing what is wrong with it. It starts with backups, because everything after them leans on them: an update that can be rolled back needs a backup to roll back to.

## Backups

A backup is a copy of the database in one encrypted file. It holds every title, channel, viewer, subscription, payment, admin and setting.

- **Made on a schedule, by the installation itself.** Every night from the first day, without anything to set up. The schedule, how many backups are kept and where they go are set in the panel under **Settings → Backups**.
- **Encrypted before it leaves the process**, under a key made from `MASTER_KEY`. The file can lie in a bucket or on a laptop without giving anything away.
- **Proven to open.** After a backup is written, its file is read back from the storage pool, every part of it is checked against the key, and `pg_restore` reads its table of contents. Only then is it listed as ready.
- **Kept in a storage pool.** That can be the disk of the server or a bucket somewhere else. Only the second kind survives the loss of the server.

### What is not in a backup

| Not included          | Why                                                                            | What to do                                                     |
| --------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Video and image files | They are far larger than the database, and they already live in storage pools  | Copy the storage volume as well, or keep the files in a bucket |
| The `.env` file       | It holds `MASTER_KEY`. A backup that carried its own key would protect nothing | Keep a copy of the file somewhere other than the server        |
| Live segments         | The last hours of a live channel are of no use after a restore                 | Nothing                                                        |

**Without the `MASTER_KEY` a backup was made under, it cannot be opened by anyone, us included.** The same key also opens the storage credentials and content keys inside the database, so a restored database is of little use without it either way.

### How a backup is made

A process with the scheduler role looks for work every twenty seconds: backups an admin asked for, and the scheduled one when its hour has come. One process at a time makes backups, whatever number of them runs.

```
pg_dump ──▶ encrypt ──▶ storage pool          nothing is written to a temporary file
storage pool ──▶ decrypt and check ──▶ pg_restore --list      the proof that it opens
```

- A server that was switched off at the scheduled hour catches up when it is back.
- A scheduled backup that fails is not tried again until the next scheduled hour. The failure stays in the list with its reason, and **Back up now** tries at once.
- A backup that was cut off by a restart is marked as failed, and its half-written file is removed. A file that turns out to be whole is kept and listed, which is the case right after a restore.
- When a backup is ready, finished backups beyond the number to keep are deleted, oldest first. Failed entries go after thirty days.

The tools `pg_dump` and `pg_restore` must be installed where the scheduler runs, in a version no older than the database server. The Docker image has them. Where they are missing or too old, the panel says so, scheduled backups are not tried, and a backup asked for by hand fails with the reason.

### The file

```
"ONYXBKP1"          8 bytes
length of the note  2 bytes
note                JSON, readable without the key: when it was made, by which version, the newest migration
salt                16 bytes
chunks              each: length (4 bytes) | ciphertext | tag (16 bytes)
```

What `pg_dump` writes in its custom format is cut into chunks of 64 KiB. Each chunk is sealed with AES-256-GCM on its own, with its number as the nonce, and the last one is marked as the last. The key of a file is derived with HKDF-SHA256 from `MASTER_KEY`, the salt and the bytes before it. A file that was cut short, had chunks swapped or left out, or whose note was rewritten does not open, and a reader never passes on a byte it has not checked.

Files are named after the moment they were started, in UTC: `backups/2026-11-22T03-00-04Z-1a2b3c4d.onyxbackup`.

### Restoring

Restoring is done on the server, in a terminal: the panel is part of what is being replaced. The panel shows these commands with the name of the chosen file filled in. For an installation run with Docker Compose, from `deploy/compose`:

```bash
# 1. Check that the backup opens. Changes nothing.
docker compose run --rm api node dist/cli/backup.js verify /var/lib/onyx/storage/backups/<file>

# 2. Stop what uses the database.
docker compose stop api worker live

# 3. Restore. The database as it is now is put aside first.
docker compose run --rm api node dist/cli/backup.js restore /var/lib/onyx/storage/backups/<file> \
  --yes --save-current /var/lib/onyx/storage/backups/before-restore.onyxbackup

# 4. Start again. Migrations bring an older backup up to the version you run.
docker compose up -d
```

A file that is not in the storage volume, because it was downloaded or lies in a bucket, is copied there first: `docker compose cp ./<file> api:/var/lib/onyx/storage/backups/<file>`.

What `restore` does, in this order:

1. Opens the whole backup into a temporary file and lets `pg_restore` read its table of contents. A backup that does not open ends here, and the database is untouched.
2. Without `--yes`, says what it would do and stops.
3. Refuses when anything else is connected to the database, unless `--force` is given.
4. With `--save-current`, writes a backup of the database as it is.
5. Empties the database and loads the backup in one transaction.

After a restore, the database is as it was when the backup was made. The list of backups is part of that: the backup that was restored is listed as ready again, and backups made after it are still files in the folder `backups` but are no longer listed. Viewers, payments and titles added since are gone. Videos uploaded since are still in storage, but nothing knows them any more, and titles deleted since are back without their files.

### The command line tool

```
backup create <file>          Write a backup of the database to a file
backup info <file>            Show when a backup was made, and by which version
backup verify <file>          Prove that a backup opens and holds a database
backup restore <file>         Replace the database with a backup
backup decrypt <file> <out>   Write the plain pg_dump archive, for pg_restore
```

It is `node dist/cli/backup.js` in the API image and needs only `DATABASE_URL` and `MASTER_KEY`, not a running application. `create` is what to run before anything risky. `decrypt` is the way out for someone who wants to load a backup with their own tools.

### In the panel

**Settings → Backups** shows, from top to bottom:

- whether the installation is protected: how old the newest backup is and when the next one is due, with a mark for each of the last thirty days
- a warning when no process is making backups, or when the tools are missing
- every backup with its size, how long it took and how many database objects it holds, and for each: download, how to restore it, its checksum, delete
- the schedule: daily, weekly or off, the hour in the admin's own time, how many to keep, and the storage pool

Reading needs the permission `settings:read`. Everything else needs `settings:write`, downloading included. Each of these is written to the audit log.

A download is handed out through a link that works for one minute and for one backup. The browser follows it without the admin's token, so a large file goes straight to disk.

### API

| Method and path                 | Does                                                              |
| ------------------------------- | ----------------------------------------------------------------- |
| `GET /v1/backups`               | Settings, how well the installation is protected, and the backups |
| `POST /v1/backups`              | Asks for a backup now                                             |
| `PUT /v1/backups/settings`      | Saves the schedule                                                |
| `POST /v1/backups/:id/download` | Returns a link to the file that works for a minute                |
| `GET /v1/backups/:id/file`      | The file, for a valid link                                        |
| `DELETE /v1/backups/:id`        | Deletes a backup and its file                                     |

### Limits

- Restoring a backup made by a **newer** version than the one installed is not supported: the application would meet a database it does not know.
- The database is expected in the schema `public`.
- Video files are not backed up by this. See above.
- Nobody is told by email when a backup fails. The panel shows it. Diagnostics, later in this phase, are where alerts will come from.

## The installer

One command sets up a server:

```bash
curl -fsSL https://raw.githubusercontent.com/abbasspark/spark-onyx-stream/main/deploy/installer/install.sh \
  | sudo bash -s -- --domain watch.example.com
```

It checks the server, installs Docker when it is missing, fetches the code into `/opt/onyx-stream`, writes the settings with fresh secrets, builds and starts everything, and waits until the site answers. What it sets up is the Docker Compose installation of `deploy/compose`, the same one that can be made by hand. [deploy/installer/README.md](../deploy/installer/README.md) has the options and the details.

- **It can always be run again.** It carries on where it stopped, and on an installed server it changes no setting and no secret.
- **It never writes new secrets over old data.** When the database of an earlier installation is on the server but its `.env` is gone, it stops and says how to bring the file back.
- **HTTPS is a second Compose file.** `docker-compose.tls.yml` puts a proxy in front of the gateway that gets and renews the certificate for the domain. The plain port is then closed to the outside. Without a domain the site is reached by address and port, which is for trying things out.
- **It brings the `onyx` command:** `onyx status`, `onyx logs`, `onyx backup`, `onyx restore <file>`, `onyx update` and a few more. `onyx restore` is the restore procedure above in one command, with a question before anything is replaced.

The images are built on the server, from the code that was fetched. That needs about 2 GB of memory and 5 to 15 minutes, once.

## Updates with rollback

```bash
onyx update
```

An update must never leave an installation worse off than it was. So the order is: build first, and touch the running site only when there is something to switch to.

```
build the new version          the site runs on the old one; a failed build changes nothing
stop the application           from here the site is down
copy the database              pg_dump by the database server's own tools
start the new version          its migrations run, then the API, then the website
does it answer?  ── yes ──▶    done; "onyx rollback" stays possible until the next update
                 ── no  ──▶    old files, old images, the copied database, start again
```

- **The copy of the database is taken at the last moment,** with the application stopped. Whatever was written while the new version was building is in it, so going back loses nothing.
- **The database goes back only when it has to.** An update that added no migration leaves the database alone on a rollback. One that did takes the database back with it, because the older version does not know the newer structure.
- **"Does it answer" means the API and the website,** through the gateway, the way a viewer reaches them. A migration that fails and an API that does not start both end there.
- **The version before stays on the server:** its images under the tag `rollback`, its commit in a note, the database in `.onyx/`. That is what `onyx rollback` uses, for an update that came up but turned out wrong.
- **The updater that runs is the one of the installed version.** It is read into memory in full before it replaces its own file.

The copy of the database for a rollback is a plain `pg_dump` archive, not one of the encrypted backups. It is made and loaded by the tools inside the database container, which fit the server whatever version of the application is installed, and it lies on the same disk as the database itself, readable by root only.

### The gateway follows the API

Updates brought a fault to light that was there before them. Nginx looks a name up once, when it starts. A container that is made anew, as the API is on every update, can come back with another address, and the gateway went on sending requests to the old one: every page answered with an error until the gateway was restarted. The gateway now asks Docker's name service again every few seconds and follows the API and the website wherever they come back.

## Diagnostics

**Settings → Diagnostics** is one page that says what is wrong with an installation, in words, with what to do about it. The same look is taken every five minutes in the background, and the owners get an email when a problem appears.

### What is looked at

| Part        | Looked at                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| Core        | The database and Redis answer; no migration was cut off; Redis will not drop jobs when its memory fills |
| Processing  | A worker and a scheduler are running; jobs are not failing, waiting for hours or stuck                  |
| Storage     | Every pool can be reached; its disk and its limit have room; so do the folders uploads and jobs work in |
| Backups     | The newest backup is fresh; the last one did not fail; the tools to make one are there                  |
| Delivery    | Edge servers are online; the tracker answers                                                            |
| Live        | A live process runs when a channel is switched on; no channel has failed                                |
| Connections | Email, Stripe and TMDB, where they are set up                                                           |
| Setup       | The site is reached over HTTPS                                                                          |

Each finding is one of four: **fine**, a **warning** (works, but look at it), a **problem** (something does not work, or will stop soon), or **not set up**. What is not set up is no fault and is counted with neither.

The findings are sentences, not codes: "No worker is running. Uploaded videos wait and are not made ready to watch." Where there is something to do, the page says what, and links to the page of the panel where it is done.

### How processes are known

An installation is several processes, possibly on several servers, and the one that answers the panel cannot see the others. So every process reports in every fifteen seconds: its roles, its server, its version, how long it has been running, and how much room its working folders have. One that is silent for a minute is taken to be gone. That is how the page knows that there is no worker, that two versions run side by side after a half-finished update, or that the disk a worker on another machine works on is nearly full.

Folders that share a disk are reported once. On a single server the pool, the uploads, the processing and the live channels are often on the same disk, and a full disk is one problem, not four.

### The mark in the header

When something is wrong, the header of the panel says so on every page: "2 problems" or "1 warning", linking to the diagnostics page. It shows what the last look found and stays away when all is well.

### Alerts

The owners who can sign in get an email when a problem appears, and one more when it is gone.

- **Only problems are sent,** not warnings.
- **A problem must be there for two looks in a row,** five minutes apart, before anyone is written to. A restart is not worth an email.
- **Each problem is written about once,** however long it lasts.
- Alerts are switched off on the diagnostics page. They need email to be set up, and the page says so when it is not.

### Newer versions

The page shows the installed version and whether a newer one exists. To know, the server asks GitHub for the newest commit of the project, at most every six hours, and compares it with the commit the installation was built from. The question carries nothing about the installation. `UPDATE_CHECK=off` in `.env` stops it. Installing the newer version stays a step on the server: `onyx update`.

The installer and `onyx update` write the commit into `.env` as `ONYX_COMMIT`. An installation made by hand does not know its commit unless it is set there, and the page then shows the version without comparing.

### Copy report

**Copy report** puts the whole page into the clipboard as text: versions, every finding with its figures, and the processes. It is made for bug reports and for whoever helps with an installation, and holds no password and no key.

### API

| Method and path                | Does                                                  |
| ------------------------------ | ----------------------------------------------------- |
| `GET /v1/diagnostics`          | Looks at everything now and answers with the findings |
| `GET /v1/diagnostics/summary`  | What the last look found, without looking again       |
| `PUT /v1/diagnostics/settings` | Switches the alerts by email on or off                |

Reading needs `settings:read`, changing `settings:write`.

### Limits

- The look is taken from inside the installation. It cannot tell that the site is unreachable from the internet, because then nothing it sends arrives either. An outside monitor that calls `/v1/health` covers that.
- The state of email is that of the process that answers: whether its last email was taken by the mail server.
- "A newer version is there" compares with the main branch of the project. An installation that follows another branch or a fork should set `UPDATE_CHECK_URL`, or switch the check off.

## Two-factor sign-in for admins

An admin can protect their account with a second step: after the password, the panel asks for a code from an authenticator app on their phone.

- **Any authenticator app works.** The codes are the standard time-based ones (TOTP, RFC 6238): six digits that change every 30 seconds. Google Authenticator, Microsoft Authenticator, Aegis, 1Password and the like all make them.
- **Setting it up** is under **My account**: the password, then a QR code to scan (or a key to type), then the first code from the app. Nothing changes at sign-in before that first code was accepted. Switching it on signs the admin out on their other devices.
- **Ten recovery codes** are shown once at the end. Each signs the admin in a single time without the app, for a phone that is lost or broken. They can be copied or downloaded, and replaced by ten new ones at any time. The panel warns when three or fewer are left, and after a sign-in that used one.
- **At sign-in the code is asked for only after the right password,** so the form tells a stranger nothing about an account. A code counts once: seen over a shoulder, it is worth nothing. A wrong code counts like a wrong password, five of them lock sign-in for a quarter of an hour.
- **Switching it off, and making new recovery codes, need the password and a code.** A session left open on a desk is not enough.
- **The secret is stored encrypted** with `MASTER_KEY`, and recovery codes as hashes only.
- **`ADMIN_TWO_FACTOR=required`** asks every admin for it. An admin without it can still sign in, and gets one screen: setting it up. The API refuses everything else for them with `403` and the code `two_factor_setup_required`. It can then not be switched off. API keys are not affected: they are not people at a keyboard.
- **The Admins page shows who has it on.** An admin who may manage admins can take it off a colleague who lost both phone and codes: the colleague is signed out, signs in with the password alone, and sets it up again. Only an owner can do this for an owner, nobody can do it for themselves, and it is written to the audit log. Make sure it really is the colleague who asks.

### Locked out with nobody to ask

The only owner, without the phone and without recovery codes, gets back in from the command line of the server:

```sh
docker compose run --rm api node dist/cli/admin.js list
docker compose run --rm api node dist/cli/admin.js two-factor-off owner@example.com
```

The tool works on the database directly and needs only `DATABASE_URL`, not a running application. It takes two-factor sign-in off the one admin, ends their sessions and leaves a line in the audit log. Whoever can run it can already read and change the database, so it opens nothing that was closed.

Signing in at the API directly: `POST /auth/login` takes `code` beside `email` and `password`. Without it, an account with two-factor sign-in answers `401` with the code `two_factor_required`; a wrong one answers `401` with `two_factor_invalid`.

## Branding

**Settings > Branding** in the panel is where the site gets its own face. Nothing here needs a restart or a new build: the website shows a change within about a minute.

- **Name and a sentence about the site.** The name is in the header, the browser tab and link previews, signs every email, and is what an authenticator app shows beside an admin's sign-in code. Left empty, it is the `SITE_NAME` of the installation.
- **Logo.** A picture in place of the built-in mark, in the header and the footer. It can stand for the name or sit next to it. Wide, on a transparent background and light enough for a black page works best.
- **Icon.** A square PNG of at least 64 pixels, better 512, for the browser tab and home screens.
- **Colour.** The website has one colour: it marks what can be played, links, progress and focus. Choose one of eight ready-made colours or type your own.
- **Footer.** A line of your own and up to eight links: the imprint, the privacy notice, a contact address. A link leads to a page of the site (`/imprint`), to another site (`https://…`) or to an email address (`mailto:…`).

The page shows a sketch of the site beside the form, with what is typed, before it is saved.

### The colour has to be readable

The website is black. Its accent is used two ways: as text on the black page, and as buttons with black text on them. Both are the same pair of colours, so one number decides both: the accent needs a contrast of at least 4.5 to 1 against black, which is what the accessibility guidelines ask of text. A darker colour is refused, and the panel offers the nearest lighter shade of the same colour that passes, so a dark brand colour keeps its hue.

### What it does not do

- It does not change the layout, the typeface or the black background. The look of the website is a design, not a theme; the accent, the logo and the name are the parts that are yours.
- The footer links lead to pages, they do not make them. An imprint or privacy page is written elsewhere and linked here.
- The admin panel keeps its own look.
- The line "Runs on Spark Onyx Stream" with the link to the source stays. The licence asks for the source to be offered to the people who use the site.

### API

| Method and path     | Purpose                                                                              |
| ------------------- | ------------------------------------------------------------------------------------ |
| `GET /catalog/site` | Public. The name, sentence, logo, icon, accent and footer, as the website reads them |
| `GET /branding`     | What is set, the pictures, and what shows where a setting is empty                   |
| `PUT /branding`     | Set all of it. `422` with `code: accent_too_dark` names a `suggestion`               |
| `DELETE /branding`  | Back to how the site ships                                                           |

Reading needs `settings:read`, changing `settings:write`. A picture the branding shows cannot be deleted from under it.

## Webhooks

A webhook tells another system when something happens here: a newsletter tool learns about a new viewer, a chat channel hears that a title went live, an accounting script gets every payment. Each event is sent as a `POST` request with a JSON body to an address you enter under **Settings > Webhooks**. An installation can have up to 20.

### Events

| Event                  | When                                                                     |
| ---------------------- | ------------------------------------------------------------------------ |
| `title.published`      | A movie or series became visible to viewers                              |
| `title.unpublished`    | A published title went back to draft or was archived                     |
| `title.updated`        | Anything the history of a title follows changed. Says which parts        |
| `title.deleted`        | A title was removed for good                                             |
| `asset.ready`          | Processing of an uploaded video finished                                 |
| `asset.failed`         | Processing of an uploaded video failed for good                          |
| `viewer.created`       | A viewer account was made, by signing up or by an admin                  |
| `subscription.started` | A viewer got a subscription, paid online or granted by an admin          |
| `subscription.ended`   | A subscription was canceled with immediate effect or ran out             |
| `purchase.completed`   | A viewer rented or bought a single title, or was given one by an admin   |
| `payment.received`     | Money came in, for a subscription or a title, online or recorded by hand |
| `backup.completed`     | A backup of the database was made                                        |
| `backup.failed`        | A backup of the database failed                                          |
| `playback.degraded`    | A playback quality figure went above its poor mark in the last hour      |
| `playback.recovered`   | A figure that was reported as poor is no longer above its mark           |

A webhook listens to the events you choose, or to everything, which includes events that later versions add. The panel shows an example of each event while you choose.

### What a request looks like

```json
{
  "id": "0193a5d3-1f20-7a55-8c1b-6d2e9f0a4b17",
  "event": "title.published",
  "createdAt": "2026-01-15T09:30:00.000Z",
  "data": {
    "title": {
      "id": "0193a5d2-7c1e-7b3a-9f4e-2b6c8d1e5a70",
      "type": "MOVIE",
      "name": "Harbour Lights",
      "slug": "harbour-lights",
      "status": "PUBLISHED"
    }
  }
}
```

| Header             | Meaning                                                                   |
| ------------------ | ------------------------------------------------------------------------- |
| `X-Onyx-Event`     | The name of the event                                                     |
| `X-Onyx-Delivery`  | The id of the delivery, the same as `id` in the body and on every retry   |
| `X-Onyx-Timestamp` | When this request was sent, in seconds since 1970                         |
| `X-Onyx-Signature` | `v1=` and the HMAC-SHA256 of `<timestamp>.<body>` with the signing secret |

The body holds ids and the few facts most receivers need. For more, the receiver asks the API with an API key.

### Checking the signature

A webhook gets a signing secret when it is made, starting with `whsec_`. It is shown once. The receiver uses it to tell that a request is from this installation and was not changed on the way:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody: the body exactly as it arrived, before JSON.parse.
export function isFromOnyx(rawBody, headers, secret) {
  const timestamp = headers['x-onyx-timestamp'] ?? '';
  const signature = headers['x-onyx-signature'] ?? '';
  // Refuse old requests, so a recorded one cannot be sent again later.
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    return false;
  }
  const expected =
    'v1=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

The Setup tab of a webhook has the same for Python and PHP. Two things go wrong most often: the body was parsed and written out again before the check, which changes it, and the comparison is made on the header without its `v1=`.

A lost secret is replaced from the menu of the webhook. The old one stops working at once.

### Retries and switching off

Any answer with a status from 200 to 299 within 10 seconds counts as delivered. Anything else is tried again after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 12 hours: seven tries over about 21 hours, then the delivery is given up as failed. Redirects are not followed.

- **A retry carries the same delivery id.** A receiver that remembers the ids it has handled can skip repeats, which happen when its answer was lost on the way back.
- **Order is kept per webhook where it can be,** but a retry arrives after newer events. Use `createdAt` when the order matters.
- **After three days in which nothing got through, the webhook is switched off** and what still waited is given up. The panel says so on the webhook, and it is switched on again there.
- **While a webhook is off, events are not kept for it.** It does not catch up later.

### In the panel

The list shows each webhook with how it is doing, how much was sent in the last 24 hours and what share got through. A webhook opens to its deliveries: a chart of the last day, and every request with what the address answered, how long it took and how often it was tried. A delivery opens to the exact body that was sent and the start of the answer, and **Send again** queues the same content as a new delivery. **Send a test** sends a `webhook.test` event at once and shows the answer; it is tried once and does not count towards the health of the webhook. Deliveries are kept for 30 days.

### Addresses inside your own network

By default a webhook may go anywhere the server can reach, including `localhost` and private addresses, because a script on the same machine is a common receiver. An installation whose admins should not be able to make the server call into its own network sets `WEBHOOK_TARGETS=public`: private and local addresses are then refused, when a webhook is saved and again at every request, after the name is looked up. The address range of cloud metadata services (`169.254.0.0/16`) is refused either way.

In the Docker installation `localhost` means the API container, not the server it runs on. A receiver that runs beside the installation is reached by the server's own name or address.

### API

| Method and path                                         | Purpose                                                        |
| ------------------------------------------------------- | -------------------------------------------------------------- |
| `GET /webhooks`                                         | Every webhook with its health and the counts of the last day   |
| `GET /webhooks/reference`                               | The events with an example each, and the retry schedule        |
| `POST /webhooks`                                        | Make one. The answer holds the signing secret, once            |
| `GET` `PATCH` `DELETE /webhooks/{id}`                   | Read, change (also on and off) and delete one                  |
| `POST /webhooks/{id}/secret`                            | Replace the signing secret. The answer holds the new one, once |
| `POST /webhooks/{id}/test`                              | Send a test now and get what the address answered              |
| `GET /webhooks/{id}/activity`                           | Deliveries of the last 24 hours, hour by hour                  |
| `GET /webhooks/{id}/deliveries`                         | The deliveries, newest first. Filters: `status`, `event`       |
| `GET /webhooks/{id}/deliveries/{deliveryId}`            | One delivery with the body sent and the answer                 |
| `POST /webhooks/{id}/deliveries/{deliveryId}/redeliver` | Send the same content again as a new delivery                  |

Reading needs `settings:read`, changing `settings:write`. Making a webhook and replacing its secret need a signed-in admin: an API key cannot do either, so a leaked key cannot point events at an address of its own.

### Limits

- Requests are made by processes with the scheduler role, which look for work every two seconds. An event reaches its receiver a few seconds after it happened, not at the same instant.
- An event that happens while the database cannot be written to is not announced. Webhooks are for keeping other systems informed, not a ledger: a system that must not miss anything also asks the API now and then.
- Changes that Stripe reports are announced when Stripe's own webhook arrives here.
- There are no events for live channels, coupons or admins yet.

## What phase 6 leaves for later

- Published images and releases, which would turn the build step of an installation and of an update into a download.
- Backups of video files.
- Alerts through other channels than email.
