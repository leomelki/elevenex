import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ArtefactSnapshot } from '@elevenex/artefact-preview';
import { isTaskArtefactFilePath, type HostedArtefactPreview, type TaskArtefact, type TaskArtefactAddress } from '@elevenex/shared';
import { TaskArtefactsService } from './task-artefacts.service.js';

const lifetimeMs = 15 * 60_000;
const leaseLimit = 32;

interface PreviewConfig {
  readonly shell: string;
  readonly domain: string;
  readonly port: number;
}

function configuration(): PreviewConfig | undefined {
  const { ELEVENEX_PREVIEW_DOMAIN: domain, ELEVENEX_WEB_ORIGIN: shell, ELEVENEX_PREVIEW_PORT: port } = process.env;
  if (domain === undefined && port === undefined && shell === undefined) return;
  const origin = shell && URL.canParse(shell) ? new URL(shell) : undefined;
  if (!domain || domain.length > 200 ||
      !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !domain.includes('.') || URL.parse('https://' + domain)?.hostname !== domain ||
      !origin || origin.protocol !== 'https:' || origin.origin !== shell ||
      origin.hostname === domain || origin.hostname.endsWith('.' + domain) || domain.endsWith('.' + origin.hostname) ||
      !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error('Configure an isolated preview domain, exact HTTPS web origin, and preview listener port.');
  }
  return { domain, shell, port: Number(port) };
}

interface Lease {
  readonly artefact: TaskArtefact;
  readonly snapshot: ArtefactSnapshot;
  readonly initialPage: string;
  readonly expiresAt: number;
  readonly timer: NodeJS.Timeout;
}

/** Only the private authenticated controller issues leases. The public-facing
 * listener has no engine routes, authentication cookies, or filesystem access. */
@Injectable()
export class ArtefactPreviewHost implements OnModuleInit, OnModuleDestroy {
  private config?: PreviewConfig;
  private server?: Server;
  private readonly leases = new Map<string, Lease>();

  constructor(private readonly artefacts: TaskArtefactsService) {}

  async onModuleInit(): Promise<void> {
    const config = configuration();
    if (!config) return;
    const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (request, response) => {
      void this.serve(request, response, config).catch(() => response.destroy());
    });
    server.maxConnections = 64;
    server.setTimeout(30_000, socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    this.server = server;
    this.config = config;
  }

  open(address: TaskArtefactAddress): HostedArtefactPreview {
    const config = this.config;
    if (!config || this.leases.size >= leaseLimit) throw new ServiceUnavailableException('Preview host unavailable.');
    const { artefact, bundle, content } = this.artefacts.read(address);
    if (artefact.format !== 'html') throw new BadRequestException('An HTML publication is required.');
    const snapshot = new ArtefactSnapshot(content, bundle);
    const initialPage = address.page === undefined ? snapshot.entryPath : '/' + address.page;
    if (snapshot.type(initialPage) !== 'text/html') throw new NotFoundException('Page unavailable in this revision.');
    const leaseId = randomBytes(16).toString('hex');
    const hostname = `elevenex-artefact-${leaseId}.${config.domain}`;
    const expiresAt = Date.now() + lifetimeMs;
    const timer = setTimeout(() => this.leases.delete(hostname), lifetimeMs).unref();
    this.leases.set(hostname, { artefact, snapshot, initialPage, expiresAt, timer });
    return { artefact, payload: { kind: 'html' as const, url: `https://${hostname}${initialPage}` }, leaseId, expiresAt };
  }

  release(taskId: number, id: string, leaseId: string): void {
    const hostname = `elevenex-artefact-${leaseId}.${this.config?.domain}`;
    const lease = this.leases.get(hostname);
    if (lease?.artefact.taskId === taskId && lease.artefact.id === id) {
      clearTimeout(lease.timer);
      this.leases.delete(hostname);
    }
  }

  private async serve(request: IncomingMessage, response: ServerResponse, config: PreviewConfig) {
    response.setHeader('Cache-Control', 'no-store');
    const hostname = request.headers.host ?? '';
    const lease = this.leases.get(hostname);
    const target = request.url ?? '';
    const path = target.split('?', 1)[0]!;
    // The shell embeds across sites. The bundle reads its own origin. Reject
    // sibling origins, including a shell misconfigured on the preview's cookie domain.
    if (!lease || lease.expiresAt <= Date.now() || request.method !== 'GET' ||
        !path.startsWith('/') || (path !== '/' && !isTaskArtefactFilePath(path.slice(1))) ||
        request.headers['sec-fetch-site'] === 'same-site' || request.headers['service-worker'] ||
        request.headers['sec-fetch-dest'] === 'document' ||
        !lease.snapshot.type(path) || !this.artefacts.hasRevision(lease.artefact.revision)) {
      response.writeHead(404).end();
      return;
    }
    const result = lease.snapshot.respond(new URL(`https://${hostname}${path}`), config.shell, lease.initialPage, 'bundle');
    response.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) await pipeline(Readable.from(result.body), response);
    else response.end();
  }

  async onModuleDestroy(): Promise<void> {
    this.config = undefined;
    for (const lease of this.leases.values()) clearTimeout(lease.timer);
    this.leases.clear();
    const server = this.server;
    if (server) await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
