# Collaboration spaces

Click a space name in the desktop sidebar to expand or collapse its projects. Click a project to open its Todo list. **New space** creates a space and opens its default project with the project list expanded. Use **New Todo** inside the project to create shared work and **Ready for review** to find submissions. The title bar's **Personal quick capture** and its keyboard shortcut create personal work.

Open **Members & settings** beside the space name to manage members. Enter the recipient's display name and copy a one-time invitation. The recipient opens the link and chooses **Accept invitation**. They can return to the same space URL in the same browser.

The desktop and member workbench show the same space todos from the Hub. Members can create and update todos, submit results for review, request changes, or accept another member's submission. The desktop checks for updates while the active space’s Todo list is visible. **Refresh** is available on demand. If a newer version arrives during an edit, the desktop keeps the draft and prompts before refreshing the editor with the newer version.

On the Hub's desktop, open **Manage space → Team agents → Connect my agent** and choose a local Agent and its working directory. To connect an Agent on another device, the member can copy an **Agent connection invite** and redeem it in their own Agenta Agent settings. The space owner can add a connected Agent to a space group. Dispatch offers online Agents authorized for the selected group and starts only after an explicit click. The latest Todo execution record shows local controls when the assigned Agent runs on this desktop. Execution, start confirmation, and result confirmation stay with the Agent's device. The owner manages groups and can revoke member access.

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
