import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { OrchestratorQuestion } from '@elevenex/shared';
import { sessions } from './sessions.schema.js';
import { taskArtefacts } from './task-artefacts.schema.js';

export const orchestratorQuestions = sqliteTable('orchestrator_questions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: integer('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  requestId: text('request_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  question: text('question').notNull(),
  options: text('options', { mode: 'json' }).$type<string[]>().notNull(),
  recommendation: text('recommendation'),
  source: text('source', { mode: 'json' }).$type<OrchestratorQuestion['source']>(),
  artefactRevision: integer('artefact_revision').notNull().references(() => taskArtefacts.revision, { onDelete: 'cascade' }),
  answer: text('answer'),
  deliveryId: text('delivery_id'),
  createdAt: text('created_at').notNull(),
}, table => [
  uniqueIndex('orchestrator_question_request_idx').on(table.sessionId, table.requestId),
  index('orchestrator_question_inbox_idx').on(table.sessionId, table.answer, table.id),
]);
