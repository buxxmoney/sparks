import { type SparksClient, createSparksClient } from "@sparks/api";
import { isDemoMode } from "./demo/mode";
import { getSelectedOrganization } from "./useOrganizationContext";

// The single, fully-typed oRPC client for the whole web app. Call procedures as
// `client.sites.list({ organizationId })` — inputs and outputs are type-checked
// against the server. The selected organization travels as a header on each call.
const api = createSparksClient({
  baseUrl: process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001",
  headers: () => {
    const orgId = getSelectedOrganization();
    const h: Record<string, string> = {};
    if (orgId) h["x-organization-id"] = orgId;
    return h;
  },
});

/**
 * On a /publicdemo route every call is answered in the browser from simulated
 * data instead (lib/demo/client.ts), so the same pages render the demo without a
 * session and without touching the API. The demo code is loaded only there.
 */
export const client: SparksClient = new Proxy(api, {
  get(target, namespace, receiver) {
    if (typeof namespace !== "string" || !isDemoMode()) {
      return Reflect.get(target, namespace, receiver);
    }
    return new Proxy(
      {},
      {
        get(_t, procedure) {
          return (input?: unknown) =>
            import("./demo/client").then((demo) =>
              demo.callDemo(namespace, String(procedure), input),
            );
        },
      },
    );
  },
});
