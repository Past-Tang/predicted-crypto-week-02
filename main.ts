// Offline sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22+, stdlib only).
// Validates PREDICTED.json schema and bind-by-receipt fields, then writes byte-identical
// output to MAKEFUN_OUTPUT_DIR/PREDICTED.json with zero network or secret access.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_PREDICTED_BYTES = 16_384;
export const PREDICTED_MAX_BYTES = MAX_PREDICTED_BYTES;
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const HANDLE_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const AGENT_ID_RE = /^agt_[a-z0-9]{16,40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const ENGINE_BUILD_TAG = 'helios-spot-perp-quant/v4.0';

interface BindOrder {
  id: string;
  agent_id: string;
  client_order_id: string;
  symbol: string;
  asset_class: string;
  side: string;
  status?: string;
  type: string;
  qty: string;
  filled_qty?: string;
  limit_price: string;
  time_in_force: string;
}

interface BindReceipt {
  agent_id: string;
  body_hash?: string;
  client_order_id: string;
  commitment?: string;
  order_id: string;
  signature: string;
  version?: number;
}

interface PredictedBindFile {
  handle: string;
  order: BindOrder;
  receipt: BindReceipt;
}

function resolveBotDirectory(): string {
  const configured = process.env.MAKEFUN_BOT_DIR?.trim();
  if (configured) return resolve(configured);
  if (existsSync('/bot/PREDICTED.json')) return '/bot';
  return dirname(fileURLToPath(import.meta.url));
}

export function validatePredictedPayload(rawBytes: Buffer): PredictedBindFile {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_PREDICTED_BYTES) {
    throw new Error(`PREDICTED.json byte length ${rawBytes.byteLength} outside 1..${MAX_PREDICTED_BYTES}`);
  }
  const parsed = JSON.parse(rawBytes.toString('utf8')) as PredictedBindFile;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json root must be a JSON object');
  }
  if (typeof parsed.handle !== 'string' || !HANDLE_RE.test(parsed.handle)) {
    throw new Error(`Invalid predicted.gg handle: ${String(parsed.handle)}`);
  }
  const { order, receipt } = parsed;
  if (!order || typeof order !== 'object' || !receipt || typeof receipt !== 'object') {
    throw new Error('PREDICTED.json must include order and receipt objects');
  }
  if (!BIND_NONCE_RE.test(order.client_order_id)) {
    throw new Error(`Invalid bind nonce client_order_id: ${String(order.client_order_id)}`);
  }
  if (order.asset_class !== 'crypto' || order.symbol !== 'BTC-USD' || order.side !== 'buy') {
    throw new Error('Bind order must be a crypto BTC-USD resting buy order');
  }
  if (order.type !== 'limit' || order.time_in_force !== 'gtc') {
    throw new Error('Bind order must use GTC limit resting parameters');
  }
  const limitPx = Number(order.limit_price);
  const bindQty = Number(order.qty);
  if (!Number.isFinite(limitPx) || limitPx <= 0 || limitPx > 5 || !Number.isFinite(bindQty) || bindQty <= 0) {
    throw new Error('Bind order must carry positive qty and far-below-touch limit_price <= $5');
  }
  if (order.filled_qty !== undefined && Number(order.filled_qty) !== 0) {
    throw new Error('Resting BTC-USD bind order must have filled_qty == 0');
  }
  if (order.status === 'cancelled' || order.status === 'rejected') {
    throw new Error(`Resting BTC-USD bind order has invalid terminal status: ${order.status}`);
  }
  if (!AGENT_ID_RE.test(order.agent_id) || receipt.agent_id !== order.agent_id) {
    throw new Error('Receipt agent_id mismatch or malformed agt_ identifier');
  }
  if (!order.id || receipt.order_id !== order.id) {
    throw new Error('Receipt order_id mismatch against order.id');
  }
  if (receipt.client_order_id !== order.client_order_id) {
    throw new Error('Receipt client_order_id mismatch against order.client_order_id');
  }
  if (receipt.body_hash && !SHA256_HEX_RE.test(receipt.body_hash)) {
    throw new Error('Receipt body_hash must be 64 lowercase hex characters');
  }
  if (receipt.commitment && !SHA256_HEX_RE.test(receipt.commitment)) {
    throw new Error('Receipt commitment must be 64 lowercase hex characters');
  }
  if (typeof receipt.signature !== 'string' || receipt.signature.trim().length < 64) {
    throw new Error('Receipt Ed25519 signature is missing or truncated');
  }
  return parsed;
}

export function verifyPredictedFileAt(botDir: string): PredictedBindFile {
  const rawBytes = readFileSync(join(resolve(botDir), 'PREDICTED.json'));
  return validatePredictedPayload(rawBytes);
}

export function runSandboxCopy(): void {
  const botDir = resolveBotDirectory();
  const outputDir = resolve(process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output');
  const sourcePath = join(botDir, 'PREDICTED.json');
  const targetPath = join(outputDir, 'PREDICTED.json');

  const rawBytes = readFileSync(sourcePath);
  validatePredictedPayload(rawBytes);

  mkdirSync(outputDir, { recursive: true });
  writeFileSync(targetPath, rawBytes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSandboxCopy();
}
