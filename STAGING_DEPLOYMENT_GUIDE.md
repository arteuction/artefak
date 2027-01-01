# ARTeuCtion: a NestJS installation, for trying out and for staging

The website, the API, the database, files and mail, without PHP. CI starts exactly this for every pull request (job "A new installation without Laravel") and uses it from outside. Nothing here touches the Laravel site or its data.

## 1. On one computer

Needed: Docker with Compose v2.24 or newer. For the check also Node.js 22.

```bash
docker compose -f docker-compose.nestjs.yml up -d --build --wait website
```

| Address | What |
|---|---|
| http://localhost:8080 | The website. `/api` and `/socket.io` go to the API. |
| http://localhost:8080/api/docs | The description of the API |
| http://localhost:8025 | Every message that the platform would send. Nothing leaves the computer. |

The first admin registers on the website. Then:

```bash
docker compose -f docker-compose.nestjs.yml exec api node dist/commands/first-admin.js somebody@example.com
```

This works only as long as there is no admin. Later, admins change roles under `/admin`.

To check everything from outside (it leaves an account and a draft behind, and it needs an installation without an admin):

```bash
node apps/api/scripts/check-installation.mjs
```

Stop it with `docker compose -f docker-compose.nestjs.yml down`. The data stays. Adding `--volumes` deletes the database, the files and the secrets of this installation.

### A backup

```bash
deploy/nestjs/backup.sh save ../backups/2027-01-31
deploy/nestjs/backup.sh restore ../backups/2027-01-31
deploy/nestjs/backup.sh start-jobs
```

`save` writes the database and the files while everything runs. It does not stop anything. `restore` checks the backup, puts it into an empty installation (or with `--replace` in the place of this one) and makes the tables that are newer than the backup. A backup has everything about people and payments: keep it on another computer, where only you can read it. The secrets of the installation are not in it, so after a restore on a new computer everybody has to sign in again.

**After a restore the background jobs are off.** What happened after the backup is not in the database: a lot could close with old bids, and somebody could buy a work that is paid already. `restore` therefore asks Stripe what happened, opens the website only when that went well, and says what to look at. When it says that something failed, put that right and use `backup.sh catch-up`. Use `start-jobs` when you have read everything. Until then the jobs stay off, also after a new start of the computer. Section Q of `docs/ai/REMAINING_LARAVEL_DEPENDENCIES.md` says what is done and what nobody can bring back.

### Payments

Everything works without Stripe except payments. For payments, add the **test** keys to the file `.env` next to `docker-compose.nestjs.yml`. Git ignores that file. The names begin with `TEST_`, so the keys of Laravel in the same file are never used here.

```
TEST_STRIPE_SECRET_KEY=sk_test_...
TEST_STRIPE_PUBLISHABLE_KEY=pk_test_...
TEST_STRIPE_WEBHOOK_SECRET=whsec_...
```

The last one comes from this command:

```bash
docker compose -f docker-compose.nestjs.yml --profile stripe run --rm stripe listen --print-secret
```

Then start again, with the service that passes the events on:

```bash
docker compose -f docker-compose.nestjs.yml --profile stripe up -d --build
```

The publishable key becomes a part of the website when it is built, so `--build` is needed after a change.

## 2. On a server

`docker-compose.nestjs.yml` has public passwords and listens on `127.0.0.1` only. A server uses the same three images with its own settings:

| Image | Built with | Settings |
|---|---|---|
| Tables | `docker build --target migrate apps/api` | `DATABASE_URL`. Runs once before every new version of the API, then ends. It also loads the places of Bulgaria into a database that has none. |
| API | `docker build apps/api` | `apps/api/.env.staging.example` |
| Website | `docker build resources/frontend` with the arguments `VITE_STRIPE_KEY` and `VITE_STORAGE_URL` | `SITE_ADDRESS` (with a name, Caddy gets the certificate by itself; then `/data` needs a volume that stays) and `API_ADDRESS` |

A server for trying out needs `SEARCH_INDEXING=false` at the API: its `robots.txt` then keeps search engines away. `APP_URL` has to be the address of the website, because the list of pages and shared links use it.

1. **Database:** MariaDB 11, empty. The first image creates the tables. For a database that Laravel has made, `node dist/commands/check-data.js` in the image of the API says what has to be done first. It cannot change anything, so it may also look at a live database. See Section O of `docs/ai/REMAINING_LARAVEL_DEPENDENCIES.md`.
2. **Files:** a bucket of an S3 storage. `node dist/commands/prepare-storage.js` in the image of the API gives it the settings from `S3_SECURITY_VALIDATION.md`. It keeps settings that exist already. A bucket of Amazon that you made yourself refuses the public policy until "Block public access" allows public policies: see `S3_SECURITY_VALIDATION.md`.
3. **`TRUST_PROXY`:** the address of the website container. Without it all visitors share one limit for requests.
4. **Stripe:** a webhook to `/api/v1/stripe/webhook`. Its secret goes into `STRIPE_WEBHOOK_SECRET`. A staging server uses test keys.
5. **Only one of the two applications does the timed work** on the same database. `SCHEDULER_ENABLED=false` turns it off in the API.
6. **Backups:** of the database and of the bucket, every day, on another computer. `deploy/nestjs/backup.sh` is only for `docker-compose.nestjs.yml`. With any other backup: keep the website closed and start the API with `SCHEDULER_ENABLED=false`, run `node dist/commands/after-restore.js` in its image, and read what it says. Open the website when it ended without an error, and turn the timed work on last.

## 3. Back

The API keeps no data of its own. The website keeps only its certificate, in `/data`. Do not lose it: the certificate authority gives out only a few for the same name each week. The previous version starts again with the previous images. Migrations only add tables and columns, so the previous version still works with them. `ROLLBACK_AND_RECOVERY_PLAN.md` describes the rest.

## 4. Tests on a real database

They run only on a database named `arteuction_test`:

```bash
cd apps/api
export DATABASE_URL=mysql://arteuction_test:arteuction_test@127.0.0.1:3306/arteuction_test
npx prisma migrate deploy
NODE_OPTIONS=--experimental-vm-modules npx jest --no-coverage
```
