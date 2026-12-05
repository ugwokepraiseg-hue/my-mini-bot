# VoxTrading Bot

A **chat-only** Telegram bot. There is no Mini App and no web dashboard — every
screen arrives as a normal Telegram message with its own buttons attached directly
underneath that reply.

## How it behaves

- **One reply per press.** Each press produces a single message; the buttons for
  that step are attached to it (`inline_keyboard`), so nothing scrolls away and no
  second bubble arrives.
- **Everything works in the chat.** Home, Balance, Tasks, Invite, Connect Wallet,
  Withdraw, Profile, Support and the admin panel are all answered by the bot itself.
  No button opens a website or a web view.
- **Admin** (`ADMIN_TELEGRAM_ID`, default `8463629333`) receives every message sent
  to the bot plus a dashboard with users, tasks, referrals, rewards, support
  messages and pending withdrawals.

## Wallet and withdrawals

Only a **public wallet address** is ever collected. Payouts need a destination, and
a public address can only receive funds.

- The bot detects the network from the address (TRON, Ethereum, BNB Chain, Polygon,
  Arbitrum, Base, Optimism, Avalanche, TON, Solana, Bitcoin) and rejects an address
  that matches no supported chain.
- A private key or recovery phrase is refused, never stored, and never forwarded —
  the admin is warned instead.
- Withdrawing with no wallet connected walks through the import-wallet step first,
  then asks for the amount (`MIN_WITHDRAWAL`, default 1,000 ACTIVE).

## Running it

```bash
npm install
BOT_TOKEN=123456:ABC npm start     # long-polls Telegram, listens on $PORT
npm test                           # chat behaviour test with a stubbed Telegram API
```

Environment variables:

| Name | Purpose |
| --- | --- |
| `BOT_TOKEN` | BotFather token (also accepts `TELEGRAM_BOT_TOKEN`, `TELEGRAM_TOKEN`, `BOT TOKEN`) |
| `ADMIN_TELEGRAM_ID` | Admin chat id, default `8463629333` |
| `PUBLIC_URL` | Optional base URL for the promo video attachment |
| `DATA_DIR` / `DATABASE_PATH` | Where the SQLite database lives (default `./data`) |
| `PORT` | HTTP port for the health endpoint |

`GET /api/health` reports `botConfigured`, `botOnline` and the bot username, so you
can confirm the bot is polling without opening Telegram. It also reports `adminId`
(a number, matching Telegram chat ids), `assetBase`, `unit`, `minWithdrawal` and the
supported `chains`.

## Layout

```
server.js          bot host: health endpoint, promo asset, no web UI
src/bot.js         all chat behaviour, replies and inline buttons
src/users.js       users, balances, tasks, referrals, withdrawals, admin stats
src/chains.js      supported chains and public-address validation
src/db.js          SQLite storage
scripts/bot-test.js  behaviour test
```
