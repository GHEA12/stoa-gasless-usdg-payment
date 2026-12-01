#!/usr/bin/env node
/**
 * Pay a Stoa agent service gaslessly with USDG (x402 / EIP-3009).
 *
 * Flow (Robinhood Chain, chain id 4663):
 *   1. Discover the service and its price in Stoa's directory.
 *   2. Call the service endpoint with no payment header and read the
 *      HTTP 402 payment requirement (standard x402 `accepts` entry).
 *   3. Verify the terms: asset, network, recipient and amount must match
 *      the directory listing exactly, or the script aborts.
 *   4. Sign a USDG EIP-3009 `TransferWithAuthorization` (EIP-712). The
 *      payer needs no ETH and no token approval for this step.
 *   5. Submit `transferWithAuthorization` on chain. The payer's own
 *      wallet can submit it, or a separate relayer key can pay the gas;
 *      the payment itself always comes from the payer's signature.
 *   6. Call the service again with the `X-Stoa-Pay` header built from
 *      the template in the 402 response, and print the result.
 *
 * Safety: the script signs and submits nothing unless SEND=1 is set.
 * The private key is read from the environment only, never from a file
 * in this repo and never printed.
 *
 * Environment:
 *   PAYER_PRIVATE_KEY    payer key (needed to sign; address is derived)
 *   PAYER_ADDRESS        payer address for read-only dry runs (no key)
 *   RELAYER_PRIVATE_KEY  optional separate key that pays the submit gas
 *   RPC_URL              default https://robinhood-mainnet.drpc.org
 *   SERVICE_ID           default ed1bd215 (Stoa trade brief, example)
 *   BRIEF_TOKEN          token the example brief reports on
 *   SEND=1               actually sign and submit (default: dry run)
 */

import { ethers } from "ethers";

const CHAIN_ID = 4663;
const RPC_URL = process.env.RPC_URL || "https://robinhood-mainnet.drpc.org";
const API = "https://stoadex.com/api/v1";
const SERVICE_ID = process.env.SERVICE_ID || "ed1bd215";
const BRIEF_TOKEN =
  process.env.BRIEF_TOKEN || "0x13E6993417616De724F2b337D65063f229e96718";
const SEND = process.env.SEND === "1";

// USDG (Global Dollar) on Robinhood Chain, from the Stoa directory terms.
const EXPECTED_ASSET = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

const USDG_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) returns ()",
];

const fail = (msg) => {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
};

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);

  // Resolve the payer. A dry run may use a bare address; signing needs the key.
  let payer = null;
  let payerAddress = process.env.PAYER_ADDRESS || null;
  if (process.env.PAYER_PRIVATE_KEY) {
    payer = new ethers.Wallet(process.env.PAYER_PRIVATE_KEY);
    payerAddress = payer.address;
  }
  if (!payerAddress) {
    fail("set PAYER_PRIVATE_KEY (to sign) or PAYER_ADDRESS (read-only dry run)");
  }

  // 1. Discover the service and its listed price.
  const { body: directory } = await getJson(`${API}/services`);
  const service = (directory.services || []).find((s) => s.id === SERVICE_ID);
  if (!service) fail(`service ${SERVICE_ID} not found in the Stoa directory`);
  if (!service.active) fail(`service ${service.name} is not active`);
  const expectedValue = ethers.parseUnits(service.price, 6); // USDG has 6 decimals
  console.log(`Service:  ${service.name} (${service.id})`);
  console.log(`Price:    ${service.price} USDG per call`);
  console.log(`Seller:   ${service.wallet}`);
  console.log(`Endpoint: ${service.endpoint}`);
  console.log(`Payer:    ${payerAddress}`);

  // 2. Call the endpoint unpaid and read the 402 payment requirement.
  const endpoint = `${service.endpoint}?token=${BRIEF_TOKEN}`;
  const first = await getJson(endpoint);
  if (first.status !== 402) {
    fail(`expected HTTP 402 from the service, got ${first.status}`);
  }
  const terms = (first.body.accepts || [])[0];
  if (!terms) fail("the 402 response carried no x402 accepts entry");
  console.log("\n402 terms received:");
  console.log(`  network: ${terms.network}`);
  console.log(`  asset:   ${terms.asset}`);
  console.log(`  payTo:   ${terms.payTo}`);
  console.log(`  amount:  ${terms.maxAmountRequired} (USDG base units)`);

  // 3. Verify the terms against the directory before signing anything.
  if (terms.network !== `eip155:${CHAIN_ID}`) {
    fail(`wrong network in terms: ${terms.network} (expected eip155:${CHAIN_ID})`);
  }
  if (terms.asset.toLowerCase() !== EXPECTED_ASSET.toLowerCase()) {
    fail(`wrong asset in terms: ${terms.asset} (expected USDG ${EXPECTED_ASSET})`);
  }
  if (terms.payTo.toLowerCase() !== service.wallet.toLowerCase()) {
    fail(
      `wrong recipient in terms: payTo ${terms.payTo} does not match the ` +
        `listed seller wallet ${service.wallet}; refusing to sign`
    );
  }
  if (BigInt(terms.maxAmountRequired) !== expectedValue) {
    fail(
      `amount mismatch: terms ask ${terms.maxAmountRequired}, the directory ` +
        `lists ${expectedValue} (${service.price} USDG); refusing to sign`
    );
  }
  console.log("Terms verified: asset, network, recipient and amount all match.");

  // Pre-flight on chain: balance and nonce state.
  // EIP-3009 needs no ERC-20 approval, so the "insufficient allowance"
  // failure mode of a normal x402 flow becomes these two checks instead:
  // the payer must hold at least the price in USDG, and the authorization
  // nonce must not already be used.
  const usdg = new ethers.Contract(EXPECTED_ASSET, USDG_ABI, provider);
  const balance = await usdg.balanceOf(payerAddress);
  console.log(`\nPayer USDG balance: ${ethers.formatUnits(balance, 6)} USDG`);
  if (balance < expectedValue) {
    fail(
      `insufficient USDG balance: payer holds ${ethers.formatUnits(balance, 6)} ` +
        `but one call costs ${service.price} USDG. Fund the wallet first; ` +
        `nothing was signed.`
    );
  }
  const nonce = terms.sign.message.nonce;
  if (await usdg.authorizationState(payerAddress, nonce)) {
    fail("this authorization nonce is already used; fetch fresh 402 terms and retry");
  }

  // 4. Build the authorization. validBefore is capped at one hour ahead,
  //    as the terms require; an expired authorization is rejected on chain,
  //    so the window is set at signing time, never reused across runs.
  const validAfter = 0;
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  const message = {
    from: payerAddress,
    to: terms.payTo,
    value: expectedValue.toString(),
    validAfter: validAfter.toString(),
    validBefore: validBefore.toString(),
    nonce,
  };
  const domain = terms.sign.domain;
  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };

  if (!payer) {
    console.log("\nDry run: no PAYER_PRIVATE_KEY set, so nothing was signed.");
    console.log("Set PAYER_PRIVATE_KEY and SEND=1 to sign and submit.");
    return;
  }

  const signature = await payer.signTypedData(domain, types, message);
  const { v, r, s } = ethers.Signature.from(signature);
  console.log("\nAuthorization signed (EIP-712 TransferWithAuthorization).");
  console.log(`  validBefore: ${validBefore} (one hour window)`);

  // The X-Stoa-Pay header template comes from the 402 response itself.
  const headerTemplate = terms.header["X-Stoa-Pay"];
  const payHeader = headerTemplate.replace("<payer address>", payerAddress);
  console.log(`  X-Stoa-Pay: ${payHeader}`);

  if (!SEND) {
    console.log("\nDry run: SEND is not 1, so the authorization was NOT submitted.");
    console.log("Re-run with SEND=1 to submit it and call the service.");
    return;
  }

  // 5. Submit transferWithAuthorization. A separate relayer key may pay
  //    the gas; otherwise the payer submits its own authorization.
  const submitter = process.env.RELAYER_PRIVATE_KEY
    ? new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider)
    : payer.connect(provider);
  console.log(`\nSubmitting transferWithAuthorization from ${submitter.address} ...`);
  let tx;
  try {
    tx = await usdg
      .connect(submitter)
      .transferWithAuthorization(
        message.from,
        message.to,
        message.value,
        message.validAfter,
        message.validBefore,
        message.nonce,
        v,
        r,
        s
      );
  } catch (e) {
    fail(
      `submission failed: ${e.shortMessage || e.message}. If the authorization ` +
        `expired (validBefore passed), re-run to sign a fresh one.`
    );
  }
  console.log(`Payment tx: ${tx.hash}`);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) fail("payment transaction did not succeed");
  console.log(`Confirmed in block ${receipt.blockNumber}.`);

  // 6. Call the service again with the payment header and print the result.
  const second = await getJson(endpoint, { "X-Stoa-Pay": payHeader });
  if (second.status === 402) {
    fail(`service still answers 402 after payment: ${JSON.stringify(second.body)}`);
  }
  if (second.status === 409) {
    fail("service reports this payment was already used (one payment buys one call)");
  }
  if (second.status !== 200) {
    fail(`service answered HTTP ${second.status}: ${JSON.stringify(second.body)}`);
  }
  console.log("\nService result:");
  console.log(JSON.stringify(second.body, null, 2));
  console.log(`\nDone. Payment tx hash: ${tx.hash}`);
}

main().catch((e) => fail(e.shortMessage || e.message));
