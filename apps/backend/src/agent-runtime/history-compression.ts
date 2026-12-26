import compression from 'compression';
import type { RequestHandler } from 'express';
import { constants } from 'node:zlib';
import { isClientRequest } from '../client-access/principal.js';

const HISTORY_PATH =
  /^\/api\/sessions\/\d+\/agents\/[^/]+\/(?:history|snapshot|subagents\/[^/]+\/history)(?:\?|$)/;

/** Compress transcript responses before they cross SSH or the paired TCP tunnel. */
export function createHistoryCompression(): RequestHandler {
  return compression({
    threshold: 2048,
    // Streaming zlib runs off the main thread. Favor latency over maximum ratio.
    level: constants.Z_BEST_SPEED,
    filter: (req, res) => {
      if (HISTORY_PATH.test(req.originalUrl))
        return compression.filter(req, res);
      // Streaming responses negotiate their own per-frame encoding.
      return (
        isClientRequest(req) &&
        req.headers['accept-encoding'] === 'gzip' &&
        res.statusCode === 200 &&
        res
          .getHeader('content-type')
          ?.toString()
          .startsWith('application/json') === true &&
        compression.filter(req, res)
      );
    },
  });
}
