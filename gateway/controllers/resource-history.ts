import express, { type Request, type Response } from 'express';
import lodash from 'lodash';
import createError from 'http-errors';
import { getResourceRecordingError } from '../services';
import { RESOURCE_RANGE } from '../shared';
import type { Auth, ResourceHistory } from '../shared';

export function createResourceHistoryController({
  resourceHistory,
  auth,
}: {
  resourceHistory: ResourceHistory;
  auth: Auth;
}) {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.get('/api/resource-history', auth.requireUser, async (request: Request, response: Response) => {
    if (!resourceHistory) throw createError(503, 'Resource history is unavailable');
    const { range } = request.query;
    let rangeText: string = RESOURCE_RANGE.H1;
    if (range !== undefined) rangeText = lodash.isString(range) ? range : String(range);
    const history = await resourceHistory.read(rangeText);
    response.json({ ...history, recordingError: getResourceRecordingError() });
  });
  return router;
}
