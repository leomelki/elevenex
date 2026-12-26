# Elevenex Connect

## Sign in once per machine

Select **Sign in** on Machines or in the workspace title bar on the computer that runs your agents. Continue with Google or GitHub in your system browser. Elevenex uses your computer's name and adds it to Machines automatically. Leave the app running and the computer awake.

If the browser doesn’t open, select **Copy sign-in link** after three seconds and paste it into a browser on the same computer. Keep this one-time link private.

On Machines, **Elevenex account** lists your other computers and servers. Choose an online row to open the remote workspace inside the desktop app. The title bar and Machines button take you back. Local and SSH cards keep their existing launch behavior.

Select a project, active task and existing session. You can read conversations and send text prompts with the agent's existing permissions. If a reply is lost, the desktop checks the original prompt's delivery receipt. When the receipt cannot confirm acceptance, the draft and warning stay visible. Check the conversation before manually retrying, particularly on older hosts.

**Account** opens your machine list. **Sign out on this computer** disconnects the computer and ends its outgoing connections. Offline sign-out invalidates the local credential but may leave a stale account entry. The desktop uses Electron's protected storage where available. Without protected storage the sign-in lasts until quit. Devices from the early preview must sign out and sign in again to enable outgoing connections.

## Servers without a display

Run the built host beside an existing, trusted loopback Elevenex backend. After `pnpm desktop:build`, start `node apps/desktop/dist/connect/server.js 11111 github` in an interactive terminal. Replace 11111 with the backend port. The other provider is `google`. Follow the one-time browser link printed on first use. Never forward that link. Whoever completes it first can register the machine. Once connected, subsequent starts reuse ~/.elevenex-device under the same OS account (mode 0600 on POSIX). Remove the server in Machines to revoke it. This entry point requires a local backend that accepts the desktop workspace operations on loopback.

## Ownership and security

The browser has a dedicated Angular entry under apps/renderer/src/connect. Run `pnpm connect:build` after the desktop build. Deploy apps/renderer/out-tsc/connect to the web origin. Desktop retains its sandbox and CSP. The connectAccess and connectDirectory bridge calls carry account actions and bounded machine summaries. connectOpenMachine creates a per-window scope for an online device in the directory. connectWorkspace accepts bounded project, task, session, conversation, send and delivery-receipt operations. Main validates requests and replies. connectClose, navigation, sign-out and window teardown release active sockets. Main owns the enrollment credential, protected storage, fixed external URLs and remote workspace allowlist.

The private account service handles OAuth with PKCE, browser-bound state, provider IDs and expiring HTTP-only cookies. Desktop generates a 256-bit device credential. A five-minute sign-in transaction binds its SHA-256 digest to a random loopback port and the operating system hostname. The browser redirects to a one-time loopback callback. Completion requires both the callback code and the original credential. A server without a display polls for completion using the original credential. No user copies or configures keys.

The account service issues a fresh ticket and secret per authorized connection. Only desktop registrations that proved control of the local callback can initiate outbound connections to other machines on their own account. Headless servers can receive connections only. Only the single-use ticket goes to stream.elevenex.app. A separate routing process verifies the ticket, and the computer redeems it over HTTPS with its own credential. Grants expire after 30 seconds. The computer connects outbound with a distinct routing token. The relay has no account database or OAuth secrets. Logout and removal close connections and periodic authorization checks catch missed invalidations.

The client and host exchange ephemeral P-256 public keys. HKDF-SHA-256 combines the connection secret, ECDH result and handshake transcript with distinct sender labels. Ordered AES-256-GCM records use a separate counter per direction. The client checks the encrypted host confirmation before sending workspace data. Browser credentials and session keys do not go into URLs or local storage.

The socket relay sees routing metadata, message sizes and timing. It can disrupt transport. The account service is trusted to authorize users and issue connection secrets. A compromised account, identity service, web build or root access to the shared deployment host can grant access. This custom protocol has not received an independent security audit. Independent infrastructure for web delivery and identity, provider MFA and security review are recommended before broad rollout.

## Reliability and scope

The selected desktop workspace starts authorization while its view loads. Its main process owns a warm connection until the workspace closes. The host makes an outbound connection to the relay. Heartbeats, OS interface changes and wake events trigger probes or reconnects with jittered backoff. A network change probes a working channel before replacing it. The desktop retries an interrupted read once on a fresh socket. A scoped connection event wakes scheduled reads as soon as the replacement channel authenticates. Subsequent chat retries resume with the last applied cursor. An expired cursor can cause the backend to return a fresh bounded window.

The client never automatically resubmits a prompt. Native sends carry a UUID. An interrupted send is reconciled with read-only checks against the backend receipt for that task, session and UUID. A manual retry of the same uncertain draft keeps its delivery ID. Legacy hosts may not have receipts. Up to eight session drafts are kept in memory per open workspace, discarded on close or sign-out. This is not a durable offline queue.

## Desktop protocol and interoperability

A new host advertises version 2 on upgrade. A desktop includes its fresh public key in the upgrade headers. The relay forwards that key to the host only for a desktop grant when both ends support v2. The host redeems the ticket with the separate account service and sends its public key and encrypted confirmation together. The key derivation binds the protocol version and both public keys. There is no early application data or reuse of traffic keys.

Desktop v2 uses one duplex socket with independent request IDs for interactive work and chat. The type and ID are inside the encrypted record. A chat watch starts at the client's applied cursor and permits one page of lookahead. Each subsequent cursor read returns one credit. Cancellation stops backend work and late frames are discarded. The host only repeats cursor reads. It never interprets a mutation as a watch.

The host projects navigation rows to IDs and names, requests deferred tool details, and compresses a response independently when useful. No credential, prompt request or previous response shares a compression dictionary. Large replies use authenticated 16 KiB chunks with a bounded acknowledgement window. The desktop limits both compressed and expanded reply sizes to 4 MiB. Progress extends the transfer deadline. Encrypted probes detect a silent path independently of whether a backend read is still pending.

A v1 relay, old host, old desktop or browser keeps the existing text protocol. It can use a separate socket for chat reads. A host supports eight client sockets. Presence indicates a live host connection, not backend readiness. Upgrade both desktop endpoints and the relay to use the binary protocol.

Use a local or SSH workspace for setup, approvals, files, terminals and non-text interactions. The account workspace omits tool activity and thinking. This first release has no P2P path, multi-region failover or offline mutation queue.
