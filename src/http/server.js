// The HTTP server: a tiny router over node:http (no framework needed for a handful of routes).

import { createServer } from 'node:http';
import { HttpError, sendError, sendJson } from './util.js';

export function createHttpServer({ exact, patterns, health, log }) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const key = `${req.method} ${url.pathname}`;
    try {
      if (key === 'GET /api/health') {
        sendJson(res, 200, health());
        return;
      }
      const handler = exact[key];
      if (handler) {
        await handler(req, res, [], url);
        return;
      }
      for (const [method, pattern, route] of patterns) {
        const match = req.method === method && pattern.exec(url.pathname);
        if (match) {
          await route(req, res, match.slice(1).map(decodeURIComponent), url);
          return;
        }
      }
      throw new HttpError(404, 'NOT_FOUND', `No route for ${req.method} ${url.pathname}`);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendError(res, error);
        if (error.status === 413) res.once('finish', () => req.destroy());
        return;
      }
      log.error(`http: ${key} failed: ${error.stack || error.message}`);
      sendJson(res, 500, { error: 'Internal error', code: 'INTERNAL' });
    }
  });
}
