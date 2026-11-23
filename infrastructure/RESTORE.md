# Restoring ReceptionAI from backup (bare new server)

Last tested: 23 Nov 2026. The 22 Nov dump was restored in 1.2 s into a scratch database on the live server (PostgreSQL 14.24);
all 39 tables matched row for row. Repeat this test every month (restore the newest dump into a scratch database,
compare row counts, drop the scratch database) and write the new date here.

Names used below come from `infrastructure/setup.sh`: database `bookingplatform`, app role `receptionai`.
Never paste passwords or keys into this file.

## What exists
- Nightly dump: `bookingplatform_YYYY-MM-DD.dump` (pg_dump custom format), made at 21:00 UTC by `receptionai-backup.sh`.
- Local copies: `/var/backups/receptionai` on the old server (gone if the server is gone).
- Offsite copy: Google Cloud Storage bucket `receptionai-db-backups-prod` (one object per night, never deleted by the script).
- A backup is at most about 24 hours old: bookings and messages made after the last 21:00 UTC dump are lost.

## 1. Get the newest dump from the bucket
Use a Google account that can read the bucket (the old VM's service account no longer exists).
```bash
gcloud auth login
gcloud storage ls gs://receptionai-db-backups-prod/ | tail -3
gcloud storage cp gs://receptionai-db-backups-prod/bookingplatform_YYYY-MM-DD.dump /tmp/restore.dump
```
Check that the download is whole. These two values must be identical:
```bash
gcloud storage objects describe gs://receptionai-db-backups-prod/bookingplatform_YYYY-MM-DD.dump --format='value(size,md5_hash)'
stat -c %s /tmp/restore.dump; openssl md5 -binary /tmp/restore.dump | base64
```

## 2. Install PostgreSQL with the extension the schema needs
The schema uses the `pgcrypto` extension, which comes in `postgresql-contrib`. Use PostgreSQL 14 or newer
(the dump was made with 14; a dump cannot be restored into an older major version).
```bash
sudo apt install postgresql postgresql-contrib
sudo -u postgres psql -c "SELECT version();"
```

## 3. Create the database and the app role
```bash
sudo -u postgres createdb bookingplatform
sudo -u postgres psql -c "CREATE ROLE receptionai LOGIN PASSWORD '<the app database password from the password manager>';"
```
The same password goes into `DATABASE_URL` in the backend `.env` (step 7).

## 4. Restore the dump
Read the dump through `cat` so the postgres user does not need access to the file:
```bash
sudo cat /tmp/restore.dump | sudo -u postgres pg_restore --no-owner --no-privileges -d bookingplatform
```
Any message other than "could not change directory" needs a look before going on. Quick check: `sudo -u postgres pg_restore --list /tmp/restore.dump | head`.

## 5. Re-apply the app user's permissions (`setup.sh` steps 3 and 4)
`--no-privileges` drops all grants, so without this the app cannot read its own tables.
```bash
sudo -u postgres psql -d bookingplatform -c "GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO receptionai; GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO receptionai;"
sudo -u postgres psql -d bookingplatform -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO receptionai; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO receptionai;"
```
If the code in git is newer than the dump, compare the table `migrations_log` with the migration files and apply the newer ones
the way `setup.sh` step 2 does (it ignores "already exists" messages). Check how the migrations are recorded before relying on this.

## 6. Check the data
Counts of the main tables (compare with the old numbers if you still have them; the 22 Nov dump had tenants 5, staff 13,
patients 69, customers 62, bookings 146, conversations 21, messages 776):
```bash
sudo -u postgres psql -d bookingplatform -c "SELECT (SELECT count(*) FROM tenants) tenants, (SELECT count(*) FROM staff) staff, (SELECT count(*) FROM patients) patients, (SELECT count(*) FROM customers) customers, (SELECT count(*) FROM bookings) bookings, (SELECT count(*) FROM conversations) conversations, (SELECT count(*) FROM messages) messages;"
sudo -u postgres psql -d bookingplatform -c "SELECT max(created_at) FROM bookings;" -c "SELECT max(created_at) FROM messages;"
```
The newest dates should match the last activity before the dump time.

## 7. Point the app at it and restart
1. Put the secrets back in `~/receptionai/backend/.env` (from the password manager) and set `DATABASE_URL` to the new database and role.
2. `pm2 restart receptionai-backend`
3. `curl http://127.0.0.1:3001/health` must answer 200 with `"database":"connected"`.
4. Log in on the website and open Bookings and Conversations.

## 8. Put the backup job back
`sudo install -o root -g root -m 750 infrastructure/receptionai-backup.sh /usr/local/sbin/receptionai-backup.sh`, add the cron line from
the backup notes (21:00 UTC), recreate `/root/.receptionai-healthcheck-url`, and run the script once with `--dry-run`.

## Final checklist
- [ ] Dump downloaded and its size and MD5 match the bucket
- [ ] PostgreSQL 14+ with `postgresql-contrib` installed
- [ ] Row counts and newest dates look right
- [ ] Grants re-applied (step 5)
- [ ] `/health` answers 200, `database: connected`
- [ ] Login works, bookings and conversations show
- [ ] WhatsApp webhook, nginx and DNS point at the new server (see below)
- [ ] Backup cron and healthcheck ping restored

## Not covered by the database backup
- **`.env` secrets**: not in any backup; the owner keeps a copy in his password manager.
- **nginx config**: live file `/etc/nginx/sites-enabled/receptionai` (a link to `/etc/nginx/sites-available/receptionai`). Keep a copy outside the server.
- **Cloudflare and TLS settings**: DNS records, proxy and certificate settings live in Cloudflare and on the server; not backed up here.
- **pm2 setup**: process name `receptionai-backend`, run from `~/receptionai/backend`; recreate with pm2 and `pm2 save`. Code comes from git (`develop`).
- **Frontend**: rebuilt from git and copied to `/var/www/booking-platform/frontend`.
- **Redis** (local, port 6379, localhost only): from the code it holds chat and booking session state, caches, duplicate-message keys and daily send counters. Staff logins are in the database table `auth_sessions`, which is restored. I did not check whether Redis writes to disk. After a restore patients in the middle of a booking chat simply start again.
- **Poster bucket `receptionai-posters-prod`**: the poster images are stored there and the database only points to them. Its backup status was not checked.
- **Meta/WhatsApp, Google Cloud and Resend accounts**: access and settings are in those services, not in this backup.
