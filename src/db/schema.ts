import { relations } from 'drizzle-orm';
import {
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default(''),
  photoUrl: text('photo_url').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const trackProjects = pgTable(
  'track_projects',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    clientId: text('client_id').notNull(),
    trackTitle: text('track_title').notNull(),
    artistOrProject: text('artist_or_project').notNull().default(''),
    bpm: real('bpm').notNull(),
    keyRoot: text('key_root').notNull(),
    keyScale: text('key_scale').notNull(),
    dawEdition: text('daw_edition').notNull(),
    configJson: jsonb('config_json').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('track_projects_user_client_idx').on(table.userId, table.clientId),
  ],
);

export const documentAnalyses = pgTable('document_analyses', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type').notNull(),
  fileSizeBytes: integer('file_size_bytes').notNull(),
  prompt: text('prompt').notNull(),
  summary: text('summary').notNull(),
  structuredJson: jsonb('structured_json'),
  model: text('model').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const generatedTracks = pgTable('generated_tracks', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  model: text('model').notNull(),
  mimeType: text('mime_type').notNull(),
  interactionId: text('interaction_id').notNull().default(''),
  parentInteractionId: text('parent_interaction_id').notNull().default(''),
  lyrics: text('lyrics').notNull().default(''),
  durationHint: text('duration_hint').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  trackProjects: many(trackProjects),
  documentAnalyses: many(documentAnalyses),
  generatedTracks: many(generatedTracks),
}));

export const trackProjectsRelations = relations(trackProjects, ({ one }) => ({
  owner: one(users, {
    fields: [trackProjects.userId],
    references: [users.id],
  }),
}));

export const documentAnalysesRelations = relations(documentAnalyses, ({ one }) => ({
  owner: one(users, {
    fields: [documentAnalyses.userId],
    references: [users.id],
  }),
}));

export const generatedTracksRelations = relations(generatedTracks, ({ one }) => ({
  owner: one(users, {
    fields: [generatedTracks.userId],
    references: [users.id],
  }),
}));
