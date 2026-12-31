import lodash from 'lodash';
import { protocols } from '../services';
import { UUID_SOURCE } from '../schema';

const tunnelPath = new RegExp(`^/([a-z]+)/(${UUID_SOURCE})$`);

export function parseTunnelPath(path: string) {
  const match = tunnelPath.exec(path);
  return match && lodash.includes(protocols, match[1]) ? { protocol: match[1], credential: match[2] } : null;
}
