'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const selfsigned = require('selfsigned');

async function ensureLoopbackCertificate({ host, cacheDir, logger }) {
  const safeHost = host.replace(/[^A-Za-z0-9.-]/g, '_');
  const keyPath = path.join(cacheDir, `loopback-${safeHost}.key.pem`);
  const certPath = path.join(cacheDir, `loopback-${safeHost}.crt.pem`);

  try {
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    }
  } catch (error) {
    logger?.warn(`Failed to read the cached certificate: ${error.message}`);
  }

  const altNames = [{ type: 2, value: 'localhost' }];

  if (net.isIP(host)) {
    altNames.push({ type: 7, ip: host });
  }

  const pems = await selfsigned.generate([{ name: 'commonName', value: host }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000),
    extensions: [{ name: 'subjectAltName', altNames }],
  });

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(keyPath, pems.private, { mode: 0o600 });
  fs.writeFileSync(certPath, pems.cert, 'utf8');
  logger?.info(`Generated a self-signed certificate for ${host}`);

  return { key: pems.private, cert: pems.cert };
}

class LoopbackError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LoopbackError';
    this.code = code;
  }
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
}

function renderPage({ heading, text, accent }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NoxGet — ${escapeHtml(heading)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #12151c; color: #e6e9ef; font-family: "Segoe UI", system-ui, sans-serif; }
  .card { max-width: 32rem; margin: 1.5rem; padding: 2.5rem; border-radius: 16px; background: #1a1f2b; border: 1px solid rgba(255, 255, 255, 0.08); text-align: center; }
  h1 { margin: 0 0 0.75rem; font-size: 1.5rem; color: ${accent}; }
  p { margin: 0; color: #8b93a7; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(text)}</p>
  </div>
</body>
</html>`;
}

// Local HTTP(S) server that receives the TIDAL OAuth redirect.
class LoopbackServer {
  constructor({ scheme, host, port, path: callbackPath, certCacheDir, logger, expectedState = null }) {
    this.scheme = scheme;
    this.host = host;
    this.port = port;
    this.callbackPath = callbackPath;
    this.certCacheDir = certCacheDir;
    this.logger = logger;

    this.server = null;
    this.timer = null;
    this.closeTimer = null;
    this.settled = false;
    this.settleError = null;
    this.settleResult = null;
    this.expectedState = expectedState;

    this.pending = new Promise((resolve, reject) => {
      this.resolvePending = resolve;
      this.rejectPending = reject;
    });

    this.pending.catch(() => {});
  }

  get redirectUri() {
    return `${this.scheme}://${this.host}:${this.port}${this.callbackPath}`;
  }

  async start() {
    const handler = (request, response) => this.handleRequest(request, response);

    if (this.scheme === 'https') {
      const certificate = await ensureLoopbackCertificate({
        host: this.host,
        cacheDir: this.certCacheDir,
        logger: this.logger,
      });

      this.server = https.createServer({ key: certificate.key, cert: certificate.cert }, handler);
    } else {
      this.server = http.createServer(handler);
    }

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.removeListener('listening', onListening);

        if (error.code === 'EADDRINUSE') {
          reject(
            new LoopbackError(
              'PORT_IN_USE',
              `Port ${this.port} is busy. Close the program that uses it or change the redirect URI in the settings.`,
            ),
          );
          return;
        }

        reject(error);
      };

      const onListening = () => {
        this.server.removeListener('error', onError);
        resolve();
      };

      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.port, this.host);
    });

    this.logger?.info(`Waiting for the redirect on ${this.redirectUri}`);

    return this;
  }

  waitForCode({ timeoutMs, expectedState }) {
    if (expectedState !== undefined && expectedState !== null) {
      this.expectedState = expectedState;
    }

    if (this.settled) {
      let settledPromise;

      if (this.settleError) {
        settledPromise = Promise.reject(this.settleError);
      } else if (this.expectedState && this.settleResult?.state !== this.expectedState) {
        settledPromise = Promise.reject(
          new LoopbackError('INVALID_STATE', 'The TIDAL response failed the security check (state).'),
        );
      } else {
        settledPromise = Promise.resolve(this.settleResult);
      }

      settledPromise.catch(() => {});

      return settledPromise;
    }

    this.timer = setTimeout(() => {
      this.fail(
        new LoopbackError('LOGIN_TIMEOUT', 'Timed out waiting for the TIDAL sign-in. Try signing in again.'),
      );
    }, timeoutMs);

    return this.createWaitPromise();
  }

  createWaitPromise() {
    const result = this.pending.then((params) => {
      if (this.expectedState && params.state !== this.expectedState) {
        throw new LoopbackError('INVALID_STATE', 'The TIDAL response failed the security check (state).');
      }

      return params;
    });

    // The callback may arrive before the caller starts awaiting the promise:
    // mark it as handled so Node does not kill the process on an unhandled rejection.
    result.catch(() => {});

    return result;
  }

  cancel(code = 'USER_CANCELLED', message = 'Sign-in cancelled.') {
    this.fail(new LoopbackError(code, message));
  }

  handleRequest(request, response) {
    let requestUrl;

    try {
      requestUrl = new URL(request.url || '/', `${this.scheme}://${this.host}:${this.port}`);
    } catch {
      this.respond(response, 400, 'Bad request', 'The URL could not be parsed.');

      return;
    }

    if (requestUrl.pathname !== this.callbackPath) {
      this.respond(response, 404, 'Not found', 'This address is not used by the application.');
      this.logger?.warn(`Request to an unknown path ${requestUrl.pathname}`);

      return;
    }

    const params = Object.fromEntries(requestUrl.searchParams.entries());

    if (!params.code && !params.error) {
      this.respond(response, 400, 'Bad response', 'The TIDAL response has no authorization code.');

      return;
    }

    if (this.expectedState && params.state !== this.expectedState) {
      this.respond(
        response,
        400,
        'Verification failed',
        'The state parameter did not match the expected value. Try signing in again.',
        () => this.fail(new LoopbackError('INVALID_STATE', 'The state parameter did not match the expected value.')),
      );
      this.logger?.warn('Received a redirect with a wrong state');

      return;
    }

    if (params.error) {
      const description = params.error_description || params.error;

      this.respond(
        response,
        200,
        'Sign-in denied',
        description,
        () => this.fail(new LoopbackError('OAUTH_ERROR', `TIDAL denied the authorization: ${description}`)),
      );
      this.logger?.warn(`TIDAL returned an authorization error: ${description}`);

      return;
    }

    this.respond(
      response,
      200,
      'Done',
      'Signed in. Return to the NoxGet app - you can close this window.',
      () => this.succeed({ code: params.code, state: params.state || null }),
    );
  }

  respond(response, statusCode, heading, text, onFlushed) {
    if (response.writableEnded) {
      onFlushed?.();
      return;
    }

    const body = renderPage({
      heading,
      text,
      accent: statusCode >= 400 ? '#ff7a7a' : '#4dd4ac',
    });

    if (onFlushed) {
      let called = false;
      const done = () => {
        if (called) return;
        called = true;
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
        onFlushed();
      };
      response.once('finish', done);
      response.once('close', done);
      clearTimeout(this.closeTimer);
      this.closeTimer = setTimeout(done, 250);
    }

    response.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    response.end(body);
  }

  succeed(params) {
    if (this.settled) {
      return;
    }

    this.settled = true;
    this.settleResult = params;
    clearTimeout(this.timer);
    this.timer = null;
    this.resolvePending(params);
    this.close();
  }

  fail(error) {
    if (this.settled) {
      return;
    }

    this.settled = true;
    this.settleError = error;
    clearTimeout(this.timer);
    this.timer = null;
    this.rejectPending(error);
    this.close();
  }

  close() {
    clearTimeout(this.timer);
    this.timer = null;
    clearTimeout(this.closeTimer);
    this.closeTimer = null;

    if (!this.server) {
      return;
    }

    const server = this.server;
    this.server = null;

    server.close();
    server.closeAllConnections?.();
  }
}

module.exports = { LoopbackServer };
