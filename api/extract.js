// arc-studio-allow-onchain-literal
import express from 'express';
import cors from 'cors';
import { createGatewayMiddleware } from '@circle-fin/x402-batching/server';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import mammoth from 'mammoth';
import { Buffer } from 'node:buffer';
import { createPublicClient, createWalletClient, http, recoverTypedDataAddress, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const __dirname = dirname(fileURLToPath(import.meta.url));

if (!process.env.WALLET_ADDRESS) throw new Error('WALLET_ADDRESS env var required');
// Normalize to the canonical EIP-55 checksum so strict clients (viem, ethers) accept payTo
const WALLET_ADDRESS = getAddress(process.env.WALLET_ADDRESS.toLowerCase());

// Circle Gateway middleware — handles 402 negotiation, verification, and settlement
const gateway = createGatewayMiddleware({
  sellerAddress: WALLET_ADDRESS,
  facilitatorUrl: 'https://gateway-api.circle.com',
});

// Base chain config for browser EIP-3009 path
const CHAIN_CONFIGS = {
  'eip155:8453': {
    id: 8453, name: 'Base',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // arc-studio-allow-onchain-literal
    usdcName: 'USD Coin', usdcVersion: '2',
    rpc: 'https://mainnet.base.org', // arc-studio-allow-onchain-literal
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  },
  'eip155:137': {
    id: 137, name: 'Polygon',
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', // arc-studio-allow-onchain-literal
    usdcName: 'USD Coin', usdcVersion: '2',
    rpc: 'https://polygon-rpc.com', // arc-studio-allow-onchain-literal
    nativeCurrency: { name: 'MATIC', symbol: 'MATIC', decimals: 18 },
  },
  'eip155:5042': {
    id: 5042, name: 'Arc',
    usdc: '0x3600000000000000000000000000000000000000', // arc-studio-allow-onchain-literal
    usdcName: 'USDC', usdcVersion: '2',
    rpc: 'https://rpc.mainnet.arc.io', // arc-studio-allow-onchain-literal
    nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 6 },
  },
};
// Keep BASE_USDC alias for the USDC_ABI reference below
const BASE_USDC = CHAIN_CONFIGS['eip155:8453'].usdc;
const TRANSFER_WITH_AUTH_TYPES = {
  TransferWithAuthorization: [
    { name: 'from',        type: 'address' },
    { name: 'to',          type: 'address' },
    { name: 'value',       type: 'uint256' },
    { name: 'validAfter',  type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce',       type: 'bytes32' },
  ],
};
const USDC_ABI = [{
  name: 'transferWithAuthorization', type: 'function', stateMutability: 'nonpayable',
  inputs: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    { name: 'v', type: 'uint8' }, { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' },
  ],
  outputs: [],
}];

// ---------------------------------------------------------------------------
// Document extraction helpers
// ---------------------------------------------------------------------------
async function fetchDocument(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'ExtractPDF/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok && res.status !== 300) throw new Error(`Fetch failed: ${res.status}`);
  return { buf: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || '' };
}

function isPdf(url, ct)  { return ct.includes('pdf')  || url.toLowerCase().endsWith('.pdf'); }
function isDocx(url, ct) { return ct.includes('wordprocessingml') || ct.includes('msword') || url.toLowerCase().match(/\.docx?$/); }
function stripHtml(html) { return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }

// pdf-parse bundles an old pdf.js whose first parse(s) in a fresh process can fail on some
// valid PDFs ("Invalid number", "Illegal character", "bad XRef entry"). A retry on a fresh
// copy of the bytes succeeds, so try up to 4 times before giving up.
async function parsePdf(buf) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try { return await pdfParse(Buffer.from(buf)); } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

async function extractDoc(url) {
  const { buf, contentType } = await fetchDocument(url);
  if (isPdf(url, contentType)) {
    const data = await parsePdf(buf);
    return { url, format: 'pdf', text: data.text.slice(0, 50000), chars: data.text.length, pages: data.numpages, info: { title: data.info?.Title || null, author: data.info?.Author || null, subject: data.info?.Subject || null }, extracted_at: new Date().toISOString() };
  }
  if (isDocx(url, contentType)) {
    const result = await mammoth.extractRawText({ buffer: buf });
    const text = result.value.slice(0, 50000);
    return { url, format: 'docx', text, chars: text.length, extracted_at: new Date().toISOString() };
  }
  const raw = buf.toString('utf8').slice(0, 50000);
  const text = contentType.includes('html') ? stripHtml(raw) : raw;
  return { url, format: 'text', text, chars: text.length, extracted_at: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Body parsing helper
// ---------------------------------------------------------------------------
function parseBody(rawBody) {
  if (Buffer.isBuffer(rawBody))         { try { return JSON.parse(rawBody.toString()); } catch { return {}; } }
  if (typeof rawBody === 'string')      { try { return JSON.parse(rawBody); }            catch { return {}; } }
  if (rawBody && typeof rawBody === 'object') return rawBody;
  return {};
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
const CORS_OPTS = {
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-PAYMENT', 'PAYMENT-SIGNATURE', 'PAYMENT-REQUIRED', 'Accept'],
  exposedHeaders: ['PAYMENT-REQUIRED', 'WWW-Authenticate'],
};

app.use(cors(CORS_OPTS));
app.options('*', cors(CORS_OPTS));

// Capture raw body BEFORE gateway middleware
app.use((req, _res, next) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    req.rawBody = raw;
    try { req.body = JSON.parse(raw); } catch { req.body = {}; }
    next();
  });
  req.on('error', next);
});

// ---------------------------------------------------------------------------
// OpenAPI — served dynamically to bypass Vercel static cache
// ---------------------------------------------------------------------------
app.get('/openapi.json', (_req, res) => {
  try {
    const spec = JSON.parse(readFileSync(join(__dirname, '../public/openapi.json'), 'utf8'));
    res.set('Cache-Control', 'no-store').json(spec);
  } catch {
    res.status(500).json({ error: 'OpenAPI spec not found' });
  }
});

// ---------------------------------------------------------------------------
// Dual-rail 402 on GET — Circle score probe + MPP discovery
// ---------------------------------------------------------------------------
const PAYMENT_SCHEMA = {
  type: 'object', required: ['url'],
  properties: { url: { type: 'string', description: 'Publicly accessible URL of a PDF or DOCX file' } },
};
const INPUT_SCHEMA_ENCODED = encodeURIComponent(JSON.stringify({ properties: { body: { type: 'object', required: ['url'], properties: { url: { type: 'string', format: 'uri', description: 'Publicly accessible URL of a PDF or DOCX document' } } } } }));
const MPP_HEADER = [
  `MPP realm="www.extractpdf.xyz"`,
  `payment-type="x402"`, `asset="USDC"`, `network="eip155:8453"`,
  `pay-to="${WALLET_ADDRESS}"`, `amount="10000"`,
  `input-schema="${INPUT_SCHEMA_ENCODED}"`,
].join(', ');

// v2 PAYMENT-REQUIRED payload (base64) — required by Circle CLI + agentcash validator
const EXTRACT_RESOURCE = { url: 'https://www.extractpdf.xyz/api/extract', description: 'PDF and DOCX text extraction', mimeType: 'application/json' };
// Plain USDC EIP-3009 options (browser demo at /api/extract-web only)
const EXTRACT_ACCEPTS_PLAIN = [
  { scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: WALLET_ADDRESS, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } }, // arc-studio-allow-onchain-literal
  { scheme: 'exact', network: 'eip155:5042', amount: '10000', asset: '0x3600000000000000000000000000000000000000', payTo: WALLET_ADDRESS, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } }, // arc-studio-allow-onchain-literal
  { scheme: 'exact', network: 'eip155:137',  amount: '10000', asset: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', payTo: WALLET_ADDRESS, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } }, // arc-studio-allow-onchain-literal
];
// Options the Circle Gateway verifier actually accepts: the Gateway EIP-712 domain
// (GatewayWalletBatched, verifyingContract = Gateway Wallet) and a ~7 day validity window.
// Mirrors what gateway.require() advertises for these chains.
const GATEWAY_WALLET = '0x77777777dcc4d5a8b6e418fd04d8997ef11000ee'; // arc-studio-allow-onchain-literal
const GATEWAY_EXTRA = { name: 'GatewayWalletBatched', version: '1', verifyingContract: GATEWAY_WALLET };
const GATEWAY_ACCEPTS_V2 = EXTRACT_ACCEPTS_PLAIN.map(a => ({ ...a, asset: a.asset.toLowerCase(), maxTimeoutSeconds: 604900, extra: GATEWAY_EXTRA }));

// Optional second rail: plain USDC (EIP-3009) on Base, verified and settled by the Coinbase facilitator.
// OFF by default, so nothing changes until you set ENABLE_PLAIN_RAIL=true together with
// CDP_API_KEY_ID and CDP_API_KEY_SECRET. The Circle Gateway options above are never touched.
const PLAIN_RAIL = process.env.ENABLE_PLAIN_RAIL === 'true' && !!process.env.CDP_API_KEY_ID && !!process.env.CDP_API_KEY_SECRET;
const PLAIN_ACCEPTS_V2 = PLAIN_RAIL ? [{ ...EXTRACT_ACCEPTS_PLAIN[0] }] : [];
const EXTRACT_ACCEPTS_V2 = [...GATEWAY_ACCEPTS_V2, ...PLAIN_ACCEPTS_V2];

function makePaymentRequiredHeader(resourceUrl = EXTRACT_RESOURCE.url) {
  const payload = {
    x402Version: 2,
    resource: { ...EXTRACT_RESOURCE, url: resourceUrl },
    accepts: EXTRACT_ACCEPTS_V2,
    extensions: { bazaar: BAZAAR_EXT },
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

// Bazaar schema: input.properties.body = request body, output.properties.example = response
const BAZAAR_SCHEMA = {
  properties: {
    input: {
      properties: {
        body: { type: 'object', required: ['url'], properties: { url: { type: 'string', format: 'uri', description: 'Publicly accessible URL of a PDF or DOCX document' } } }
      }
    },
    output: {
      properties: {
        example: {
          type: 'object', required: ['text', 'chars', 'format', 'extracted_at'],
          properties: {
            url: { type: 'string' }, text: { type: 'string' }, chars: { type: 'integer' },
            pages: { type: 'integer' }, format: { type: 'string', enum: ['pdf','docx','text'] },
            extracted_at: { type: 'string', format: 'date-time' }
          }
        }
      }
    }
  }
};

// Bazaar extension: info (concrete example) + schema (validates info)
const BAZAAR_EXT = {
  info: {
    input: { type: 'http', method: 'POST', bodyType: 'json', body: { url: 'https://example.com/report.pdf' } },
    output: { type: 'json', example: { url: 'https://example.com/report.pdf', text: 'Executive Summary ...', chars: 8432, pages: 12, format: 'pdf', extracted_at: '2026-11-03T12:00:00.000Z' } },
  },
  schema: BAZAAR_SCHEMA,
};

app.get('/api/extract', (_req, res) => {
  res.status(402)
    .set('WWW-Authenticate', MPP_HEADER)
    .set('PAYMENT-REQUIRED', makePaymentRequiredHeader())
    .set('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED,WWW-Authenticate')
    .json({
    x402Version: 2, accepts: EXTRACT_ACCEPTS_V2, error: 'Payment required', price: '$0.01 USDC',
    endpoint: 'POST /api/extract',
    docs: 'https://www.extractpdf.xyz',
    protocols: [{ x402: {} }, { mpp: { method: 'POST', intent: 'extract', currency: 'USDC' } }],
    networks: ['eip155:8453', 'eip155:5042', 'eip155:137'],
    resource: {
      url: 'https://www.extractpdf.xyz/api/extract',
      description: 'PDF and DOCX text extraction',
      mimeType: 'application/json',
      inputSchema: BAZAAR_SCHEMA.properties.input,
      outputSchema: BAZAAR_SCHEMA.properties.output,
    },
    extensions: { bazaar: BAZAAR_EXT },
  });
});

// Intercept gateway 402 to add WWW-Authenticate: MPP (required by MPPScan)
const addMppHeader = (_req, res, next) => {
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function(statusCode, ...args) {
    if (statusCode === 402) this.setHeader('WWW-Authenticate', MPP_HEADER);
    return origWriteHead(statusCode, ...args);
  };
  next();
};

// ---------------------------------------------------------------------------
// Agent endpoint — Circle Gateway (GatewayWalletBatched, gasless, multi-chain)
// ---------------------------------------------------------------------------
// When no payment header is present, return a rich 402 so validators can read schemas.
// When payment header IS present, pass through Gateway middleware for verification.
// ---- Plain USDC rail helpers (only used when PLAIN_RAIL is on) ----
function decodePayment(req) {
  const h = req.headers['payment-signature'] || req.headers['x-payment'];
  try { return JSON.parse(Buffer.from(h, 'base64').toString('utf8')); } catch { return null; }
}
const isGatewayPayment = (p) => p?.accepted?.extra?.name === 'GatewayWalletBatched';

async function facilitatorCall(path, authKey, body) {
  const { facilitator } = await import('@coinbase/x402'); // loaded only when the plain rail is used
  const auth = await facilitator.createAuthHeaders();
  const r = await fetch(`${facilitator.url}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth?.[authKey] || {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  return r.json();
}

// Verify, then settle onchain. The document is only extracted after settlement succeeds.
async function settlePlain(payment, res, next) {
  const requirements = PLAIN_ACCEPTS_V2.find((a) => a.network === payment?.accepted?.network
    && a.asset.toLowerCase() === String(payment?.accepted?.asset || '').toLowerCase());
  if (!requirements) return res.status(402).json({ error: 'Unsupported payment option' });
  const body = { x402Version: payment.x402Version ?? 2, paymentPayload: payment, paymentRequirements: requirements };
  try {
    const v = await facilitatorCall('verify', 'verify', body);
    if (!v?.isValid) return res.status(402).json({ error: 'Payment verification failed', reason: v?.invalidReason || 'invalid' });
    const st = await facilitatorCall('settle', 'settle', body);
    if (!st?.success) return res.status(402).json({ error: 'Payment settlement failed', reason: st?.errorReason || 'settle_failed' });
    res.setHeader('PAYMENT-RESPONSE', Buffer.from(JSON.stringify(st)).toString('base64'));
    return next();
  } catch (e) {
    return res.status(502).json({ error: 'Payment processing error', message: e.message });
  }
}

const gatewayMiddleware = gateway.require('$0.01');

app.post('/api/extract', (req, res, next) => {
  const hasPayment = req.headers['x-payment'] || req.headers['payment-signature'] ||
    req.headers['payment-required'] || req.headers['authorization'];
  if (!hasPayment) {
    return res.status(402)
      .set('WWW-Authenticate', MPP_HEADER)
      .set('PAYMENT-REQUIRED', makePaymentRequiredHeader())
      .set('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED,WWW-Authenticate')
      .json({
        x402Version: 2, accepts: EXTRACT_ACCEPTS_V2, error: 'Payment required', price: '$0.01 USDC',
        endpoint: 'POST /api/extract',
        docs: 'https://www.extractpdf.xyz',
        protocols: [{ x402: {} }, { mpp: { method: 'POST', intent: 'extract', currency: 'USDC' } }],
        networks: ['eip155:8453', 'eip155:5042', 'eip155:137'],
        resource: {
          url: 'https://www.extractpdf.xyz/api/extract',
          description: 'PDF and DOCX text extraction',
          mimeType: 'application/json',
          inputSchema: BAZAAR_SCHEMA.properties.input,
          outputSchema: BAZAAR_SCHEMA.properties.output,
        },
        extensions: { bazaar: BAZAAR_EXT },
      });
  }
  // Has payment — run Gateway verification
  if (PLAIN_RAIL) {
    const payment = decodePayment(req);
    if (payment && !isGatewayPayment(payment)) return settlePlain(payment, res, next);
  }
  addMppHeader(req, res, () => gatewayMiddleware(req, res, next));
}, async (req, res) => {
  const body = parseBody(req.body);
  const { url } = body;
  if (!url || typeof url !== 'string')
    return res.status(400).json({ error: 'Missing required field: url (string, public PDF or DOCX URL)' });
  try {
    return res.json(await extractDoc(url));
  } catch (err) {
    console.error('Extraction error:', err?.message);
    const msg = err?.message || '';
    if (msg.includes('Invalid PDF')) return res.status(500).json({ error: 'Extraction failed', detail: 'Invalid PDF structure' });
    return res.status(500).json({ error: 'Extraction failed', detail: msg });
  }
});

// ---------------------------------------------------------------------------
// /api/extract/x402 — dedicated MPPScan discovery alias (GET + POST mirror)
// ---------------------------------------------------------------------------
const X402_RESOURCE_URL = 'https://www.extractpdf.xyz/api/extract/x402';
const X402_MPP_HEADER = MPP_HEADER.replace('/api/extract"', '/api/extract/x402"');

app.get('/api/extract/x402', (_req, res) => {
  res.status(402)
    .set('WWW-Authenticate', X402_MPP_HEADER)
    .set('PAYMENT-REQUIRED', makePaymentRequiredHeader(X402_RESOURCE_URL))
    .set('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED,WWW-Authenticate')
    .json({
      x402Version: 2, accepts: EXTRACT_ACCEPTS_V2, error: 'Payment required', price: '$0.01 USDC',
      endpoint: 'POST /api/extract/x402',
      docs: 'https://www.extractpdf.xyz',
      protocols: [{ x402: {} }, { mpp: { method: 'POST', intent: 'extract', currency: 'USDC' } }],
      networks: ['eip155:8453', 'eip155:5042', 'eip155:137'],
      resource: { url: 'https://www.extractpdf.xyz/api/extract/x402', description: 'PDF and DOCX text extraction', mimeType: 'application/json' },
      extensions: { bazaar: BAZAAR_EXT },
    });
});

app.post('/api/extract/x402', (req, res, next) => {
  const hasPayment = req.headers['x-payment'] || req.headers['payment-signature'] ||
    req.headers['payment-required'] || req.headers['authorization'];
  if (!hasPayment) {
    return res.status(402)
      .set('WWW-Authenticate', X402_MPP_HEADER)
      .set('PAYMENT-REQUIRED', makePaymentRequiredHeader(X402_RESOURCE_URL))
      .set('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED,WWW-Authenticate')
      .json({
        x402Version: 2, accepts: EXTRACT_ACCEPTS_V2, error: 'Payment required', price: '$0.01 USDC',
        endpoint: 'POST /api/extract/x402',
        docs: 'https://www.extractpdf.xyz',
        protocols: [{ x402: {} }, { mpp: { method: 'POST', intent: 'extract', currency: 'USDC' } }],
        networks: ['eip155:8453', 'eip155:5042', 'eip155:137'],
        resource: { url: 'https://www.extractpdf.xyz/api/extract/x402', description: 'PDF and DOCX text extraction', mimeType: 'application/json' },
        extensions: { bazaar: BAZAAR_EXT },
      });
  }
  if (PLAIN_RAIL) {
    const payment = decodePayment(req);
    if (payment && !isGatewayPayment(payment)) return settlePlain(payment, res, next);
  }
  addMppHeader(req, res, () => gatewayMiddleware(req, res, next));
}, async (req, res) => {
  const body = parseBody(req.body);
  const { url } = body;
  if (!url || typeof url !== 'string')
    return res.status(400).json({ error: 'Missing required field: url (string, public PDF or DOCX URL)' });
  try {
    return res.json(await extractDoc(url));
  } catch (err) {
    const msg = err?.message || '';
    if (msg.includes('Invalid PDF')) return res.status(500).json({ error: 'Extraction failed', detail: 'Invalid PDF structure' });
    return res.status(500).json({ error: 'Extraction failed', detail: msg });
  }
});

// ---------------------------------------------------------------------------
// Browser endpoint — EIP-3009 direct signature from connected wallet
// ---------------------------------------------------------------------------
app.get('/api/extract-web', (_req, res) => {
  res.status(402).set('WWW-Authenticate', MPP_HEADER).json({
    x402Version: 2, accepts: EXTRACT_ACCEPTS_PLAIN, error: 'Payment required', price: '$0.01 USDC',
    docs: 'https://www.extractpdf.xyz',
  });
});

app.post('/api/extract-web', async (req, res) => {
  const body = parseBody(req.body);
  const { url } = body;

  if (!url || typeof url !== 'string')
    return res.status(400).json({ error: 'Missing required field: url' });

  // Read payment from PAYMENT-SIGNATURE or X-PAYMENT header (x402 v2 base64 payload)
  const paymentHeader = req.headers['payment-signature'] || req.headers['x-payment'];
  if (!paymentHeader)
    return res.status(402).json({ x402Version: 2, accepts: EXTRACT_ACCEPTS_PLAIN, error: 'Payment required', price: '$0.01 USDC', network: 'eip155:8453' });

  let paymentPayload;
  try {
    paymentPayload = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid payment header encoding' });
  }

  const { authorization, signature } = paymentPayload?.payload || {};
  if (!authorization || !signature)
    return res.status(400).json({ error: 'Invalid payment: missing authorization or signature' });

  try {
    // Resolve chain from payment payload
    const network = paymentPayload?.accepted?.network || 'eip155:8453';
    const chainCfg = CHAIN_CONFIGS[network] || CHAIN_CONFIGS['eip155:8453'];
    const domain = {
      name: chainCfg.usdcName,
      version: chainCfg.usdcVersion,
      chainId: chainCfg.id,
      verifyingContract: chainCfg.usdc,
    };
    const message = {
      from: authorization.from, to: authorization.to,
      value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce,
    };
    const recovered = await recoverTypedDataAddress({
      domain, types: TRANSFER_WITH_AUTH_TYPES, primaryType: 'TransferWithAuthorization',
      message,
      signature,
    });
    console.log('verify domain:', JSON.stringify(domain));
    console.log('verify from:', authorization.from, '| recovered:', recovered);

    if (recovered.toLowerCase() !== authorization.from.toLowerCase())
      return res.status(402).json({ error: 'Payment verification failed: signer mismatch' });
    if (BigInt(authorization.value) < 10000n)
      return res.status(402).json({ error: 'Payment too small: minimum 10000 units ($0.01)' });
    if (authorization.to.toLowerCase() !== WALLET_ADDRESS.toLowerCase())
      return res.status(402).json({ error: 'Payment recipient mismatch' });

    // Extract document
    const extracted = await extractDoc(url);

    // Settle on-chain (blocking so Vercel doesn't kill it)
    const settlerKey = process.env.SETTLER_PRIVATE_KEY;
    if (settlerKey) {
      try {
        const account = privateKeyToAccount(settlerKey);
        const chain = { id: chainCfg.id, name: chainCfg.name, rpcUrls: { default: { http: [chainCfg.rpc] } }, nativeCurrency: chainCfg.nativeCurrency };
        const walletClient = createWalletClient({ account, chain, transport: http(chainCfg.rpc) });
        const publicClient = createPublicClient({ chain, transport: http(chainCfg.rpc) });
        const r = signature.slice(0, 66);
        const s = '0x' + signature.slice(66, 130);
        const v = parseInt(signature.slice(130, 132), 16);
        const { request } = await publicClient.simulateContract({
          address: chainCfg.usdc, abi: USDC_ABI, functionName: 'transferWithAuthorization',
          args: [authorization.from, authorization.to, BigInt(authorization.value),
                 BigInt(authorization.validAfter), BigInt(authorization.validBefore),
                 authorization.nonce, v, r, s],
          account,
        });
        const tx = await walletClient.writeContract(request);
        console.log('Web settlement tx:', tx);
      } catch (settleErr) {
        console.error('Web settlement error:', settleErr?.shortMessage || settleErr?.message);
      }
    }

    return res.json(extracted);

  } catch (err) {
    console.error('extract-web error:', err?.message);
    return res.status(500).json({ error: 'Extraction failed', detail: err?.message });
  }
});

// ---------------------------------------------------------------------------
// MCP Server — Streamable HTTP transport (JSON-RPC 2.0)
// Exposes extract_document as a paid MCP tool via Circle Gateway
// ---------------------------------------------------------------------------
const MCP_TOOLS = [{
  name: 'extract_document',
  description: 'Extract text from a PDF or DOCX file at a public URL. Costs $0.01 USDC per call via x402 payment.',
  inputSchema: {
    type: 'object',
    required: ['url'],
    properties: {
      url: { type: 'string', description: 'Publicly accessible URL of a PDF or DOCX file' },
    },
  },
}];

// MCP free methods — no payment required
app.post('/mcp', (req, res, next) => {
  const { jsonrpc, id, method, params } = req.body || {};
  if (jsonrpc !== '2.0')
    return res.json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC version' } });
  if (method === 'initialize')
    return res.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ExtractPDF', version: '1.0.0' } } });
  if (method === 'tools/list')
    return res.json({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
  if (method === 'notifications/initialized')
    return res.json({ jsonrpc: '2.0', id, result: {} });
  if (method !== 'tools/call')
    return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  next(); // tools/call — fall through to payment gate
});

// MCP tools/call — requires payment
app.post('/mcp', gateway.require('$0.01'), async (req, res) => {
  const { id, params } = req.body || {};
  const { name, arguments: args } = params || {};
  if (name !== 'extract_document')
    return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } });
  const url = args?.url;
  if (!url || typeof url !== 'string')
    return res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing required argument: url' } });
  try {
    const extracted = await extractDoc(url);
    return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(extracted, null, 2) }], isError: false } });
  } catch (err) {
    return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Extraction failed: ${err?.message}` }], isError: true } });
  }
});

// GET /mcp — free tools/list for discovery (no payment needed)
app.get('/mcp', (_req, res) => {
  res.json({
    jsonrpc: '2.0', id: null,
    result: { tools: MCP_TOOLS },
    _meta: {
      payment: { required: true, amount: '$0.01 USDC', protocol: 'x402', network: 'base' },
      endpoint: 'POST /mcp',
      docs: 'https://www.extractpdf.xyz',
    },
  });
});

export default app;
