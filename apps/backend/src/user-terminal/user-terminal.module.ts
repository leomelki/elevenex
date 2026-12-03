import {
  DesktopTerminalController,
  DesktopTerminalOwnerController,
} from './desktop-terminal.controller.js';
import { DesktopTerminalService } from './desktop-terminal.service.js';
import { AgentTerminalService } from './agent/agent-terminal.service.js';
import { TerminalJournal } from './agent/terminal-journal.js';
import { NavigationEventsModule } from '../navigation/navigation-events.module.js';
import { Module } from '@nestjs/common';
import { UserTerminalController } from './user-terminal.controller.js';
import { UserTerminalService } from './user-terminal.service.js';
import { UserTerminalGateway } from './user-terminal.gateway.js';
import { UserPtyManager } from './user-pty-manager.service.js';
import { DesktopTerminalGateway } from './stream/desktop-terminal.gateway.js';

@Module({
  imports: [NavigationEventsModule],
  controllers: [
    UserTerminalController,
    DesktopTerminalController,
    DesktopTerminalOwnerController,
  ],
  providers: [
    TerminalJournal,
    AgentTerminalService,
    DesktopTerminalGateway,
    DesktopTerminalService,
    UserTerminalService,
    UserTerminalGateway,
    UserPtyManager,
  ],
  exports: [AgentTerminalService, UserTerminalService, UserTerminalGateway, UserPtyManager, DesktopTerminalGateway],
})
export class UserTerminalModule {}
