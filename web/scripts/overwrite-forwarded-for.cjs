// Preloaded into the web server (`node --require`): replaces the client's X-Forwarded-For with
// the real socket address of every incoming request.
//
// Next (16) forwards /api/* to the backend through its rewrite proxy, which keeps a
// client-supplied X-Forwarded-For and only fills one in when it is missing. With the backend
// trusting this web container as a proxy (TRUST_PROXY), a client could pick its own
// rate-limit bucket. Run this only where the web server is the first hop (as in compose);
// behind another proxy it would hide the real client address.
// A --require preload must be CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const http = require('node:http');

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
  if (event === 'request' && req && req.headers && req.socket) {
    const addr = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (addr) req.headers['x-forwarded-for'] = addr;
    else delete req.headers['x-forwarded-for'];
  }
  return emit.call(this, event, req, ...rest);
};
