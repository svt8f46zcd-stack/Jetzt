import { and, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  documentAnalyses,
  generatedTracks,
  trackProjects,
  users,
} from './schema.ts';

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName = '',
  photoUrl = '',
) {
  try {
    const result = await db
      .insert(users)
      .values({ uid, email, displayName, photoUrl })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          displayName,
          photoUrl,
          updatedAt: new Date(),
        },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Unable to sync user profile right now.', { cause: error });
  }
}

export async function listTrackProjectsForUser(uid: string) {
  try {
    return await db
      .select({
        id: trackProjects.id,
        clientId: trackProjects.clientId,
        trackTitle: trackProjects.trackTitle,
        artistOrProject: trackProjects.artistOrProject,
        bpm: trackProjects.bpm,
        keyRoot: trackProjects.keyRoot,
        keyScale: trackProjects.keyScale,
        dawEdition: trackProjects.dawEdition,
        configJson: trackProjects.configJson,
        createdAt: trackProjects.createdAt,
        updatedAt: trackProjects.updatedAt,
      })
      .from(trackProjects)
      .innerJoin(users, eq(trackProjects.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(trackProjects.updatedAt))
      .limit(100);
  } catch (error) {
    console.error('Failed to list track projects:', error);
    throw new Error('Unable to load saved projects right now.', { cause: error });
  }
}

export async function upsertTrackProjectForUser(
  userId: number,
  input: {
    clientId: string;
    trackTitle: string;
    artistOrProject: string;
    bpm: number;
    keyRoot: string;
    keyScale: string;
    dawEdition: string;
    configJson: unknown;
  },
) {
  try {
    const result = await db
      .insert(trackProjects)
      .values({
        userId,
        clientId: input.clientId,
        trackTitle: input.trackTitle,
        artistOrProject: input.artistOrProject,
        bpm: input.bpm,
        keyRoot: input.keyRoot,
        keyScale: input.keyScale,
        dawEdition: input.dawEdition,
        configJson: input.configJson,
      })
      .onConflictDoUpdate({
        target: [trackProjects.userId, trackProjects.clientId],
        set: {
          trackTitle: input.trackTitle,
          artistOrProject: input.artistOrProject,
          bpm: input.bpm,
          keyRoot: input.keyRoot,
          keyScale: input.keyScale,
          dawEdition: input.dawEdition,
          configJson: input.configJson,
          updatedAt: new Date(),
        },
      })
      .returning({
        id: trackProjects.id,
        clientId: trackProjects.clientId,
        trackTitle: trackProjects.trackTitle,
        updatedAt: trackProjects.updatedAt,
      });
    return result[0];
  } catch (error) {
    console.error('Failed to upsert track project:', error);
    throw new Error('Unable to save project right now.', { cause: error });
  }
}

export async function deleteTrackProjectForUser(userId: number, clientId: string) {
  try {
    const deleted = await db
      .delete(trackProjects)
      .where(
        and(eq(trackProjects.userId, userId), eq(trackProjects.clientId, clientId)),
      )
      .returning({ id: trackProjects.id });
    return deleted.length > 0;
  } catch (error) {
    console.error('Failed to delete track project:', error);
    throw new Error('Unable to delete project right now.', { cause: error });
  }
}

export async function createDocumentAnalysisRecord(
  userId: number,
  input: {
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
    prompt: string;
    summary: string;
    structuredJson: unknown;
    model: string;
  },
) {
  try {
    const result = await db
      .insert(documentAnalyses)
      .values({
        userId,
        fileName: input.fileName,
        mimeType: input.mimeType,
        fileSizeBytes: input.fileSizeBytes,
        prompt: input.prompt,
        summary: input.summary,
        structuredJson: input.structuredJson,
        model: input.model,
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Failed to save document analysis:', error);
    throw new Error('Unable to save document analysis right now.', { cause: error });
  }
}

export async function listDocumentAnalysesForUser(uid: string) {
  try {
    return await db
      .select({
        id: documentAnalyses.id,
        fileName: documentAnalyses.fileName,
        mimeType: documentAnalyses.mimeType,
        fileSizeBytes: documentAnalyses.fileSizeBytes,
        prompt: documentAnalyses.prompt,
        summary: documentAnalyses.summary,
        structuredJson: documentAnalyses.structuredJson,
        model: documentAnalyses.model,
        createdAt: documentAnalyses.createdAt,
      })
      .from(documentAnalyses)
      .innerJoin(users, eq(documentAnalyses.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(documentAnalyses.createdAt))
      .limit(50);
  } catch (error) {
    console.error('Failed to list document analyses:', error);
    throw new Error('Unable to load document history right now.', { cause: error });
  }
}

export async function createGeneratedTrackRecord(
  userId: number,
  input: {
    title: string;
    prompt: string;
    model: string;
    mimeType: string;
    interactionId: string;
    parentInteractionId: string;
    lyrics: string;
    durationHint: string;
  },
) {
  try {
    const result = await db
      .insert(generatedTracks)
      .values({
        userId,
        title: input.title,
        prompt: input.prompt,
        model: input.model,
        mimeType: input.mimeType,
        interactionId: input.interactionId,
        parentInteractionId: input.parentInteractionId,
        lyrics: input.lyrics,
        durationHint: input.durationHint,
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Failed to save generated track:', error);
    throw new Error('Unable to save generated music record right now.', { cause: error });
  }
}

export async function listGeneratedTracksForUser(uid: string) {
  try {
    return await db
      .select({
        id: generatedTracks.id,
        title: generatedTracks.title,
        prompt: generatedTracks.prompt,
        model: generatedTracks.model,
        mimeType: generatedTracks.mimeType,
        interactionId: generatedTracks.interactionId,
        parentInteractionId: generatedTracks.parentInteractionId,
        lyrics: generatedTracks.lyrics,
        durationHint: generatedTracks.durationHint,
        createdAt: generatedTracks.createdAt,
      })
      .from(generatedTracks)
      .innerJoin(users, eq(generatedTracks.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(generatedTracks.createdAt))
      .limit(50);
  } catch (error) {
    console.error('Failed to list generated tracks:', error);
    throw new Error('Unable to load music generation history right now.', { cause: error });
  }
}

export async function findOwnedGeneratedTrackByInteraction(
  uid: string,
  interactionId: string,
) {
  try {
    const rows = await db
      .select({
        id: generatedTracks.id,
        interactionId: generatedTracks.interactionId,
        model: generatedTracks.model,
      })
      .from(generatedTracks)
      .innerJoin(users, eq(generatedTracks.userId, users.id))
      .where(
        and(eq(users.uid, uid), eq(generatedTracks.interactionId, interactionId)),
      )
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    console.error('Failed to verify interaction ownership:', error);
    throw new Error('Unable to verify track ownership right now.', { cause: error });
  }
}
