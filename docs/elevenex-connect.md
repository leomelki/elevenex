# Elevenex Connect

## Sign in once per machine

Select **Sign in** on Machines or in the workspace title bar on the computer that runs your agents. Continue with Google or GitHub in your system browser. Elevenex uses your computer's name and adds it to Machines automatically. Leave the app running and the computer awake.

If the browser doesn’t open, select **Copy sign-in link** after three seconds and paste it into a browser on the same computer. Keep this one-time link private.

On Machines, **Elevenex account** lists your other computers and servers. Choose an online row to open the remote workspace inside the desktop app. The title bar and Machines button take you back. Local and SSH cards keep their existing launch behavior.

Use an up-to-date Elevenex app on both computers. Account machines open the same workspace as SSH, including project setup, tasks, chat, approval prompts, terminals, files, apps and browser tools. Work runs as the user running Elevenex on the other computer. Connecting uses the host's running engine and needs no SSH login. SSH-specific setup, SSH agent forwarding and engine installation remain part of the SSH connection path.

Signing in makes this computer accessible from other desktop installations signed in to that account, including shell and file access. Only sign in on trusted computers. Keep the host app open. If a host predates the native bridge the app asks for an update.

**Account** opens your machine list. **Sign out on this computer** disconnects the computer and ends its outgoing connections. Offline sign-out invalidates the local credential but may leave a stale account entry. The desktop uses Electron's protected storage where available. Without protected storage the sign-in lasts until quit. Devices from the early preview must sign out and sign in again to enable outgoing connections.

## Servers without a display

Run the built host beside an existing, trusted loopback Elevenex backend. After `pnpm desktop:build`, start `node apps/desktop/dist/connect/server.js 11111 github` in an interactive terminal. Replace 11111 with the backend port. The other provider is `google`. Follow the one-time browser link printed on first use. Never forward that link. Whoever completes it first can register the machine. Once connected, subsequent starts reuse ~/.elevenex-device under the same OS account (mode 0600 on POSIX). Remove the server in Machines to revoke it. This entry point requires a local backend that accepts desktop workspace operations on loopback and returns its backend revision at /api/info. Features requiring a host-local desktop credential may be unavailable on standalone backends. The standalone host and backend must both stay running.

## Ownership and security

The browser has a dedicated Angular entry under apps/renderer/src/connect. Run `pnpm connect:build` after the desktop build. Deploy apps/renderer/out-tsc/connect to the web origin. The desktop main process owns enrollment, local credentials, relay URLs and backend selection. The renderer obtains stable device rows via connectDirectory and calls the existing selectEnvironment operation using a main-issued host ID. The main process resolves account destinations exclusively from the current signed-in directory. They never enter SSH configuration. Per-window navigation and forwards use a separate .connect settings file. Loading this file cannot open a machine. Desktop web-viewer operations remain available for compatibility.

The private account service handles OAuth with PKCE, browser-bound state, provider IDs and expiring HTTP-only cookies. Desktop generates a 256-bit device credential. A five-minute sign-in transaction binds its SHA-256 digest to a random loopback port and the operating system hostname. The browser redirects to a one-time loopback callback. Completion requires both the callback code and the original credential. A server without a display polls for completion using the original credential. No user copies or configures keys.

The account service issues a fresh ticket and secret per authorized connection. Only desktop registrations that proved control of the local callback can initiate outbound connections to other machines on their own account. Headless servers can receive connections only. Only the single-use ticket goes to stream.elevenex.app. A separate routing process verifies the ticket, and the computer redeems it over HTTPS with its own credential. Grants expire after 30 seconds. The computer connects outbound with a distinct routing token. The relay has no account database or OAuth secrets. Logout and removal close connections and periodic authorization checks catch missed invalidations.

The client and host exchange ephemeral P-256 public keys. HKDF-SHA-256 combines the connection secret, ECDH result and handshake transcript with distinct sender labels. Ordered AES-256-GCM records use a separate counter per direction. The client checks the encrypted host confirmation before sending workspace data. Browser credentials and session keys do not go into URLs or local storage.

The socket relay sees routing metadata, message sizes and timing. It can disrupt transport. The account service is trusted to authorize users and issue connection secrets. A compromised account, identity service, web build or root access to the shared deployment host can grant access. This custom protocol has not received an independent security audit. Independent infrastructure for web delivery and identity, provider MFA and security review are recommended before broad rollout.

## Native desktop transport

The account authority returns a desktop flag when the host redeems a single-use ticket. Only an authenticated native grant on protocol v2 can carry the full workspace. A relay-provided upgrade header cannot enable it. The encrypted greeting carries the bridge instance and backend revision. The desktop validates the revision over the authenticated /api/info path before publishing a ready scope. Older authorities must be upgraded before this flow is available.

The main process connects the same Wire and SocketChannels used for SSH to encrypted relay frames. One shared connection per destination carries multiple windows, each with its own backend scope and leases. A private loopback listener uses a random authorization header for each transport generation. The host resolves port zero to its own backend and adds its local credential only for engine-owned routes that require desktop access. Explicit service forwards and browser traffic use the existing loopback and public-destination restrictions.

The first backend bytes travel with the channel open, without waiting for a round trip. Socket credits, write pressure and bounded independent compression of large binary replies keep transfers from filling the connection queue. The desktop checks application readiness through the data path and tolerates late replies while data is moving. Network changes and wake events prompt a fresh check. A lost connection retries with jitter and a capped delay, fresh authorization and new traffic keys. The backend client discards stale scopes. Existing workspace stores reconcile state and resume streams. The transport never replays requests, prompts or terminal input.

Sign-out or removal retires shared connections. Temporary loss of directory presence alone leaves a working connection intact. There is no P2P or multi-region failover.

## Browser and earlier desktop clients

The limited viewer can read projects, active tasks and existing sessions and send text prompts. Browser grants cannot open the native bridge. The following operation protocol is retained for compatibility.


A new host advertises version 2 on upgrade. A desktop includes its fresh public key in the upgrade headers. The relay forwards that key to the host only for a desktop grant when both ends support v2. The host redeems the ticket with the separate account service and sends its public key and encrypted confirmation together. The key derivation binds the protocol version and both public keys. There is no early application data or reuse of traffic keys.

Desktop v2 uses one duplex socket with independent request IDs for interactive work and chat. The type and ID are inside the encrypted record. A chat watch starts at the client's applied cursor and permits one page of lookahead. Each subsequent cursor read returns one credit. Cancellation stops backend work and late frames are discarded. The host only repeats cursor reads. It never interprets a mutation as a watch.

The host projects navigation rows to IDs and names, requests deferred tool details, and compresses a response independently when useful. No credential, prompt request or previous response shares a compression dictionary. Large replies use authenticated 16 KiB chunks with a bounded acknowledgement window. The desktop limits both compressed and expanded reply sizes to 4 MiB. Progress extends the transfer deadline. Encrypted probes detect a silent path independently of whether a backend read is still pending.

A v1 relay, old host, old desktop or browser keeps the existing text protocol. It can use a separate socket for chat reads. A host supports eight client sockets. Presence indicates a live host connection, not backend readiness. Upgrade both desktop endpoints and the relay to use the binary protocol.
