# Get started on your phone

The iOS and Android apps use **Elevenex Connect** only. The phone opens a
running, shared desktop or [server](linux-server.md). There’s no machine
address to enter and no SSH setup.

## Open your first machine

1. On the desktop, choose **Machines → Sign in**. Compare the browser code
   before signing in. To give approved devices shell access as you, choose
   **Add this computer**, then **Allow remote access**. Keep the computer
   awake and Elevenex running.
2. Install a local build for [Android](../apps/android/README.md#install-a-debug-build)
   or [iOS](../apps/ios/README.md#build-the-native-app). In **Machines**, use
   the **same provider and account**. Google and GitHub are separate even
   with the same email. Read the code, tap **Open browser** and sign in only
   if it matches at `connect.elevenex.app`. Return to Elevenex.
3. If prompted, open **Machines → Review access → Review** on an approved
   desktop. Compare the **second code** on both devices. Approval lets the
   phone run commands on all shared machines and approve other devices.
   Deny unexpected requests or mismatches. If you trust the request and all
   groups match, tap **Codes match · Confirm device** on iOS or
   **Codes match · Confirm phone** on Android. Choose **Codes match · Approve**
   on the desktop only if you want to grant access.
4. Tap the online machine. Your first visit starts on **Desk**.

## Try it without an account

After [desktop setup](../apps/desktop/README.md#run), run `pnpm phone:preview`
from the repository root. Open [the sample workspace](http://127.0.0.1:4310/phone)
on that computer. Type a draft in **Threads → Retry failed payments**. Open
the maps question in **Desk → Needs you**. Choose **Entire cities**, then
**Use “Entire cities”**. Tap **Threads** once to see your draft. Stop with Ctrl+C.

## Work across projects

1. On Desk, tap **+** (**New work**). Write “Prevent duplicate charges on
   retry.” Choose your payments project and repository. Check **Task and
   branch**, select **One agent** and tap **Start task**. On an empty machine,
   first use **Projects → Create project**.
2. Leave “Test a timeout after charging” unsent. Tap **Threads** again,
   filter by **Running** and open a maps project chat. Where supported,
   **Steer** redirects the current turn. **Queue** sends a follow-up later.
3. Answer a maps question in **Desk → Needs you**. For team work, choose
   **A lead with a team** on a new branch in New work, review **Team options**
   and tap **Start lead**. Follow the lead's **Team** and **Replies** on Desk.
4. To find a nested worker, open the project and task in **Projects**.
   Under **Conversations**, tap **Show nested** below the parent.
5. In **Tools**, use **Change task** if needed to return to payments.
   Review **Changes**, edit and save in **Files**, or read a report in
   **Artefacts**. In **Git → Prepare commit**, select files, enter a message
   and tap **Review commit**. Pushing is separate.
6. Open **Threads**. Tap it again if a chat is open. Choose **Drafts** and reopen
   the payments chat to finish your follow-up.

### Bring evidence into a draft

| Tool | Action |
| --- | --- |
| Files | Place the cursor or select text, then **File actions → Add to chat**. |
| Changes | Tap **Ask about hunk**. |
| Artefacts | Open a saved version. Use **Add to chat** or **Ask about selection**. |
| Browser | On a page you control, tap **Select part of page for chat**, draw a box and choose **Review image**. |

Choose an existing chat **in this task**. Check the draft and any sensitive
details. For text, **Preview and include excerpt** is optional. Tap **Add to
draft** and use **Edit reference** to revise it. For Browser, **Add to draft**
uploads the still image immediately. Live element pins require desktop.
Only **Send message** or **Queue** submits the [draft context](../apps/renderer/src/app/phone/context/README.md).

Saved HTML can show sections, tables, pictures and internal links. Scripts,
forms and frames stay inactive. Use **Contents** or **View source** for missing
details. Run scripts in **Terminal**. In **Apps**, review the requested program
and arguments before choosing **Launch**.

## Save a copy on your phone

In the Connect app, open **Tools → Artefacts** and check the version. **Save to Files**
copies the whole text, Markdown or chart source as UTF-8 `.txt` (up to 512 KiB).
HTML, bundles and pictures stay in the reader.

In **Tools → Browser**, take control of the tab and choose **Review download**.
Check the name, original site and byte count. The type is unverified. Only save
files you trust. **Save to Files** proposes a `.bin` copy (1 byte to 32 MiB).
The browser keeps its copy until it expires or you confirm **Discard download…**.
Discard removes the browser copy for everyone in this task.

Review the phone’s confirmation and choose a destination. **Cancel save** stops
the handoff where possible. If the result is unclear, use **Check status** and
look in Files before starting again. Older hosts and the HTTPS interface
require the desktop for saving downloads.

## Recover or sign out

- **Offline or missing** — Check your connection, host sharing and account.
  Keep the host awake and refresh **Machines**.
- **Older host** — If Threads shows only the current task page, browse
  **Projects** or update Elevenex on the host for full search.
- **Access denied** — Check the phone under **Account** or **Review access**
  on an approved desktop. For a single blocked tool, check its permissions
  on the host.
- **Interrupted action** — Reopen the machine. Check **Projects**, **Check
  delivery** in chat, the file, Git status or command output. Never repeat an
  uncertain action. **Retry save** only retries device storage. Copy unsaved
  text before leaving if a warning persists.
- **Switch machines** — On Desk tap the machine name, then **Back to Machines**.
  **Disconnect workspace** also retains sign-in and [saved writing](phone.md#resume-writing-in-connect).
  Recheck attachments and references after reopening.
- **Devices and lock** — On Machines, use the iOS person icon (**Account and
  privacy**) for devices and **Lock Elevenex**. Android has **Account** (or
  **Account · Review requests**) for devices and **Privacy → App lock** under
  the shield.
- **Sign out** — Save your work. **Account → Sign out** removes local access and drafts.
  If interrupted or offline, check the device on an approved desktop and
  choose **Revoke…** if it remains. **Stop sharing** ends incoming Connect
  access to that computer for everyone.

[Phone commands](phone.md) · [Connect security](phone-connect.md) ·
[Optional HTTPS for web browsers](phone-host.md)
