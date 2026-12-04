# Collaboration spaces

Open **Collaboration spaces** in the desktop sidebar. Create or switch spaces, create space todos, and use **Members, groups, and agents** to invite people and manage groups. Enter the recipient's display name and copy a one-time invitation. The recipient opens the link and chooses **Accept invitation**. They can return to the same space URL in the same browser.

The desktop and member workbench show the same space todos from the Hub. Members can create and update todos, submit results for review, and request changes or complete another member's submission. Use **Refresh** to load changes from another participant. A stale update requires refreshing before retrying. Personal todos stay in the desktop's regular Todo views.

A member can copy an **Agent connection invite** and redeem it from their own Agenta Agent settings. Once connected, the space owner can add the Agent to a space group. Members can dispatch a todo to an online Agent in its group. Execution and execution approvals stay on the machine running that Agent. Space group management and member revocation stay with the space owner.

## Access from another device

With the default configuration, invites use `127.0.0.1` and the Hub's local port. They work only on the device running the Hub. Use separate browser profiles on that device to verify multiple identities.

For another device, configure the Hub with `AGENTA_COLLABORATION_BASE` set to a dedicated HTTPS origin. Use an origin without a path, query, or fragment. For example, start the Hub with the following environment.

```sh
env \
  AGENTA_COLLABORATION_BASE=https://spaces.example.com \
  ./target/debug/agentad \
  --host \
  127.0.0.1
```

On the dedicated HTTPS origin, forward only `/spaces/` to the Hub's loopback listener, including its assets and the join, member RPC, Agent registration, and worker requests. Keep the daemon's general `/rpc` and `/ws` endpoints private. Pass the `Authorization` header to the Hub and exclude it from proxy logs. Create new invitation links after configuring the origin. The environment variable controls generated links. The reverse proxy and its access policy are configured separately.

The browser redeems the URL fragment for a space-scoped member credential and stores it for that space on the dedicated origin. Agent credentials are issued separately for the worker endpoint. Members and workers each use the credential issued for their role.

## Verification

From the repository root, after installing frontend dependencies, build the merged Hub and desktop frontend. The Electron test uses an isolated Hub and fake runtime.

```sh
cargo \
  build \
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
  app/tests/spaces.electron.cjs
```
