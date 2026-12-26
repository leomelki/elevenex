import { interceptProcessStreams } from './backend-logs/log-interceptor.js';
interceptProcessStreams();

// Suppress git's optional index-lock acquisitions (background refreshes during
// `git status`, fsmonitor extension writes, etc.) so concurrent reads from this
// backend never race a foreground write that holds `.git/index.lock`. Mandatory
// locks for commit/merge/etc. are unaffected. Inherited by all child processes.
process.env.GIT_OPTIONAL_LOCKS = '0';

import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { ClientSessions } from './client-access/session.service.js';
import {
  ClientErrorFilter,
  createClientIngress,
  isClientRequest,
} from './client-access/ingress.js';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { TaskAppGateway } from './task-apps/task-app.gateway.js';
import { TaskAppController } from './task-apps/task-app.controller.js';
import { RuntimeBrowserController } from './desktop-browser/runtime-browser.controller.js';
import { RuntimeBrowserStream } from './desktop-browser/runtime-stream.js';

import { TerminalGateway } from './terminal/terminal.gateway.js';
import { UserTerminalGateway } from './user-terminal/user-terminal.gateway.js';
import { FileChangeGateway } from './file-watcher/file-change.gateway.js';
import { ClaudeHooksGateway } from './claude-hooks/claude-hooks.gateway.js';
import { ClaudeRuntimeGateway } from './claude-runtime/claude-runtime.gateway.js';
import { ClaudeTerminalTranscriptMirrorGateway } from './claude-runtime/claude-terminal-transcript-mirror.gateway.js';
import { AgentRuntimeGateway } from './agent-runtime/agent-runtime.gateway.js';
import { createHistoryCompression } from './agent-runtime/history-compression.js';
import { BackendLogsGateway } from './backend-logs/backend-logs.gateway.js';
import { ServerConnectionGateway } from './server-connection/server-connection.gateway.js';
import { ClaudeRuntimeService } from './claude-runtime/claude-runtime.service.js';
import { RuntimeControlService } from './runtime-control/runtime-control.service.js';
import { ElevenexMcpHttpTransport } from './mcp/transport/elevenex-mcp-http.transport.js';
import { McpAgentEndpointService } from './mcp/transport/mcp-agent-endpoint.service.js';
import { AgentChannelGateway } from './mcp/human-channel/agent-channel.gateway.js';
import { DesktopPortForwardingGateway } from './mcp/port-forwarding/desktop-port-forwarding.gateway.js';
import { CookieProxyService } from './plannotator/cookie-proxy.service.js';
import * as http from 'http';
import type { Request, Response } from 'express';
import { createEdgeProxyServer } from './proxy/edge-proxy.server.js';
import { DesktopTerminalGateway } from './user-terminal/stream/desktop-terminal.gateway.js';
import {
  getEdgeProxyUpstreamOrigin,
  getElevenexBindHost,
  getElevenexProxyPort,
} from './config/ports.js';
import { chmod } from 'fs/promises';
import {
  claimWindowsBackend,
  listenWindowsDesktop,
} from './config/windows-desktop-pipe.js';
import { isAbsolute } from 'path';
import { getBackendRuntimeRoot } from './config/runtime-paths.js';
import { ShellEnvService } from './config/shell-env.service.js';
import { AgentRuntimeRegistryService } from './agent-runtime/agent-runtime-registry.service.js';
import { runtimeComponents } from './config/runtime-components.js';
import {
  buildMcpAuthProxyUnavailableHtml,
  parseMcpAuthProxyRequestUrl,
  rewriteMcpAuthLocationHeader,
} from './proxy/mcp-auth-proxy.js';

function listenServer(
  server: {
    listen: (port: number, host: string, cb: () => void) => void;
    once: (event: 'error', cb: (error: Error) => void) => void;
  },
  port: number,
  host: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
}

async function bootstrap() {
  const windowsSocket =
    process.platform === 'win32' && process.env.ELEVENEX_DESKTOP_SOCKET;
  const windowsKey = process.env.ELEVENEX_WINDOWS_PIPE_KEY;
  const windowsOwnerPipe = process.env.ELEVENEX_WINDOWS_OWNER_PIPE;
  delete process.env.ELEVENEX_WINDOWS_OWNER_PIPE;
  delete process.env.ELEVENEX_WINDOWS_PIPE_KEY;
  delete process.env.ELEVENEX_APP_ACCESS;
  delete process.env.ELEVENEX_APP_HANDOFF;
  delete process.env.ELEVENEX_CODE_ACCESS;
  if (windowsSocket) await claimWindowsBackend(windowsOwnerPipe ?? '');
  // The parsers are installed by hand further down, after the routes that need
  // to read the raw request stream themselves.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  // The application, rather than a browser library, owns child-process shutdown.
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  app.setGlobalPrefix('api');

  // A user-requested restart (Settings → Backend) exits with a code the
  // launcher relaunches on. Hand the service the app so it can run the module
  // shutdown hooks first instead of orphaning PTY tails and watchers.
  app.get(RuntimeControlService).bindApplication(app);
  const runtimeRoot = getBackendRuntimeRoot();

  // Register MCP auth proxy BEFORE body-parser so req stream is readable
  // Proxies localhost MCP auth servers for SSH/remote access: /api/mcp-auth-proxy/:port/*
  const claudeRuntimeService = app.get(ClaudeRuntimeService);
  app.use('/api/mcp-auth-proxy', (req: Request, res: Response) => {
    const parsedProxyUrl = parseMcpAuthProxyRequestUrl(req.url);
    if (!parsedProxyUrl) {
      res.writeHead(404);
      res.end('Invalid proxy path');
      return;
    }
    const { port, upstreamPath } = parsedProxyUrl;
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: upstreamPath,
        method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${port}` },
      },
      (proxyRes) => {
        const headers = { ...proxyRes.headers };
        if (typeof headers.location === 'string') {
          headers.location = rewriteMcpAuthLocationHeader(
            headers.location,
            port,
            upstreamPath,
          );
        }
        res.writeHead(proxyRes.statusCode || 200, headers);
        proxyRes.pipe(res);
        // The loopback callback server only serves the OAuth redirect. Any
        // real response (2xx/3xx) means the SDK consumed the redirect — we
        // can let the underlying Claude CLI subprocess go.
        const status = proxyRes.statusCode ?? 0;
        if (status >= 200 && status < 400) {
          claudeRuntimeService.notifyMcpAuthCallback(port);
        }
      },
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildMcpAuthProxyUnavailableHtml(port));
      }
    });
    req.pipe(proxyReq);
  });

  // Register plannotator proxy routes BEFORE body-parser so req stream is readable
  const cookieProxy = app.get(CookieProxyService);

  app.use('/api/plannotator/proxy', (req: Request, res: Response) => {
    const match = req.url.match(/^\/(\d+)(\/.*)?$/);
    if (!match) {
      res.writeHead(404);
      res.end('Invalid proxy path');
      return;
    }
    const upstreamPort = parseInt(match[1], 10);
    const upstreamPath = match[2] || '/';
    const parsedUrl = new URL(req.originalUrl, 'http://localhost');
    cookieProxy.handleProxyRequest(
      req,
      res,
      upstreamPort,
      upstreamPath,
      parsedUrl.search,
    );
  });

  app.use('/api/plannotator/___ext/cookies', (req: Request, res: Response) => {
    const parsedUrl = new URL(req.originalUrl, 'http://localhost');
    const upstreamPort = parseInt(
      parsedUrl.searchParams.get('upstreamPort') || '0',
      10,
    );
    if (!upstreamPort) {
      res.writeHead(400);
      res.end('Missing upstreamPort');
      return;
    }
    cookieProxy.handleSaveCookies(req, res, upstreamPort);
  });

  app.use('/api/plannotator/___ext/close', (req: Request, res: Response) => {
    const parsedUrl = new URL(req.originalUrl, 'http://localhost');
    const upstreamPort = parseInt(
      parsedUrl.searchParams.get('upstreamPort') || '0',
      10,
    );
    if (!upstreamPort) {
      res.writeHead(400);
      res.end('Missing upstreamPort');
      return;
    }
    cookieProxy.handleClose(req, res, upstreamPort);
  });
  // Register the Elevenex MCP server BEFORE body-parser so the Streamable-HTTP
  // transport can read the raw request stream itself. One server+transport per
  // Mcp-Session-Id; GET is the SSE notify channel, DELETE tears a session down.
  const elevenexMcpTransport = app.get(ElevenexMcpHttpTransport);
  app.use('/api/mcp', (req: Request, res: Response) => {
    void elevenexMcpTransport.handle(req, res);
  });

  // Every route above this line reads `req` as a stream. Registering the
  // parsers here rather than letting Nest install them at creation time keeps
  // that ordering explicit instead of relying on when `init()` happens to run.
  //
  // The limit is well over express' 100 kB default because composer drafts
  // carry image attachments as base64 data URLs (the composer itself accepts up
  // to 20 MB, the draft store keeps up to 8 MB of it).
  app.use(createHistoryCompression());
  app.useBodyParser('json', { limit: '12mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '12mb' });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  // Browser client traffic already carries exact CORS headers from the authenticated
  // ingress. Never overwrite them with the legacy API's development defaults.
  app.enableCors((request, done) => {
    done(null, { origin: isClientRequest(request) ? false : '*' });
  });
  app.useGlobalFilters(
    new ClientErrorFilter(app.get(HttpAdapterHost).httpAdapter),
  );

  const httpServer = app.getHttpServer();

  // A dozen gateways each attach their own `upgrade` listener to this server
  // (see the attachToServer calls below), which legitimately exceeds Node's
  // default warning threshold of 10. Lift the cap instead of booting with a
  // MaxListenersExceededWarning on stderr that ends up masking real errors.
  httpServer.setMaxListeners(0);

  app.get(TaskAppGateway).attach(httpServer, app.get(TaskAppController));
  app
    .get(RuntimeBrowserStream)
    .attachToServer(httpServer, app.get(RuntimeBrowserController));

  const terminalGateway = app.get(TerminalGateway);
  terminalGateway.attachToServer(httpServer);

  const userTerminalGateway = app.get(UserTerminalGateway);
  userTerminalGateway.attachToServer(httpServer);
  app.get(DesktopTerminalGateway).attachToServer(httpServer);

  const fileChangeGateway = app.get(FileChangeGateway);
  fileChangeGateway.attachToServer(httpServer);

  const claudeHooksGateway = app.get(ClaudeHooksGateway);
  claudeHooksGateway.attachToServer(httpServer);

  const claudeRuntimeGateway = app.get(ClaudeRuntimeGateway);
  claudeRuntimeGateway.attachToServer(httpServer);

  const claudeTerminalTranscriptMirrorGateway = app.get(
    ClaudeTerminalTranscriptMirrorGateway,
  );
  claudeTerminalTranscriptMirrorGateway.attachToServer(httpServer);

  const agentRuntimeGateway = app.get(AgentRuntimeGateway);
  agentRuntimeGateway.attachToServer(httpServer);

  const backendLogsGateway = app.get(BackendLogsGateway);
  backendLogsGateway.attachToServer(httpServer);

  const serverConnectionGateway = app.get(ServerConnectionGateway);
  serverConnectionGateway.attachToServer(httpServer);

  const agentChannelGateway = app.get(AgentChannelGateway);
  agentChannelGateway.attachToServer(httpServer);
  app.get(DesktopPortForwardingGateway).attachToServer(httpServer);

  // Publish a harness-reachable MCP endpoint before module initialization can
  // bootstrap missions. Socket-only desktop transport has no public TCP API.
  await app.get(McpAgentEndpointService).prepare();
  // Capture against the fully configured environment while Nest initializes.
  const agents = app.get(AgentRuntimeRegistryService);
  app.get(ShellEnvService).startWarmup(() => agents.checkInstallations());
  // Video tools can join the same transfer. Application readiness stays independent.
  void runtimeComponents.ensure('ffmpeg').catch(() => undefined);
  await app.init();

  const sessions = app.get(ClientSessions);
  const edgeProxyServer = createEdgeProxyServer({
    clientIngress: sessions.enabled ? createClientIngress(sessions) : undefined,
    repoRoot: runtimeRoot,
    upstreamOrigin: getEdgeProxyUpstreamOrigin(),
    localHttpServer: httpServer,
  });
  // Opt-in desktop remote transport. A private Unix socket keeps the backend
  // inaccessible to other remote users; legacy/local launchers retain TCP.
  const desktopSocket = process.env.ELEVENEX_DESKTOP_SOCKET;
  if (windowsSocket) {
    await listenWindowsDesktop(
      edgeProxyServer,
      windowsSocket,
      windowsKey ?? '',
    );
  } else if (desktopSocket) {
    if (
      !isAbsolute(desktopSocket) ||
      desktopSocket.length > 100 ||
      process.platform === 'win32'
    ) {
      throw new Error('Invalid desktop backend socket');
    }
    process.umask(0o077);
    await new Promise<void>((resolve, reject) => {
      edgeProxyServer.once('error', reject);
      edgeProxyServer.listen(desktopSocket, resolve);
    });
    await chmod(desktopSocket, 0o600);
  } else {
    await listenServer(
      edgeProxyServer,
      getElevenexProxyPort(),
      getElevenexBindHost(),
    );
  }
}
bootstrap().catch((error) => {
  // A failed bootstrap (e.g. the edge proxy cannot bind its port) must kill the
  // process. Without this the rejection stays unhandled, the process lingers
  // as a half-initialized zombie that never opens its port, and the launcher
  // times out with an unrelated "did not become ready" error. Print the real
  // cause on stderr (the Electron launcher surfaces it in its retry/error
  // dialogs) and exit non-zero.
  console.error('Elevenex backend failed to start:', error);
  process.exit(1);
});
