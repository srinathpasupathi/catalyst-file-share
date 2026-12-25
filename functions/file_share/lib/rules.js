'use strict';
// All the rules, with no Catalyst calls. Everything here can be tested on its own.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const LIMITS = {
  uploadUrlSeconds: 15 * 60,
  // Stratus allows 30 seconds to 7 days for a signed URL.
  downloadUrlSeconds: 60,
  // How long after the upload URL ends the page may still confirm the upload.
  completeGrace: 10 * MINUTE,
  // Rows stay this much longer than anything that can still write to their files.
  purgeMargin: HOUR,
  maxExpiryHours: 30 * 24,
  maxDownloads: 1000,
  passwordTries: 20,
  passwordWindow: 15 * MINUTE,
};

// The types a stored file may have, next to application/octet-stream.
// HTML, SVG and XML are left out on purpose: a browser would run or render them.
const TYPES = {
  pdf: ['application/pdf'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  txt: ['text/plain'],
  csv: ['text/csv', 'text/plain'],
  zip: ['application/zip', 'application/x-zip-compressed'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  mp3: ['audio/mpeg'],
  mp4: ['video/mp4'],
};
const UPLOAD_TYPE = 'application/octet-stream';

class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function readConfig(env) {
  const extensions = (env.ALLOWED_EXTENSIONS || Object.keys(TYPES).join(',')).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const maxMb = Number(env.MAX_UPLOAD_MB || 25);
  const problems = [];
  if (!env.UPLOAD_KEY || env.UPLOAD_KEY.length < 24) problems.push('UPLOAD_KEY must have at least 24 characters');
  if (!env.BUCKET || env.BUCKET === 'replace-me') problems.push('BUCKET is not set');
  if (!(maxMb > 0)) problems.push('MAX_UPLOAD_MB must be a number above 0');
  const unknown = extensions.filter((e) => !Object.hasOwn(TYPES, e));
  if (unknown.length) problems.push(`ALLOWED_EXTENSIONS has types that rules.js does not know: ${unknown.join(', ')}`);
  return { uploadKey: env.UPLOAD_KEY, bucket: env.BUCKET, maxBytes: Math.floor(maxMb * 1024 * 1024), extensions, problems };
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest();
const hashToken = (token) => sha256(token).toString('hex');
const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');

function sameSecret(given, expected) {
  return typeof given === 'string' && typeof expected === 'string' && crypto.timingSafeEqual(sha256(given), sha256(expected));
}

// The name people see. Drops any path, control characters, and the invisible
// characters that can make "exe.pdf" out of "fdp.exe".
function cleanName(input) {
  if (typeof input !== 'string') throw new AppError(400, 'bad_name', 'name must be text');
  const name = input
    .normalize('NFC')
    .split(/[\\/]/).pop()
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/gu, '')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (!name) throw new AppError(400, 'bad_name', 'The file needs a name');
  if (name.length > 200) throw new AppError(400, 'bad_name', 'The file name is longer than 200 characters');
  return name;
}

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

// The last part of the object key. Browsers use it as the name of the download.
function keyName(name) {
  const extension = extensionOf(name);
  const base = name.slice(0, name.length - extension.length - 1)
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .slice(0, 80);
  return `${base || 'file'}.${extension}`;
}

const folder = (id) => `shares/${id}/`;
const newKey = (id, name) => `${folder(id)}${randomId()}/${keyName(name)}`;

function wholeNumber(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AppError(400, 'bad_input', `${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function checkRequest(input, config) {
  const name = cleanName(input.name);
  const extension = extensionOf(name);
  if (!config.extensions.includes(extension)) {
    throw new AppError(400, 'type_not_allowed', `Allowed file types: ${config.extensions.join(', ')}`);
  }
  if (!Number.isInteger(input.size) || input.size < 1) throw new AppError(400, 'empty_file', 'The file is empty');
  if (input.size > config.maxBytes) throw new AppError(413, 'too_large', `The limit is ${config.maxBytes} bytes`);
  const password = input.password === undefined || input.password === '' ? '' : input.password;
  if (typeof password !== 'string' || (password && (password.length < 8 || password.length > 200))) {
    throw new AppError(400, 'bad_password', 'The password must have 8 to 200 characters');
  }
  return {
    name,
    size: input.size,
    password,
    expiresInHours: wholeNumber(input.expiresInHours ?? 24, 'expiresInHours', 1, LIMITS.maxExpiryHours),
    maxDownloads: wholeNumber(input.maxDownloads ?? 10, 'maxDownloads', 1, LIMITS.maxDownloads),
  };
}

// A signed upload URL fixes the key and the time, but not the size or the type.
// So look at what was really stored. Returns a reason to refuse, or undefined.
function storedFileProblem(details, name, config) {
  const size = Number(details.size);
  if (!(size > 0)) return 'The stored file is empty';
  if (size > config.maxBytes) return `The stored file is over the limit of ${config.maxBytes} bytes`;
  const type = String(details.content_type || '').split(';')[0].trim().toLowerCase();
  if (type !== UPLOAD_TYPE && !(TYPES[extensionOf(name)] || []).includes(type)) return `The stored file has the type "${type}"`;
  return undefined;
}

async function hashPassword(password) {
  const salt = randomId();
  return `${salt}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

async function checkPassword(password, stored) {
  if (typeof password !== 'string' || !password || password.length > 200) return false;
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(await scrypt(password, salt, 32), Buffer.from(hash, 'hex'));
}

// Why a share cannot be downloaded now, or undefined if it can.
function unavailable(share, now) {
  if (!share || share.state !== 'ready') return new AppError(404, 'not_found', 'This link does not exist or was withdrawn');
  if (share.expiresAt <= now) return new AppError(410, 'expired', 'This link has expired');
  if (share.downloadsUsed >= share.maxDownloads) return new AppError(410, 'used_up', 'This link has reached its download limit');
  return undefined;
}

module.exports = {
  LIMITS, UPLOAD_TYPE, AppError, readConfig, hashToken, randomId, sameSecret, cleanName, keyName, folder, newKey,
  checkRequest, storedFileProblem, hashPassword, checkPassword, unavailable,
};
