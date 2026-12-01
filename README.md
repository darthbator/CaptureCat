<div align="center">
<img src="docs/CaptureCatExample.png" width = 1200 alt="Mantle debug view">
</div>

## 1. Prepare the server

- A Linux machine with **Docker Engine** and the **Compose plugin** (`docker compose version` should work).
- **DNS:** point your domain's `A`/`AAAA` record at the server.
- **Firewall/router:** open these ports:
  - `80` and `443`: HTTPS (`80` is needed to get the certificate)
  - `1935`: RTMP from OBS
  - *Optional:* `8890/udp` (SRT) and `8889` + `8189/udp` (WHIP)
- **Video storage:** pick a folder on a disk with enough space; all video lives there (see `MEDIA_DIR` below). The containers run as uid 1000, so give the folder to that user:
  ```bash
  sudo mkdir -p /srv/capturecat/media
  sudo chown 1000:1000 /srv/capturecat/media
  ```
  The database and HTTPS certificates stay in Docker volumes under `/var/lib/docker` (they're small).

## 2. Get the code and configure it

```bash
git clone https://github.com/darthbator/CaptureCat.git
cd CaptureCat
cp infra/.env.example infra/.env
```

Edit `infra/.env`:

```ini
DOMAIN=capturecat.example.com
MEDIA_DIR=/srv/capturecat/media            # where videos are stored on the host
POSTGRES_PASSWORD=<openssl rand -base64 36>
BETTER_AUTH_SECRET=<openssl rand -base64 36>
MEDIAMTX_SECRET=<openssl rand -hex 24>     # hex: it goes into a URL
GOOGLE_CLIENT_ID=...                       # at least one OAuth provider,
GOOGLE_CLIENT_SECRET=...                   # with callback https://<domain>/api/auth/callback/google
```

> **Note:** Production has no dev login, so you need at least one OAuth provider to sign in at all.

## 3. Build and start

Run from the repo root:

```bash
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d --build
```

The first build takes a few minutes. It installs dependencies, builds the web app and installs ffmpeg.

Then check that everything is running:

```bash
docker compose -f infra/docker-compose.yml --env-file infra/.env ps
docker compose -f infra/docker-compose.yml --env-file infra/.env logs -f api worker mediamtx caddy
curl https://<domain>/api/health        # → {"ok":true}
```

Caddy gets the HTTPS certificate automatically on first start. Database migrations run when the API starts.

## 4. Make yourself admin

Sign in once through the site, then run:

```bash
docker compose -f infra/docker-compose.yml --env-file infra/.env exec postgres \
  psql -U capturecat capturecat -c "update \"user\" set role='admin' where email='you@example.com';"
```

## 5. Stream

1. In the app, open **Go live** and generate a stream key.
2. In OBS, set:
   - **Server:** `rtmp://<domain>:1935/live`
   - **Stream key:** the key shown on that page

## Moving video storage later

Docker never changes an existing volume's settings, so changing `MEDIA_DIR` after the first start takes a few steps:

```bash
docker compose -f infra/docker-compose.yml --env-file infra/.env down
sudo mkdir -p /new/path && sudo chown 1000:1000 /new/path
sudo cp -a /old/path/. /new/path/                  # keep ownership
# set MEDIA_DIR=/new/path in infra/.env, then:
docker volume rm capturecat_media
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d
```
