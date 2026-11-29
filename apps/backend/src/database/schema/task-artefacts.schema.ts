import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { TaskArtefactBundle, TaskArtefactFormat, TaskArtefactPart } from '@elevenex/shared';
import { sessions } from './sessions.schema.js';
import { workspaces } from './workspaces.schema.js';

/** Each publish keeps its document addressable, even after a newer revision. */
export const taskArtefacts = sqliteTable('task_artefacts', {
  revision: integer('revision').primaryKey({ autoIncrement: true }),
  taskId: integer('task_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  id: text('artefact_id').notNull(),
  current: integer('current', { mode: 'boolean' }).notNull(),
  sessionId: integer('session_id').references(() => sessions.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  folder: text('folder', { mode: 'json' }).$type<readonly string[]>().notNull(),
  entry: integer('entry', { mode: 'boolean' }).notNull(),
  format: text('format').$type<TaskArtefactFormat>().notNull(),
  parts: text('parts', { mode: 'json' }).$type<readonly TaskArtefactPart[]>().notNull(),
  publishedAt: text('published_at').notNull(),
  bytes: integer('bytes').notNull(),
  content: text('content').notNull(),
  fingerprint: text('fingerprint').notNull(),
  version: integer('version').notNull().default(1),
  versionLabel: text('version_label'),
  bundle: text('bundle', { mode: 'json' }).$type<TaskArtefactBundle>(),
}, table => [
  uniqueIndex('task_artefact_current_id_idx').on(table.taskId, table.id).where(sql`${table.current} = 1`),
  index('task_artefact_catalogue_idx').on(table.taskId, table.current, table.revision),
  index('task_artefact_session_idx').on(table.sessionId),
  index('task_artefact_history_idx').on(table.taskId, table.id, table.revision),
]);
