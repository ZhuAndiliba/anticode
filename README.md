# Antigravity Desktop

An early, unofficial desktop client for the official Antigravity language server on your SSH hosts. Add remote project folders under each host, then chat with an Antigravity model in the context of a project. Responses stream over SSH; neither the language server nor your account token needs to run on the desktop.

## Install and try

The initial target is Linux x86-64. Install the `.deb` with `sudo apt install ./Antigravity*.deb`, run the executable AppImage, or launch the raw `antigravity-desktop` binary on a machine with GTK 3 and WebKitGTK 4.1 installed. OpenSSH (`ssh` and `ssh-keygen`) must be on your desktop's PATH.

1. Add an explicit alias to `~/.ssh/config`, for example:

   ```sshconfig
   Host dev-box
       HostName 192.0.2.10
       User developer
       Port 22
       IdentityFile ~/.ssh/id_ed25519
   ```

2. Verify the host key fingerprint with your administrator and connect once with `ssh dev-box` so OpenSSH records the key in `known_hosts`. The app refuses unknown or changed SSH host keys. Use an unencrypted identity file or unlock your key in `ssh-agent` before launching the app. Password auth, SSH host certificates, ProxyJump and ProxyCommand are not supported in this version. Aliases are listed from explicit `Host` lines in the top-level config; OpenSSH resolves settings for those aliases.
3. In the sidebar, add an **absolute path on that host** (for example, `/home/developer/repos/demo`). Select the project and choose **Connect to host**. The remote host needs Linux x86-64, access to the official Google download and Antigravity service, and `curl`, `tar`, `sha256sum`, `openssl` and Python 3.8+. SSH TCP forwarding to the host loopback must be permitted.
4. If prompted, choose **Open Google sign-in**. After signing in, copy the **full** `http://localhost:…/auth/callback?code=…&state=…` URL from the browser address bar, even if the page fails to load. Paste it into **Callback URL** for the same SSH host and choose **Complete sign-in**. Do not share or save that callback URL.
5. Pick an available model and send a message. Chats are scoped to a host and folder. The v1 transcript is in memory and does not survive a disconnect or app restart. Project paths are stored locally in the app's config directory.
6. Use the file icon in the top bar to open the remote explorer. Expand directories, open UTF-8 text files up to 2 MiB, and save changes with Ctrl+S or the save button. The explorer can create files and folders, rename them over SSH with GNU `mv` without overwriting existing entries, delete them with confirmation, and filter the entries already loaded. Symbolic links are not browsable.

On first connection the app installs the pinned Antigravity 2.40.0 language server in `~/.antigravity-desktop/` on the SSH host and verifies the binary's SHA-256 before executing it. The Rust client talks to a loopback HTTPS listener over `russh` direct TCP forwarding, trusts the certificate fetched through the verified SSH session, and keeps the CSRF token out of the WebView. Login uses the language server's stdin, and it stores the account token on that host. The app does not use `agy`, ACP, or official remote control.

On a new host, the standalone language server can bind its HTTPS port before it starts serving it. The app keeps stdin open for the OAuth callback and waits for that sign-in step before probing HTTPS.

## Build from source

Install Node.js 22.12+ and stable Rust. On Debian/Ubuntu:

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
npm ci
npm run tauri -- dev
```

`npm run tauri -- build` builds the Linux release binary at `src-tauri/target/release/antigravity-desktop` and packages under `src-tauri/target/release/bundle/`. Run `cargo test --manifest-path src-tauri/Cargo.toml` for Rust tests.

### Swarm board

Open **协作看板** in a connected project and describe a task to start the server's native Swarm. With an active Swarm, supply a member name and task to ask the coordinator to add a worker. The board refreshes the current project conversation, groups discovered members by language-server run status, and shows board messages observed in the coordinator's trajectory. Select a member to view their conversation or request cancellation of their running invocation.

The board covers the current project conversation in this desktop session. Idle does not mean completed, cancelling an invocation does not remove the member, and the board is not a full copy of the official sidecar: standalone LS 2.40.0 does not expose the sidecar board on the tested connection. The LS calls use version-specific private RPCs; see [the RPC inventory](docs/antigravity-ls-rpc.md). The app does not provide a plugin system.
