# POS

A hosted point of sale and stock system for many industries. Each business signs up for its own account, picks its industry, and then adjusts the wording, features and item details to suit.

## What it does

- **Till:** tap, search or scan; discounts; cash with change, card and split payments; printed receipts; refunds; open orders by name, table, room or bay. Card payments are recorded, not taken: use a separate card machine.
- **Stock:** deliveries, counts, adjustments, transfers, suppliers, orders, reorder list, history, spreadsheet import.
- **Stores:** separate stock, open orders, cash-up and optional prices for each store.
- **People:** owners, managers and cashiers. Staff can take over a signed-in till with a PIN.
- **Offline:** a signed-in till can be opened or reloaded with no connection. It keeps selling, and sends its sales when the connection returns. Items, stock, refunds and reports need a connection.

## Run it locally

Needs Node 22 and Postgres 16.

```sh
psql -U postgres -c "CREATE ROLE pos LOGIN PASSWORD 'pos'" -c "CREATE DATABASE pos OWNER pos" -c "CREATE DATABASE pos_test OWNER pos"
npm install
cp .env.example .env
npm run dev          # http://localhost:3000
npm test             # server
npm run test:browser # whole journeys in Chromium (npx playwright install chromium first)
```

The tests delete everything in `pos_test`. The database user must not be a superuser; the server refuses to start if it is.

## Put it on a server

Point a domain at a server with Docker, copy `.env.example` to `.env`, fill it in, then run `docker compose up -d --build`. HTTPS is set up automatically. On a server that already runs Caddy for other sites, use `deploy/shared-server.compose.yaml` instead, which uses the image that the Image workflow builds. Fill in the `SMTP_` settings to switch on "Forgot your password?".

**Backups:** the `backup` service saves the database once a day, restores each copy into a spare database to prove that it works, and keeps the last 14 in the `backups` volume. It shows as unhealthy if a day is missed. The copies are on the same server, so also keep one somewhere else. To go back to a copy, which replaces everything entered since:

```sh
docker compose stop app
docker compose exec backup ls /backups
docker compose exec backup pg_restore --clean --if-exists --exit-on-error --single-transaction -d pos /backups/<file>
docker compose start app
```

## How it is built

- `server/app.js` holds every route. `route(method, url, role, body, handler)` checks the session and role, then runs the handler in one transaction limited to that business.
- **Keeping businesses apart:** every table of business data has row-level security keyed on `app.business`, so a query that forgets to filter still returns only that business's rows. `members`, `sessions` and `businesses` are read before the business is known, so queries on them must always filter.
- **Money** is whole pence. `shared/money.js` runs in the browser and on the server, and the server recalculates every sale.
- **Sales and refunds are never edited.** Each has an id made on the till, so sending one twice counts once.
- **Industries** are data in `shared/industries.js`. Add one there and it appears in the picker.
- `public/` is plain HTML, CSS and JavaScript with no build step. Changes reach other tills through `/api/events`.

## Before selling it

- Confirming email addresses at sign-up. If someone cannot get the password email, run `npm run reset-password -- someone@example.com`.
- Plans and billing for the businesses that sign up, and a screen for you to manage them.
- Card terminals, if payments should be taken inside the till.
- The connection to DBS Commerce.
