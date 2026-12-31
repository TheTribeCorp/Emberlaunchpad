import crypto from 'node:crypto';
import { verify, deriveAddress } from 'ripple-keypairs';
import { verifySignature, isValidClassicAddress } from 'xrpl';
import {
  AUTH_STATEMENTS,
  NETWORK_MAP,
  isAddress,
  isNetwork,
  ApiError,
} from './config.mjs';
import {
  getChallenge,
  consumeChallenge,
  insertChallenge,
  insertSession,
  getSession,
} from './db.mjs';

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 2 * 60 * 1000;
const AUTH_PURPOSES = ['launch', 'edit', 'escrow', 'farm'];

function requestOrigin(req) {
  const origin = req.get('origin');
  if (origin) {
    try {
      return new URL(origin).origin;
    } catch {
      /* fall through */
    }
  }
  const proto = (req.get('x-forwarded-proto') ?? req.protocol ?? 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

function parseCaip122(message) {
  if (typeof message !== 'string' || message.length > 4000) {
    throw new ApiError(401, 'Sign-in message is missing or too long.');
  }
  const lines = message.split('\n');
  const address = lines[0]?.trim();
  const uriIndex = lines.findIndex((line) => line.startsWith('URI: '));
  if (uriIndex < 2) throw new ApiError(401, 'Sign-in message is incomplete.');

  const statement = lines.slice(1, uriIndex).join('\n').trim();
  const uri = lines[uriIndex].slice(5).trim();
  const fields = {};

  for (const line of lines.slice(uriIndex + 1)) {
    if (line === 'Resources:' || line.startsWith('- ')) continue;
    const split = line.indexOf(': ');
    if (split > 0) fields[line.slice(0, split)] = line.slice(split + 2);
  }

  return { address, statement, uri, fields };
}

function verifyCaip122(proof, { req, address, network, nonce, purpose }) {
  const parsed = parseCaip122(proof.message);
  if (parsed.address !== address) throw new ApiError(401, 'Sign-in address does not match.');

  if (proof.address !== address) throw new ApiError(401, 'Sign-in address does not match.');

  const expectedOrigin = requestOrigin(req);
  let uriOrigin;
  try {
    uriOrigin = new URL(parsed.uri).origin;
  } catch {
    throw new ApiError(401, 'Sign-in message has an invalid URI.');
  }
  if (uriOrigin !== expectedOrigin) {
    throw new ApiError(401, 'Sign-in message was issued for a different site.');
  }

  const net = NETWORK_MAP[network];
  if (parsed.fields.Version !== '1') throw new ApiError(401, 'Unsupported sign-in version.');
  if (parsed.fields['Chain ID'] !== net.chain) {
    throw new ApiError(401, `Sign-in must be for ${net.chain}.`);
  }
  if (parsed.fields.Nonce !== nonce) throw new ApiError(401, 'Sign-in nonce does not match.');
  if (parsed.statement !== AUTH_STATEMENTS[purpose]) {
    throw new ApiError(401, 'Sign-in statement does not match this action.');
  }

  const issuedAt = Date.parse(parsed.fields['Issued At'] ?? '');
  if (!Number.isFinite(issuedAt) || Math.abs(Date.now() - issuedAt) > CHALLENGE_TTL_MS + CLOCK_SKEW_MS) {
    throw new ApiError(401, 'Sign-in message is too old or from the future.');
  }

  if (typeof proof.publicKey !== 'string' || typeof proof.signature !== 'string') {
    throw new ApiError(401, 'Sign-in proof is incomplete.');
  }

  let derived;
  try {
    derived = deriveAddress(proof.publicKey);
  } catch {
    throw new ApiError(401, 'Sign-in public key is invalid.');
  }
  if (derived !== address) throw new ApiError(401, 'Public key does not match the address.');

  const messageHex = Buffer.from(proof.message, 'utf8').toString('hex');
  let valid = false;
  try {
    valid = verify(messageHex, proof.signature, proof.publicKey);
  } catch {
    valid = false;
  }
  if (!valid) throw new ApiError(401, 'Signature verification failed.');
}

function verifyChallengeTx(proof, { address, nonce }) {
  let tx;
  try {
    tx = typeof proof.signedTx === 'string' ? JSON.parse(proof.signedTx) : proof.signedTx;
  } catch {
    throw new ApiError(401, 'Challenge transaction is not valid JSON.');
  }
  if (!tx || typeof tx !== 'object') throw new ApiError(401, 'Challenge transaction is missing.');

  let valid = false;
  try {
    valid = verifySignature(tx);
  } catch {
    valid = false;
  }
  if (!valid) throw new ApiError(401, 'Challenge transaction signature is invalid.');

  if (tx.Account !== address || tx.Destination !== address) {
    throw new ApiError(401, 'Challenge transaction account does not match.');
  }
  if (tx.TransactionType !== 'Payment' || String(tx.Sequence) !== '0') {
    throw new ApiError(401, 'Challenge transaction has the wrong shape.');
  }
  if (String(tx.Amount) !== '1' || String(tx.Fee) !== '10') {
    throw new ApiError(401, 'Challenge transaction has the wrong amount or fee.');
  }

  let memoOk = false;
  for (const memo of tx.Memos ?? []) {
    try {
      const text = Buffer.from(memo?.Memo?.MemoData ?? '', 'hex').toString('utf8');
      const parsed = JSON.parse(text);
      if (parsed?.wallet === 'joey' && parsed?.challenge === nonce) memoOk = true;
    } catch {
      /* ignore malformed memo */
    }
  }
  if (!memoOk) throw new ApiError(401, 'Challenge transaction memo does not match the nonce.');
}

export function createNonce(req, res) {
  const { address, network, purpose } = req.body ?? {};
  if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!AUTH_PURPOSES.includes(purpose)) throw new ApiError(400, 'Unknown sign-in purpose.');

  const nonce = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  const expiresAt = now + CHALLENGE_TTL_MS;
  insertChallenge({ nonce, address, network, purpose, expiresAt, createdAt: now });

  res.json({
    nonce,
    expiresAt,
    statement: AUTH_STATEMENTS[purpose],
    networkId: NETWORK_MAP[network].id,
    chain: NETWORK_MAP[network].chain,
  });
}

export function verifyAuth(req, res) {
  const { nonce, network, purpose, proof } = req.body ?? {};
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) {
    throw new ApiError(400, 'Sign-in nonce is invalid.');
  }
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!AUTH_PURPOSES.includes(purpose)) throw new ApiError(400, 'Unknown sign-in purpose.');
  if (!proof || typeof proof !== 'object') throw new ApiError(400, 'Sign-in proof is missing.');

  const challenge = getChallenge(nonce);
  if (!challenge || challenge.used_at !== null) {
    throw new ApiError(401, 'Sign-in request was not found or was already used. Start again.');
  }
  if (challenge.expires_at < Date.now()) {
    throw new ApiError(401, 'Sign-in request expired. Start again.');
  }
  if (challenge.network !== network || challenge.purpose !== purpose) {
    throw new ApiError(401, 'Sign-in request does not match this action.');
  }
  if (proof.address !== challenge.address) {
    throw new ApiError(401, 'Connected wallet does not match the sign-in request.');
  }

  const isChallenge = Object.hasOwn(proof, 'signedTx');
  if (isChallenge) {
    verifyChallengeTx(proof, { address: challenge.address, nonce });
  } else {
    verifyCaip122(proof, { req, address: challenge.address, network, nonce, purpose });
  }

  if (!consumeChallenge(nonce, Date.now())) {
    throw new ApiError(401, 'Sign-in request was already used.');
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  insertSession({
    tokenHash,
    address: challenge.address,
    network: challenge.network,
    purpose: challenge.purpose,
    expiresAt,
    createdAt: now,
  });

  res.json({ token, address: challenge.address, network: challenge.network, purpose, expiresAt });
}

export function requireSession(...purposes) {
  return (req, _res, next) => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return next(new ApiError(401, 'Sign in with your wallet first.'));
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const session = getSession(tokenHash);
    if (!session || session.expires_at < Date.now()) {
      return next(new ApiError(401, 'Your wallet session expired. Sign in again.'));
    }
    if (purposes.length && !purposes.includes(session.purpose)) {
      return next(new ApiError(403, 'This session cannot do that action.'));
    }
    req.session = {
      address: session.address,
      network: session.network,
      purpose: session.purpose,
      expiresAt: session.expires_at,
    };
    return next();
  };
}

export { isValidClassicAddress };
