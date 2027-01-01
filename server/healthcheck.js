// Asks this machine's own Harmonize whether it answers. Used by the container's
// health check, so that needs no extra tools: `node server/healthcheck.js`.
// Any answer from the server counts, a refusal included: it is up.

import http from 'node:http';
import https from 'node:https';

const secure = Boolean(process.env.TLS_CERT && process.env.TLS_KEY);
const port = Number(process.env.PORT ?? 4517);
// The certificate is for the name people use, not for 127.0.0.1, so it is not checked here.
const options = { host: '127.0.0.1', port, path: '/favicon.svg', method: 'HEAD', timeout: 4000, rejectUnauthorized: false };

const req = (secure ? https : http).request(options, (res) => {
  res.resume();
  process.exit(res.statusCode < 500 ? 0 : 1);
});
req.on('timeout', () => req.destroy(new Error('no answer in time')));
req.on('error', (err) => {
  console.error(`Harmonize did not answer on port ${port}: ${err.message}`);
  process.exit(1);
});
req.end();
