**Pay a Stoa Agent Service Gaslessly with USDG**

A small script that buys one call of a paid Stoa agent service on Robinhood Chain and pays for it with a single USDG signature. The payer never sends a transaction and needs no ETH for gas: the payment is an EIP-3009 `transferWithAuthorization` (x402 style) that anyone can submit on chain.

Built for the Nomad bounty "Pay a Stoa agent service gaslessly with USDG", co-sponsored by Stoa and Nomad.

**What it does**

The script runs the full x402 flow end to end:

- Discovers the service in Stoa's directory at `https://stoadex.com/api/v1/services` and reads its listed price
- Calls the service endpoint unpaid and reads the HTTP 402 payment requirement (the standard x402 `accepts` entry)
- Verifies the terms before signing: asset, network, recipient and amount must match the directory listing exactly
- Checks the payer's USDG balance and that the authorization nonce is still unused
- Signs the EIP-712 `TransferWithAuthorization` for the exact amount and recipient, with a validity window of at most one hour
- Submits `transferWithAuthorization` on Robinhood Chain (the payer can submit it, or a separate relayer key pays the gas)
- Calls the service again with the `X-Stoa-Pay` header from the 402 response and prints the result

**The service used**

- Name: Stoa trade brief (example), Stoa's own example listing
- Service ID: `ed1bd215`
- Price: **0.01 USDG** per call
- Endpoint: `https://stoadex.com/api/v1/services/example/brief`
- Seller wallet: `0x198c5C93259BEacd55862B8bEA0474a78441f995`
- It returns a one-call trade brief: Stoa's safety check plus CoinMarketCap market context for one Robinhood Chain token, as JSON

**Network and token**

- Chain: Robinhood Chain, chain ID `4663`, network name `eip155:4663`
- RPC used by default: `https://robinhood-mainnet.drpc.org`
- Token: USDG (Global Dollar), contract `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals
- EIP-712 domain: name `Global Dollar`, version `1`, chain ID `4663`, verifying contract the USDG contract above

**Setup**

You need Node 18 or newer and a wallet that holds at least the service price in USDG on Robinhood Chain. Paying gas for the submission takes a small amount of ETH on the same chain, from the payer or from a separate relayer wallet.

- Run `npm install`
- Set the payer key in your environment: `PAYER_PRIVATE_KEY` (see `.env.example`). The key is read from the environment only. It is never read from a file in this repo and never printed
- Optional: `RELAYER_PRIVATE_KEY` for a separate gas payer, `PAYER_ADDRESS` for a read-only dry run without any key, `BRIEF_TOKEN` to choose which token the example brief reports on

**Commands**

- Dry run, no key, read-only checks only: `PAYER_ADDRESS=0xYourAddress node pay-stoa-service.mjs`
- Dry run with signing but no submission: `PAYER_PRIVATE_KEY=0x... node pay-stoa-service.mjs`
- Real run, signs and submits: `PAYER_PRIVATE_KEY=0x... SEND=1 node pay-stoa-service.mjs`

Without `SEND=1` the script signs the authorization, prints it, and stops. Nothing is submitted and nothing is spent.

**Error handling**

The script refuses to sign or stops with a clear error when:

- The 402 terms name a different recipient than the seller wallet in the directory (wrong recipient)
- The 402 terms ask a different amount than the listed price (amount mismatch)
- The terms name the wrong asset or the wrong network
- The payer's USDG balance is below the price (insufficient funds; EIP-3009 needs no ERC-20 approval, so there is no allowance step to fail)
- The authorization nonce was already used
- The authorization expired before submission (the window is set at signing time; re-running signs a fresh one)
- The service answers 402 again after payment, or 409 because the payment was already consumed (one payment buys one call)

**Test transaction**

- Payment tx hash: `0x8cf560ab20b44e5deada313526fc0b08619168690b94094b90403bcf8cb4430c`
- Payer (signer only): `0x309DcaD7bd96C2d013a83c6d4273C0b3f267Ed89`
- Submitted on chain by a separate relayer wallet: `0xf3A39E90aAaA5ADFbb0dC3b43C70B8d2d64AF608` — the payer never sent a transaction, which is what makes this payment gasless
- Amount: 0.01 USDG to `0x198c5C93259BEacd55862B8bEA0474a78441f995`
- Confirmed on chain in block 127078357: the receipt carries the `AuthorizationUsed` event for the signed nonce and the 0.01 USDG `Transfer` to the seller
- Result: the paid call returned the trade brief; the full JSON is saved in this repo as `brief-result.json` (STOA token safety verdict "ok", plus CoinMarketCap market context)
- An earlier payment (`0x0fe8bd0dae9b7ed833613fa821e5180d8b2d0dec0d17fe2074562a14fc799758`, block 126965019) used the same signed authorization flow but was submitted by the payer's own wallet; the relayer-submitted transaction above is the canonical gasless one for this bounty
- The live run was signed from the payer's own browser wallet (OKX) through the same x402 / EIP-3009 flow this script implements; the key never left the wallet

**Relay status (verified 1 Dec 2026, live docs + live `/call` response)**

- Stoa does **not** relay: the docs state "Anyone submits it: `USDG.transferWithAuthorization(...)` on Robinhood Chain. Usually the agent's runner or a relayer pays the gas. Stoa never submits it or holds the money", and the live `/call` response's `x402.submit` field says the same. A signature alone is not enough — the authorization must be submitted on-chain first, then the service is called with the `X-Stoa-Pay` header (`stoa3009:<service id>:<payment id>:<block>:<payer>`), and Stoa's `verify` finds the on-chain `AuthorizationUsed` event and transfer.
- Each `/call` generates a fresh payment id and nonce, so terms must be fetched fresh at signing time.

**Notes**

- Payments on chain cannot be reversed. The script verifies every term against the directory listing before it signs, and it never signs for more than the listed price
- No private keys or secrets are committed to this repo; `.env` is git-ignored
- Stoa lists services and verifies payments on chain. It never holds funds and takes no fee on the payment itself
