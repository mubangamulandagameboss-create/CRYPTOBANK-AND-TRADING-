# Crypto Safe United Kingdom

Crypto banking and trading platform, with persistent OTP-authenticated users, secured server sessions, market-rate endpoints and a Fireblocks API adapter foundation.

Run the Node.js server with `npm start` to serve both the application and its API. Opening `index.html` directly or using a static-only host will not provide the app's account and wallet APIs.

## Hosting

- `render.yaml` configures a Node.js web service with a persistent disk for the SQLite database.
- Create the Render service from this repository, then add `cryptosafeandtrading.2bd.net` as a custom domain in Render.
- Copy the exact DNS records Render provides into DNSExit. Do not point the domain at the previous host IP when using Render.
- Configure provider credentials as private Render environment variables; never commit them to GitHub.

## Run the application

```bash
npm start
```

Open `http://localhost:4173`. Copy `.env.example` to `.env` and set credentials through your private hosting environment before enabling OTP or custody.

## Production providers

- OTP: Twilio Verify (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID`)
- Withdrawal request notifications: Gmail API OAuth (`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REFRESH_TOKEN`, `GMAIL_SENDER`, `WITHDRAWAL_RELAY_EMAIL`)
- Custody and trading: Fireblocks (`FIREBLOCKS_API_KEY`, `FIREBLOCKS_API_PRIVATE_KEY`)
- Live crypto reference data: CoinGecko
- Live forex reference data: Frankfurter

The app intentionally fails closed if provider configuration is missing. A successful account OTP is not KYC approval. Wallet provisioning requires an approved KYC status, and trade execution remains disabled until a separately licensed exchange/liquidity provider is integrated.

Withdrawal requests are authenticated, OTP-confirmed, stored with a manual-review status, and emailed to the configured agent relay. They do not execute a transfer. The operator must independently verify customer identity, compliance, balance, and destination before processing any manual withdrawal. Configure Gmail OAuth with the Gmail API `gmail.send` scope; never store the account password in this project.

Successful OTP sign-ups and sign-ins are stored in SQLite and can notify the Gmail relay. Notifications contain the account identifier and event time only; passwords, OTP codes, and session tokens are never emailed. Configure the Gmail sender/relay address and OAuth credentials as server-side environment secrets.

## Manual operator workflow

The local operator tool can record identity decisions, withdrawal decisions, and deposits that an agent has independently verified on-chain:

```bash
npm run admin -- identity approve <user-id>
npm run admin -- identity reject <user-id>
npm run admin -- withdrawal approve <request-id>
npm run admin -- withdrawal reject <request-id>
npm run admin -- deposit record <user-id> <asset-id> <network> <amount> <deposit-address> <transaction-hash>
```

Each command requires interactive confirmation and creates an operator audit record. Withdrawal approval only marks the request approved for manual processing; an agent still performs the transfer externally. The app does not yet monitor blockchains or automatically discover deposits: agents must verify each transaction independently before recording it. Do not treat the current shared deposit-address display as per-customer reconciliation.

## Business details

- Name supplied: Crypto Safe United Kingdom
- Office location supplied: Down Street, London, England (not a complete postal address)

## Before accepting customer funds

This codebase is not authorization to operate a UK cryptoasset business. Obtain specialist UK legal/compliance advice, confirm required FCA registration/permissions and financial-promotion compliance, complete KYC/AML and sanctions screening, establish custody/liquidity contracts, security review the deployment, and verify every asset/network address and reconciliation process. Do not accept deposits until those controls and provider configuration are independently verified.

## Preserved deposit addresses

- BTC: `bc1qdnf9z02k3xvk5e820pwsseextls73dsyya240`
- ETH / BNB Smart Chain / Arbitrum / HyperEVM: `0xA2866FE43E018b820C54c86E899927898FFA53bb2`
- SOL: `HEe3VyVo6GmSn134rC9vVWUiYYys88vwXfsh9GzdVJu`
- XRP: `rDLcm7nh58gvMo24VTsLog47T8Rhk6CgYk`
- TRON: `TEb99DWsgvnDAV5JK4U29Q3VuV85xfyb7YX`
- ZEC: `t1TaD6YwpFjDSkxntCVGjb2m4j3GNyKD3oc`
