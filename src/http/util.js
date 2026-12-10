// HTTP helpers: JSON in, JSON out, and errors in the shape the firmware reads: { error, code }.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (code, message) => new HttpError(400, code, message);

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}

export function sendError(res, error) {
  sendJson(res, error.status, { error: error.message, code: error.code });
}

/** Reads a JSON object body, refusing anything larger than `limit` bytes. */
export function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) {
      reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', `The body is larger than ${limit} bytes`));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', `The body is larger than ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          reject(badRequest('MALFORMED_JSON', 'The body must be a JSON object'));
          return;
        }
        resolve(body);
      } catch {
        reject(badRequest('MALFORMED_JSON', 'The body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export const DEVICE_ID = /^[A-Za-z0-9_-]{1,31}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireString(body, field, pattern) {
  const value = body[field];
  if (value === undefined || value === null) throw badRequest('MISSING_FIELD', `Missing field: ${field}`);
  if (typeof value !== 'string' || (pattern && !pattern.test(value))) {
    throw badRequest('INVALID_FIELD', `Invalid field: ${field}`);
  }
  return value;
}
