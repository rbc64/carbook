# CarBook

Telegram Mini App for drivers and car owners. The driver logs every payment to the owner (daily sales or other requests), car expenses and Bolt earnings. Weekly and monthly targets show whether they were made.

- **App:** `index.html`, hosted on GitHub Pages at https://rbc64.github.io/carbook/
- **Server:** `worker/`, a Cloudflare Worker with a D1 database. It stores the shared record, links the driver and the owner, messages the owner on every payment (with Received / Not received buttons) and sends the driver an 8pm reminder if the day's payment isn't logged.

With `API` empty in `index.html`, the app saves to the user's own Telegram account only (no sharing).

## Going live on Cloudflare (one time)

1. **Create the database:** Cloudflare dashboard → Storage & Databases → D1 → Create → name it `carbook`. Copy its **Database ID** into `worker/wrangler.toml`.
2. **Create the Worker from this repo:** Workers & Pages → Create → Import a repository → `rbc64/carbook`, root directory `worker`. Deploy.
3. **Add two secrets:** Worker → Settings → Variables and Secrets:
   - `BOT_TOKEN`: the token BotFather gave for @CarBookGHBot
   - `WEBHOOK_SECRET`: any long random word you make up
4. **Connect the bot:** open `https://<your-worker>.workers.dev/setup?key=<WEBHOOK_SECRET>` once. It should say "CarBook is connected to Telegram".
5. **Point the app at the server:** set `const API='https://<your-worker>.workers.dev';` in `index.html` and push.

## How people use it

The first person to open the bot picks **I'm the driver** or **I'm the owner**, then taps **Invite** in Settings and sends the link to the other person. When the other person opens the link in Telegram, they join in the other role. Each CarBook is private to its driver and owner, and anyone can start their own.
