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
   - `EMBER_LAUNCH_DOMAIN` = your launchpad domain, for example `toml.emberlaunchpad.workers.dev` (no `https://`, no path). Each new issuer account gets this domain in its on-ledger `Domain` field before its master key is disabled.
   - `EMBER_TOML_SYNC_KEY` = the same random key used by the TOML Worker. Use 32 or more random characters.

### Verified domain and TOML Worker (Cloudflare, free)

The launchpad domain serves `https://<domain>/.well-known/xrp-ledger.toml` and the Ember logo from a Cloudflare Worker. The Worker needs no card and no custom domain. It gives the address `toml.emberlaunchpad.workers.dev`.

1. Make a Cloudflare account and an API token with the **Edit Cloudflare Workers** template. Save it as `CLOUDFLARE_API_TOKEN` in Freebuff project secrets.
2. Make a random sync key with 32 or more characters. Save it as `EMBER_TOML_SYNC_KEY` in Freebuff project secrets and in the host environment.
3. Deploy the Worker from this repo:
   `CLOUDFLARE_API_TOKEN=... EMBER_TOML_SYNC_KEY=... node scripts/deploy-toml-worker.mjs`
4. Set `EMBER_LAUNCH_DOMAIN=toml.emberlaunchpad.workers.dev` in the host environment and redeploy the bot.

When the bot starts, it sends all stored tokens to the Worker. Each new launch and each metadata edit also sends the token. Every 2 minutes the bot checks the Worker list and sends any token that is missing, so a failed startup sync repairs itself without a restart. The start log shows `[registry] TOML sync is on for ...` when the sync is active, and `[registry] TOML sync is off ...` when `EMBER_LAUNCH_DOMAIN` or `EMBER_TOML_SYNC_KEY` is missing. The TOML file lists every issuer under `[[ISSUERS]]` with the name "Ember Launchpad" and the Ember logo, and each token under `[[TOKENS]]` with its own name, ticker, description, links and logo.
6. Choose the **Free** plan and deploy.
7. Open the live console. You should see: `Ember bot @Emberlaunchbot is running (long polling).`

The database defaults to `/data/ember.sqlite` when `/data` exists. Keep `EMBER_SECRET_KEY` safe and never change it after wallets exist.

## Free website and API host: Railway

Railway Free hosts the website and the API as one service. The API server serves the built website files too, so `/api` works on the same address. The repo has `railway.json`, `nixpacks.toml` and `.nvmrc`. `.railwayignore` keeps the bot `Dockerfile` out of the upload, because Railway rejects its `VOLUME` line.

The deploy was done from this folder with the Railway CLI (`railway up`). To send a new version, run `railway up --ci` from the repo folder again (the folder is linked to the `ember-website` service).

1. Make an account at https://railway.com. A new account starts on a 30-day Trial. When the Trial ends, open https://railway.com/workspace/plans and click **Downgrade to Free** (no card). Free allows 1 project with up to 3 services, $5 of use each month, and services sleep when idle.
2. The Free plan allows only one project. The `ember-website` service is in the existing project `victorious-perception` next to the old `EVMvolumebot` service.
3. The service uses the Railpack builder. Railpack reads `package.json`, not `nixpacks.toml`, so set the start command in the service settings: **Settings → Deploy → Custom Start Command** = `npm run start:api`. Also set the health check path to `/api/health`. Without this, Railway runs `npm start` (the Telegram bot) and the site does not answer.
4. Add a volume so the SQLite data survives restarts: **Settings → Volumes → Add Volume**, mount path `/data`. The server uses `/data/ember.sqlite` automatically when `/data` exists. To set it yourself, add the variable `EMBER_DB_PATH` = `/data/ember.sqlite`.
5. Set the variable `EMBER_BOT_NETWORK` = `mainnet` or `testnet` (default is `testnet`). Set `PORT` = `8080` and point the domain target port to `8080`.
6. Health check path is `/api/health`.

The volume starts empty. Tokens, earnings and presales show on the website only after the bot writes them to the same database. To share data with the bot, run the bot on the same volume or copy the SQLite file into `/data`.

### Ember Farm on the website

The website serves the farm page at `/farm`. It uses the same API server for `/api/farm/*`, and the API process runs the reward sync worker. No extra service is needed.

Set these variables on the website service before the season starts:

- `EMBER_FARM_REWARD_SEED` = secret of the Mainnet reward wallet. It accepts a family seed, a 12 to 24 word seed phrase, or a private key (Ed25519 `ED` + 64 hex, or secp256k1 64 hex / `00` + 64 hex). It must hold EMBER for claims and XRP for network fees. Without it, farmers keep earning and claims stay paused.
- `EMBER_FARM_REWARD_BUDGET` = Season 1 reward budget in EMBER. Default is `500000`. This is used only when the season is first created. If the season has no registered farmers yet, the budget is updated to the configured value on the next restart.
- `EMBER_FARM_DURATION_DAYS` = Season 1 length in days. Default is `14`. This is used only when the season is first created. If the season has no registered farmers yet, the end date is updated to start date plus this length on the next restart.

The API creates Season 1 when it first runs. Set the budget and length before the first start if you want values other than the defaults. Keep the `/data` volume, because reward accounts and claims are stored in SQLite.

## Move data from another machine (optional)

Stop the bot, then copy the SQLite file into the volume.
On the old machine, set `EMBER_SECRET_KEY` from `server/data/secret.key` if it was used.
