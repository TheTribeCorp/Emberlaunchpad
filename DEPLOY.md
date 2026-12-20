# Run Ember bot always online on a VPS

The bot uses long polling. It needs no open ports and no domain name.
It needs a server that stays on and a Docker volume for its SQLite data.

## 1. Get a server

Use any small Linux VPS (Ubuntu or Debian) that stays on all the time.

## 2. Install Docker

```sh
curl -fsSL https://get.docker.com | sh
```

## 3. Get the code

```sh
git clone --single-branch https://github.com/TheTribeCorp/Emberlaunchpad.git ember
cd ember
```

## 4. Make the env file

```sh
cat > .env <<'EOF'
TELEGRAM_BOT_TOKEN=PASTE_YOUR_BOT_TOKEN_HERE
EMBER_SECRET_KEY=PASTE_A_RANDOM_64_HEX_KEY_HERE
EMBER_BOT_NETWORK=testnet
EOF
chmod 600 .env
```

Make the random key with `openssl rand -hex 32` and paste the result.
Keep `EMBER_SECRET_KEY` safe and never change it after wallets exist. It encrypts
the sniper wallet keys and old key copies. Losing it loses those wallets.
Set `EMBER_BOT_NETWORK=mainnet` if new users must start on Mainnet.

## 5. Start the bot

```sh
docker compose up -d --build
docker compose logs -f
```

You should see: `Ember bot @Emberlaunchbot is running (long polling).`

## 6. Keep it running

`restart: unless-stopped` starts the bot again after a crash or a server reboot.
Data is kept in the `ember-data` Docker volume.

- Stop: `docker compose down`
- Update code: `git pull && docker compose up -d --build`
- Backup data: `docker run --rm -v ember_ember-data:/data -v "$PWD":/backup alpine tar czf /backup/ember-data.tgz -C /data .`

## Free VPS tips

- Free servers can run this bot. Examples: Oracle Cloud Always Free, Google Cloud free tier.
- 1 CPU, 1 GB RAM and 1 GB free disk are enough.
- The `node:24-bookworm-slim` image works on amd64 and arm64 servers.
- Open no ports. The bot only makes outgoing connections.
- Run one bot copy for each `TELEGRAM_BOT_TOKEN`. Stop the old copy before you start a new one, or Telegram sends updates to both.

## Free host with no card: FadeHost

FadeHost gives one free bot with no credit card: 256 MB RAM, 0.25 CPU, 3 GB disk in `/data`, always on.
It runs long polling, so the bot needs no port or web address.

1. Make an account at https://laplace.fadehost.com/register and verify your email.
2. Choose **Host something → Telegram bot → Your own repository**.
3. Set the repository to `https://github.com/TheTribeCorp/Emberlaunchpad`.
4. Set the start command to `node server/bot.mjs`, and the build command to `npm ci --omit=dev`.
5. Add these environment variables:
   - `TELEGRAM_BOT_TOKEN` = your token from @BotFather
   - `EMBER_SECRET_KEY` = 64 random hex characters from `openssl rand -hex 32`
   - `EMBER_BOT_NETWORK` = `testnet` or `mainnet`
   - `EMBER_DB_PATH` = `/data/ember.sqlite`
   - `EMBER_LAUNCH_DOMAIN` = your launchpad domain, for example `emberlaunchpad.com` (no `https://`, no path). Each new issuer account gets this domain in its on-ledger `Domain` field before its master key is disabled.
6. Choose the **Free** plan and deploy.
7. Open the live console. You should see: `Ember bot @Emberlaunchbot is running (long polling).`

The database defaults to `/data/ember.sqlite` when `/data` exists. Keep `EMBER_SECRET_KEY` safe and never change it after wallets exist.

## Move data from another machine (optional)

Stop the bot, then copy the SQLite file into the volume.
On the old machine, set `EMBER_SECRET_KEY` from `server/data/secret.key` if it was used.
