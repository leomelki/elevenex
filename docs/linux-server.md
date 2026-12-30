# A Linux server in Elevenex Connect

[Elevenex Connect](../apps/desktop/src/connect/README.md) lets the computers of your
account reach each other without SSH, open ports or a shared network. This is how a
Linux server becomes one of them. Every computer that you approve can then **read files
and run commands on the server as your user, also while you are logged out**. Use an
account of your own there, never root, and not one that several people share: whoever can
run programs as this user can also use the server's identity.

The service is part of the engine, `elevenex-engine connect …`. A server that you use
over SSH as well has one engine and one set of projects for both.

## What the server needs

- Linux on x64 or arm64, any distribution. Git, and the agents you want to use.
- The user manager of systemd, which starts the service. `systemctl --user status` says
  whether it works. Without `loginctl enable-linger <user>` it ends when you log out;
  an administrator may have to allow that.
- Outgoing HTTPS to `connect.elevenex.app`. No incoming port.

## From the desktop

1. Sign in to Connect in the app and connect to the server over SSH once. The
   connection has to work without questions, so add your key to an SSH agent.
2. Start the enrollment on that server. Sign in with **the same account** in the browser
   that opens, and check that the page shows the code of the app.
3. Compare the second code in the app with the one in your account, and approve.

The server makes its own key and never gets one from your computer. An account that has
no computer yet, another account, or a server that is part of an account already are
refused. Keep SSH: it is the way back in if something goes wrong.

## From a terminal

Download `elevenex-engine-linux-x64.gz` or `-arm64.gz` and its checksum from a
[release](https://github.com/leomelki/elevenex/releases), then:

```sh
sha256sum -c elevenex-engine-linux-x64.gz.sha256
gzip -d elevenex-engine-linux-x64.gz && chmod +x elevenex-engine-linux-x64
./elevenex-engine-linux-x64 connect enroll github    # or google
```

A checksum from the same place as the file only shows that the download is whole.

The engine asks before it changes anything, shows a link that you can open on any
computer you trust, and then a code to compare. The first computer of an account needs no
approval. For every other one, approve it on a computer that is part of the account, and
type the code you see there. It copies itself to `~/.elevenex/server`; you can delete the
download.

If the server was the first one, let the next computer in from here:

```sh
~/.elevenex/server/current/elevenex-engine connect approve
```

## Afterwards

- `systemctl --user status elevenex-connect.service` shows the service, and
  `journalctl --user -u elevenex-connect` what it said. It is only the door: the engine
  runs on its own, starts when somebody comes in, and stops ten minutes after nobody uses
  it any more.
- An app that connects over SSH brings newer engines, and the service uses the newest one.
  Connect itself brings none. If the two do not fit, the app says which side to update.
- `~/.elevenex/server/connect/identity` is the key of this server, readable only for your
  user. Treat backups of it like a password. If somebody else may have it, remove the
  server from the account on another computer.
- To leave the account and keep everything else:
  `~/.elevenex/server/current/elevenex-engine connect sign-out`. Without a network, remove
  the server on another computer as well.
- To remove Elevenex from the server:
  `~/.elevenex/server/current/elevenex-engine uninstall`. Projects and conversations stay
  unless you add `--with-data`.

Development engines have a home and a service of their own,
`~/.elevenex/server-dev/<number>` and `elevenex-connect-<number>.service`.
