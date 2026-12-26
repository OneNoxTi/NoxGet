'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { safeStorage } = require('electron');

const STORE_VERSION = 1;

function normalizeSession(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const accessToken = typeof value.accessToken === 'string' ? value.accessToken : '';
  const clientId = typeof value.clientId === 'string' ? value.clientId : '';
  const expiresAt = Number(value.expiresAt);

  if (!accessToken || !clientId || !Number.isFinite(expiresAt)) {
    return null;
  }

  return {
    version: Number(value.version) || STORE_VERSION,
    sessionId: typeof value.sessionId === 'string' && value.sessionId ? value.sessionId : null,
    clientId,
    flow: typeof value.flow === 'string' && value.flow ? value.flow : null,
    redirectUri: typeof value.redirectUri === 'string' ? value.redirectUri : '',
    scopes: Array.isArray(value.scopes) ? value.scopes.filter((scope) => typeof scope === 'string') : [],
    accessToken,
    refreshToken: typeof value.refreshToken === 'string' && value.refreshToken ? value.refreshToken : null,
    tokenType: typeof value.tokenType === 'string' ? value.tokenType : 'Bearer',
    expiresAt,
    userId: value.userId !== undefined && value.userId !== null ? String(value.userId) : null,
    clientName: typeof value.clientName === 'string' ? value.clientName : null,
    obtainedAt: Number(value.obtainedAt) || null,
    // Account fields fetched through /users and /subscription.
    countryCode: typeof value.countryCode === 'string' ? value.countryCode : null,
    email: typeof value.email === 'string' ? value.email : null,
    username: typeof value.username === 'string' ? value.username : null,
    firstName: typeof value.firstName === 'string' ? value.firstName : null,
    lastName: typeof value.lastName === 'string' ? value.lastName : null,
    subscription: typeof value.subscription === 'string' ? value.subscription : null,
    subType: typeof value.subType === 'string' ? value.subType : null,
    validUntil: typeof value.validUntil === 'string' ? value.validUntil : null,
    highestSoundQuality:
      typeof value.highestSoundQuality === 'string' ? value.highestSoundQuality : null,
    lastRefreshedAt: Number(value.lastRefreshedAt) || null,
  };
}

// TIDAL session storage.
class TokenStore {
  constructor(filePath, logger) {
    this.filePath = filePath;
    this.logger = logger;
    this._writeChain = Promise.resolve();
  }

  _enqueueWrite(task) {
    const run = this._writeChain.then(task, task);
    this._writeChain = run.catch(() => {});
    return run;
  }

  async isEncryptionAvailable() {
    if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
      return safeStorage.isAsyncEncryptionAvailable();
    }

    return safeStorage.isEncryptionAvailable();
  }

  async decrypt(data) {
    const buffer = Buffer.from(String(data), 'base64');

    if (typeof safeStorage.decryptStringAsync === 'function') {
      const { result } = await safeStorage.decryptStringAsync(buffer);

      return result;
    }

    return safeStorage.decryptString(buffer);
  }

  async encrypt(plainText) {
    if (typeof safeStorage.encryptStringAsync === 'function') {
      return safeStorage.encryptStringAsync(plainText);
    }

    return safeStorage.encryptString(plainText);
  }

  async load() {
    let raw;

    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger?.warn(`Failed to read the session file: ${error.message}`);
      }
      return null;
    }

    let envelope;

    try {
      envelope = JSON.parse(raw);
    } catch {
      this.logger?.warn('The session file is corrupted and will be ignored.');
      return null;
    }

    try {
      if (envelope?.encrypted) {
        if (!(await this.isEncryptionAvailable())) {
          this.logger?.warn('The session is encrypted but encryption is unavailable on this system.');
          return null;
        }

        const decrypted = await this.decrypt(envelope.data);

        return normalizeSession(JSON.parse(decrypted));
      }

      return normalizeSession(envelope?.session);
    } catch (error) {
      this.logger?.warn(`Failed to decrypt the stored session: ${error.message}`);
      return null;
    }
  }

  save(session) {
    return this._enqueueWrite(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });

      let envelope;

      if (await this.isEncryptionAvailable()) {
        const encrypted = await this.encrypt(JSON.stringify(session));
        envelope = { version: STORE_VERSION, encrypted: true, data: encrypted.toString('base64') };
      } else {
        this.logger?.warn('OS encryption is unavailable: the session will be stored in plain text.');
        envelope = { version: STORE_VERSION, encrypted: false, session };
      }

      const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;

      try {
        await fs.writeFile(tempPath, `${JSON.stringify(envelope)}\n`, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tempPath, this.filePath);
      } catch (error) {
        await fs.rm(tempPath, { force: true }).catch(() => {});
        throw error;
      }
    });
  }

  clear() {
    return this._enqueueWrite(() => fs.rm(this.filePath, { force: true }));
  }
}

module.exports = { TokenStore };
