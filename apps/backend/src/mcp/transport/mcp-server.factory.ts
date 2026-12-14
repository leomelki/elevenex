import { Injectable } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ToolRegistryService } from '../tool-registry/tool-registry.service.js';
import { ELEVENEX_SERVER_INSTRUCTIONS } from '../server-instructions.js';
import type { CatalogRole } from '../tool-registry/orchestrator-authority.js';
import { PARALLEL_INSTRUCTIONS } from '../../orchestrators/parallel-tools.js';

/** Server metadata advertised to clients on initialize. */
const SERVER_INFO = { name: 'elevenex', version: '0.2.0' } as const;

/**
 * Builds a fresh `McpServer` per connection (the SDK pattern is one
 * server+transport per `Mcp-Session-Id`). The caller's role selects a catalog
 * and instructions. Each invocation still checks the current bearer identity.
 */
@Injectable()
export class McpServerFactory {
  constructor(private readonly registry: ToolRegistryService) {}

  catalogRole(token?:string) {return this.registry.catalogRole(token);}

  create(
    toolActivity?: (delta: 1 | -1) => void,
    role: CatalogRole = 'session',
  ): McpServer {
    const server = new McpServer(SERVER_INFO, {
      instructions:
        role === 'parallel'
          ? PARALLEL_INSTRUCTIONS
          : role === 'lead'
            ? 'End your turn while waiting. Worker results and blocking questions arrive automatically. For missing context, read_report opens evidence by event ID. read_session shows status unless transcript:true or history:true is explicit.'
            : ELEVENEX_SERVER_INSTRUCTIONS,
      capabilities: {
        tools: { listChanged: true },
        logging: {},
      },
    });
    this.registry.registerAll(server, toolActivity, role);
    return server;
  }
}
