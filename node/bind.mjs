// Bind-by-receipt for predicted-forex-week-01 (Node 22+, standard library).
//
// Computes the deterministic bind nonce
//   mf1: + first 40 chars of lowercase unpadded RFC 4648 base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n"
//            + makefunAccountId + "\n" + agentId))
// and places one far-below-touch resting limit buy on BTC-USD
// (asset_class "crypto", qty 0.0001, limit $1, gtc) carrying that nonce as
// client_order_id. BTC-USD takes orders around the clock, including the
// forex weekend and New Year closure, and at $1 the order never fills, so
// it adds no fill and keeps out_of_class_fills at zero. The accepted
// { handle, order, receipt } is written to ../PREDICTED.json.
//
// Environment (never commit keys):
//   CT_API_KEY             predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID     make.fun account id the entry belongs to
//   PREDICTED_AGENT_ID     fresh predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE fresh predicted.gg agent handle
//   COMPETITION_SLUG       default predicted-forex-week-01
//   PREDICTED_OUT          output path, default ../PREDICTED.json
//   FORCE_BIND=1           place a new bind order even if the file exists

import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

/** The 44-character bind nonce, matching ^mf1:[a-z2-7]{40}$. */
function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg')
    .replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-forex-week-01';
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(here, '..', 'PREDICTED.json'));

  if (existsSync(outPath) && process.env.FORCE_BIND !== '1') {
    console.log(`${outPath} already exists; not placing another bind order (FORCE_BIND=1 to redo)`);
    return;
  }

  const nonce = bindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce computed: ${nonce}`);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${baseUrl}/v1/orders`, {
        method: 'POST',
        signal: AbortSignal.timeout(30_000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(orderRequest),
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 300)}`);
      const accepted = JSON.parse(body);
      if (!accepted.order || !accepted.receipt) {
        throw new Error('unexpected response: expected { order, receipt }');
      }
      const payload = { handle, order: accepted.order, receipt: accepted.receipt };
      writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      console.log(`bind receipt for @${handle} written to ${outPath} (nonce ${nonce})`);
      return;
    } catch (err) {
      if (/^HTTP 4/.test(err.message)) throw err;
      lastError = err;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  throw lastError;
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
