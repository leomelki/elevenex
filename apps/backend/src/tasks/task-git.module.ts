import { Module } from '@nestjs/common';
import { TaskGitService } from './task-git.service.js';

/** One repository lock and remote-fetch coordinator for all checkout owners. */
@Module({ providers: [TaskGitService], exports: [TaskGitService] })
export class TaskGitModule {}
