import express, { type Request, type Response } from 'express';
import { statusSnapshot } from '../services';
import type { Auth, BlocklistControls, GatewayDiagnostics, IpDetails } from '../shared';

export function createStatusController({
  blocklist,
  ipDetails,
  auth,
  diagnostics,
}: {
  blocklist: BlocklistControls;
  ipDetails: IpDetails;
  auth: Auth;
  diagnostics: GatewayDiagnostics;
}) {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.get('/api/status.json', auth.requireUser, (request: Request, response: Response) => {
    response.json(statusSnapshot(blocklist, ipDetails, Boolean(request.user?.admin), diagnostics));
  });
  return router;
}
