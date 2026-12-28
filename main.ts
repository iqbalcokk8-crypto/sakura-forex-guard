// Sandbox entrypoint for predicted-forex-week-01 (Node 22, stdlib only).
// The make.fun sandbox is offline with env_secrets: false, so this file does
// exactly one deterministic job: copy PREDICTED.json from the repository root
// to /output/PREDICTED.json, byte for byte, after a shape check.
// The live trading bot is node/bot.mjs and runs on the entrant's own machine.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(BOT_DIR, 'PREDICTED.json');
const bytes = readFileSync(source);

const parsed = JSON.parse(bytes.toString('utf8')) as {
  handle?: unknown;
  order?: { id?: unknown; client_order_id?: unknown };
  receipt?: { order_id?: unknown; client_order_id?: unknown };
};
if (typeof parsed.handle !== 'string' || parsed.handle.length === 0) {
  console.error('PREDICTED.json: missing agent handle');
  process.exit(1);
}
const nonce = parsed.order?.client_order_id;
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  console.error('PREDICTED.json: order client_order_id is not a bind nonce');
  process.exit(1);
}
if (parsed.receipt?.client_order_id !== nonce) {
  console.error('PREDICTED.json: receipt does not match the bind order');
  process.exit(1);
}
if (typeof parsed.order?.id !== 'string' || parsed.receipt?.order_id !== parsed.order.id) {
  console.error('PREDICTED.json: receipt order_id does not match the bind order id');
  process.exit(1);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(join(OUTPUT_DIR, 'PREDICTED.json'), bytes);
console.log(`PREDICTED.json copied for @${parsed.handle} (${bytes.length} bytes)`);
