# Todo sharing and joint acceptance

The local Agenta owner can grant one browser identity access to one Todo. In **Overview → Share Todo**, enter the shared title and goal, review the criteria, and create a one-time link. Open the link in a second browser profile and explicitly accept it. The invitation and redeemed access expire on the date shown in the owner panel. The owner can revoke both at any time. Archiving also revokes access.

**Require joint acceptance** is an explicit choice when creating the invite. It remains in force after expiry or revocation. Create a replacement reviewer invitation to continue. View-only invitations leave the existing solo workflow in place.

To request a review, publish the criteria and selected evidence from the same panel. Agenta uses the latest eligible completion submission, or creates a completion card when the owner publishes without an eligible submission. The collaborator can approve or request changes with feedback. The owner reviews that same publication in the existing acceptance card and chooses **Complete acceptance**. A new submission, edited criteria, or new publication requires a fresh reviewer vote. The existing pending action and the two actor decisions are recorded in SQLite. A return invalidates the published decision. The shared page's **Refresh** button loads the latest state.

The shared page exposes only the chosen title, goal and evidence, published criteria, numeric progress, and the acceptance state. The browser's credential is issued at redemption and applies only to that grant. Invitations travel in URL fragments. Both credentials are stored as digests in SQLite, and the accepted browser stores its own bearer credential locally. The deployment's local owner is the owner identity. A recipient's identity is bound to the redeemed grant.

## Network access

By default, the link uses the daemon's loopback address and port. This supports two browser profiles on the same Mac. Keep the same daemon port across restarts. For another device, supply `AGENTA_COLLABORATION_BASE` with a dedicated HTTPS origin and arrange private HTTPS forwarding of only `/collaboration/` to the loopback daemon. The forwarding service should omit Authorization headers from logs and require the intended private network or access policy. Links can be created from the local owner app using that configured origin. This setting generates links. It starts no forwarding service and makes no firewall changes.

## Verification

Run from the repository root after installing frontend dependencies.

```sh
cargo build \
  -p \
  agentad

npm \
  --prefix \
  app \
  run \
  build

env \
  -u \
  ELECTRON_RUN_AS_NODE \
  AGENTA_AGENTAD_BIN="$PWD/target/debug/agentad" \
  ./app/node_modules/.bin/electron \
  app/tests/todoShare.electron.cjs
```
