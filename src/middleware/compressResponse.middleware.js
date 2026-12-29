const zlib = require('node:zlib');

const SMALLEST_WORTH_COMPRESSING = 1024;

/** Sends JSON replies compressed. A list of records shrinks to about a tenth. */
function compressResponse(req, res, next) {
  const send = res.send.bind(res);
  res.send = (body) => {
    const type = String(res.getHeader('Content-Type') || '');
    if (typeof body !== 'string' || !type.startsWith('application/json') || res.headersSent
      || res.getHeader('Content-Encoding') || res.statusCode === 204 || res.statusCode === 304) return send(body);
    res.vary('Accept-Encoding');
    if (!req.acceptsEncodings('gzip') || body.length < SMALLEST_WORTH_COMPRESSING || req.method === 'HEAD') return send(body);

    zlib.gzip(body, { level: 5 }, (error, compressed) => {
      if (res.headersSent) return;
      if (error) { send(body); return; }
      res.setHeader('Content-Encoding', 'gzip');
      send(compressed);
    });
    return res;
  };
  next();
}

module.exports = { compressResponse };
