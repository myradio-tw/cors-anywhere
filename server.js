'use strict';
const { createServer } = require('./lib/restricted-proxy');
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8081);
const origins = (process.env.CORSANYWHERE_WHITELIST || '').split(',').map((x) => x.trim()).filter(Boolean);
if (!origins.length) throw new Error('CORSANYWHERE_WHITELIST must not be empty.');
createServer({ origins }).listen(port, host, () => {
  console.log('Restricted API proxy listening on ' + host + ':' + port);
});
