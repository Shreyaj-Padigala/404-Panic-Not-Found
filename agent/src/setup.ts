// Ensures the runtime's SpacetimeDB identity is an approved service account.
import { config } from './config.ts';
import { stdb } from './stdb.ts';

export async function ensureServiceAccess(): Promise<void> {
  await stdb.init();
  if (await stdb.isAuthorized()) return;
  await stdb.call('request_service_access', ['agent-runtime']);
  console.log(`
This agent runtime (identity ${stdb.identity}) needs one-time approval.
In another terminal run:

  spacetime sql ${config.STDB_DB} "SELECT request_id, label FROM service_access_request"
  spacetime call ${config.STDB_DB} approve_service_access <request_id>

Waiting for approval...`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    if (await stdb.isAuthorized()) {
      console.log('Approved — the runtime is now a service account.');
      return;
    }
  }
}
