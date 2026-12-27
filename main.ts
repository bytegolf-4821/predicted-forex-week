// Sandbox entrypoint for predicted-forex-week-01 (Node 22, standard library only).
// The make.fun sandbox is offline and takes no environment secrets, so this
// program only validates PREDICTED.json and copies it byte-for-byte to
// /output/PREDICTED.json. The live forex bot is node/bot.mjs and runs on the
// entrant's own machine against the predicted.gg paper markets.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');

let raw: string;
try {
  raw = readFileSync(source, 'utf8');
} catch (err) {
  console.error(`PREDICTED.json could not be read from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}

// Fail loudly on a malformed bind file instead of shipping it to the scorer:
// it must name the agent handle and carry the signed bind receipt.
const parsed = JSON.parse(raw) as {
  handle?: unknown;
  order?: { client_order_id?: unknown };
  receipt?: { agent_id?: unknown; signature?: unknown };
};
const nonce = parsed.order?.client_order_id;
if (typeof parsed.handle !== 'string' || parsed.handle.length === 0) {
  console.error('PREDICTED.json is missing the agent handle');
  process.exit(1);
}
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  console.error('PREDICTED.json bind nonce is not mf1:<40-char base32>');
  process.exit(1);
}
if (typeof parsed.receipt?.agent_id !== 'string' || typeof parsed.receipt?.signature !== 'string') {
  console.error('PREDICTED.json receipt is missing agent_id or signature');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`PREDICTED.json for @${parsed.handle} copied to ${outputDir}`);
