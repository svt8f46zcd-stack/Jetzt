import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  classifyGeminiApiError,
  FixedWindowRateLimiter,
  validateGeminiInterpretationResponse,
} from './src/utils/geminiValidator';
import { adminAuth } from './src/lib/firebase-admin.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  createDocumentAnalysisRecord,
  deleteTrackProjectForUser,
  getOrCreateUser,
  listDocumentAnalysesForUser,
  listTrackProjectsForUser,
  upsertTrackProjectForUser,
} from './src/db/repository.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
export const DOC_ANALYSIS_MODEL = 'gemini-helium';

const MAX_DOC_BYTES = 25 * 1024 * 1024;
const INLINE_DOC_LIMIT_BYTES = 10 * 1024 * 1024;

const ALLOWED_DOC_EXT_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const ALLOWED_DOC_MIMES = new Set(Object.values(ALLOWED_DOC_EXT_TO_MIME));

export function resolveAllowedDocMime(originalName: string, declaredMime?: string): string | null {
  const ext = path.extname(originalName || '').toLowerCase();
  const expectedMime = ALLOWED_DOC_EXT_TO_MIME[ext];
  if (!expectedMime) return null;

  const cleanDeclared = (declaredMime || '').trim().toLowerCase();
  if (!cleanDeclared || cleanDeclared === 'application/octet-stream') {
    return expectedMime;
  }
  if (ALLOWED_DOC_MIMES.has(cleanDeclared) && cleanDeclared === expectedMime) {
    return expectedMime;
  }
  return null;
}

const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOC_BYTES,
    files: 1,
  },
});

const ALLOWED_DAW_EDITIONS = new Set([
  'Ableton Live 12 Lite',
  'Ableton Live 12 Standard',
  'Ableton Live 12 Suite',
]);

function safeParseJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    return null;
  }
}

export interface ServerAppOptions {
  apiKeyProvider?: () => string | undefined;
  rateLimiter?: FixedWindowRateLimiter;
  generateContentFn?: (params: {
    model: string;
    contents: unknown;
    config: unknown;
    timeoutMs: number;
  }) => Promise<{ text?: string }>;
  disableStaticMiddleware?: boolean;
}

function isGeminiKeyValid(key: string | undefined): boolean {
  const trimmed = key?.trim();
  return Boolean(trimmed && trimmed.length > 8 && trimmed !== 'MY_GEMINI_API_KEY');
}

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return val.trim().slice(0, maxLen);
}

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export async function createApp(options: ServerAppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  const getApiKey = options.apiKeyProvider ?? (() => process.env.GEMINI_API_KEY);
  const analyzeRateLimiter = options.rateLimiter ?? new FixedWindowRateLimiter(15, 60_000);
  const docRateLimiter = options.rateLimiter ?? new FixedWindowRateLimiter(10, 60_000);

  // Lightweight health endpoint (never exposes secrets)
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      geminiConfigured: isGeminiKeyValid(getApiKey()),
      model: GEMINI_MODEL,
      fallbackModel: GEMINI_FALLBACK_MODEL,
      docAnalysisModel: DOC_ANALYSIS_MODEL,
    });
  });

  // Protected: Sync & return current authenticated user profile
  app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const token = req.user!;
      const email = clampString(token.email, 255, '');
      const displayName = clampString(token.name, 160, '');
      const photoUrl = clampString(token.picture, 500, '');
      const dbUser = await getOrCreateUser(token.uid, email, displayName, photoUrl);
      res.json({
        user: {
          uid: dbUser.uid,
          email: dbUser.email,
          displayName: dbUser.displayName,
          photoUrl: dbUser.photoUrl,
        },
      });
    } catch (error) {
      console.error('Auth profile sync error:', error);
      res.status(500).json({ error: 'Unable to sync user profile right now.' });
    }
  });

  // Protected: List saved TrackSpec projects for current user
  app.get('/api/projects', requireAuth, async (req: AuthRequest, res) => {
    try {
      const token = req.user!;
      await getOrCreateUser(
        token.uid,
        clampString(token.email, 255, ''),
        clampString(token.name, 160, ''),
        clampString(token.picture, 500, ''),
      );
      const rows = await listTrackProjectsForUser(token.uid);
      res.json({ projects: rows });
    } catch (error) {
      console.error('List projects error:', error);
      res.status(500).json({ error: 'Unable to load saved projects right now.' });
    }
  });

  // Protected: Create or update a TrackSpec project snapshot for current user
  app.post('/api/projects', requireAuth, async (req: AuthRequest, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Invalid project payload.' });
      return;
    }

    const clientId = clampString(body.clientId ?? body.id, 128, '');
    if (!clientId || !/^[a-zA-Z0-9_-]{1,128}$/.test(clientId)) {
      res.status(400).json({ error: 'Invalid project identifier.' });
      return;
    }

    const trackTitle = clampString(body.trackTitle, 255, 'Untitled Track');
    const artistOrProject = clampString(body.artistOrProject, 255, '');
    const rawBpm = Number(body.bpm);
    if (!Number.isFinite(rawBpm) || rawBpm < 40 || rawBpm > 240) {
      res.status(400).json({ error: 'Invalid BPM: must be between 40 and 240.' });
      return;
    }
    const keyRoot = clampString(body.keyRoot, 16, 'B');
    const keyScale = clampString(body.keyScale, 64, 'Minor');
    const dawEditionRaw = clampString(body.dawEdition, 64, 'Ableton Live 12 Lite');
    const dawEdition = ALLOWED_DAW_EDITIONS.has(dawEditionRaw)
      ? dawEditionRaw
      : 'Ableton Live 12 Lite';

    const configJson = body.configJson;
    if (!configJson || typeof configJson !== 'object' || Array.isArray(configJson)) {
      res.status(400).json({ error: 'Invalid project configuration snapshot.' });
      return;
    }

    try {
      const token = req.user!;
      const dbUser = await getOrCreateUser(
        token.uid,
        clampString(token.email, 255, ''),
        clampString(token.name, 160, ''),
        clampString(token.picture, 500, ''),
      );
      const saved = await upsertTrackProjectForUser(dbUser.id, {
        clientId,
        trackTitle,
        artistOrProject,
        bpm: rawBpm,
        keyRoot,
        keyScale,
        dawEdition,
        configJson,
      });
      res.status(200).json({ project: saved });
    } catch (error) {
      console.error('Upsert project error:', error);
      res.status(500).json({ error: 'Unable to save project right now.' });
    }
  });

  // Protected: Delete a TrackSpec project by clientId for current user
  app.delete('/api/projects/:clientId', requireAuth, async (req: AuthRequest, res) => {
    const clientId = clampString(req.params.clientId, 128, '');
    if (!clientId || !/^[a-zA-Z0-9_-]{1,128}$/.test(clientId)) {
      res.status(400).json({ error: 'Invalid project identifier.' });
      return;
    }
    try {
      const token = req.user!;
      const dbUser = await getOrCreateUser(
        token.uid,
        clampString(token.email, 255, ''),
        clampString(token.name, 160, ''),
        clampString(token.picture, 500, ''),
      );
      const deleted = await deleteTrackProjectForUser(dbUser.id, clientId);
      if (!deleted) {
        res.status(404).json({ error: 'Project not found.' });
        return;
      }
      res.json({ ok: true, clientId });
    } catch (error) {
      console.error('Delete project error:', error);
      res.status(500).json({ error: 'Unable to delete project right now.' });
    }
  });

  // Protected: List saved document analyses for current user
  app.get('/api/docs/history', requireAuth, async (req: AuthRequest, res) => {
    try {
      const token = req.user!;
      await getOrCreateUser(
        token.uid,
        clampString(token.email, 255, ''),
        clampString(token.name, 160, ''),
        clampString(token.picture, 500, ''),
      );
      const items = await listDocumentAnalysesForUser(token.uid);
      res.json({ items });
    } catch (error) {
      console.error('Document history error:', error);
      res.status(500).json({ error: 'Unable to load document history right now.' });
    }
  });

  // Server-side Document & File Analysis (.pdf, .docx, .xlsx, .pptx) powered by gemini-helium
  app.post('/api/docs/analyze', (req, res, next) => {
    docUpload.single('file')(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({ error: 'File exceeds the 25 MB upload limit.' });
          return;
        }
        res.status(400).json({ error: 'Invalid file upload request.' });
        return;
      }
      res.status(400).json({ error: 'Could not read the uploaded file.' });
    });
  }, async (req: AuthRequest, res) => {
    const apiKey = getApiKey()?.trim();
    if (!isGeminiKeyValid(apiKey)) {
      res.status(503).json({
        error: 'Document analysis is unavailable because GEMINI_API_KEY is not configured on the server.',
      });
      return;
    }

    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const rate = docRateLimiter.check(clientIp);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded for document analysis. Please retry in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    // Optional auth: if Bearer token is provided, verify it strictly; if omitted, allow stateless analysis
    let authToken: AuthRequest['user'] | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const rawToken = authHeader.slice('Bearer '.length).trim();
      if (!rawToken) {
        res.status(401).json({ error: 'Unauthorized: Empty auth token.' });
        return;
      }
      try {
        authToken = await adminAuth.verifyIdToken(rawToken);
      } catch {
        res.status(401).json({ error: 'Unauthorized: Invalid or expired session.' });
        return;
      }
    }

    const file = req.file;
    if (!file || !file.buffer || file.size === 0) {
      res.status(400).json({ error: 'Please upload a non-empty PDF, DOCX, XLSX, or PPTX file.' });
      return;
    }

    const verifiedMime = resolveAllowedDocMime(file.originalname, file.mimetype);
    if (!verifiedMime) {
      res.status(400).json({
        error: 'Unsupported file type. Only PDF (.pdf), Word (.docx), Excel (.xlsx), and PowerPoint (.pptx) files are allowed.',
      });
      return;
    }

    const rawMode = clampString(req.body?.mode, 20, 'summarize').toLowerCase();
    const mode: 'summarize' | 'extract' | 'qa' =
      rawMode === 'extract' || rawMode === 'qa' ? rawMode : 'summarize';
    const userQuestion = clampString(req.body?.question, 1000, '');

    if (mode === 'qa' && !userQuestion) {
      res.status(400).json({ error: 'Please enter a question to ask about the uploaded file.' });
      return;
    }

    const promptText =
      mode === 'extract'
        ? userQuestion
          ? `Extract structured JSON grounded strictly in the attached document. Focus on: ${userQuestion}. Return only valid JSON with keys: "title", "summary", "keyFacts" (array), "entities" (array), "metrics" (array of {label, value}), "actionItems" (array).`
          : 'Extract structured JSON grounded strictly in the attached document. Return only valid JSON with keys: "title", "summary", "keyFacts" (array), "entities" (array), "metrics" (array of {label, value}), "actionItems" (array).'
        : mode === 'qa'
          ? `Answer the following question strictly based on the attached document. If the document does not contain the answer, say so explicitly.\n\nQuestion: ${userQuestion}`
          : userQuestion
            ? `Provide a clear, well-structured summary of the attached document with special attention to: ${userQuestion}`
            : 'Provide a clear, well-structured summary of the attached document, highlighting key facts, decisions, figures, and any action items.';

    const safeFileName = clampString(path.basename(file.originalname || 'document'), 255, 'document');
    const ai = new GoogleGenAI({
      apiKey: apiKey!,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        timeout: 120_000,
      },
    });

    let uploadedFileName: string | null = null;
    try {
      let documentPart:
        | { type: 'document'; mime_type: string; data: string }
        | { type: 'document'; uri: string; mime_type: string };

      if (file.size <= INLINE_DOC_LIMIT_BYTES) {
        documentPart = {
          type: 'document',
          mime_type: verifiedMime,
          data: file.buffer.toString('base64'),
        };
      } else {
        const uploaded = await ai.files.upload({
          file: new Blob([new Uint8Array(file.buffer)], { type: verifiedMime }),
          config: { mimeType: verifiedMime },
        });
        if (!uploaded.uri || !uploaded.name) {
          throw new Error('File upload did not return a valid document reference.');
        }
        uploadedFileName = uploaded.name;
        documentPart = {
          type: 'document',
          uri: uploaded.uri,
          mime_type: verifiedMime,
        };
      }

      const interaction = await ai.interactions.create({
        model: DOC_ANALYSIS_MODEL,
        input: [
          { type: 'text', text: promptText },
          documentPart,
        ],
        system_instruction:
          'You are an accurate document analyst. Base every statement strictly on the provided document. Never invent missing figures, dates, or quotes.',
        store: false,
        ...(mode === 'extract'
          ? {
              response_format: {
                type: 'text',
                mime_type: 'application/json',
              },
            }
          : {}),
      });

      const outputText = (interaction.output_text || '').trim();
      if (!outputText) {
        res.status(502).json({ error: 'The document analysis returned an empty response.' });
        return;
      }

      let summary = outputText;
      let structuredJson: unknown = null;

      if (mode === 'extract') {
        const parsed = safeParseJsonObject(outputText);
        if (parsed !== null) {
          structuredJson = parsed;
          if (
            typeof parsed === 'object' &&
            'summary' in parsed &&
            typeof (parsed as { summary?: unknown }).summary === 'string'
          ) {
            summary = (parsed as { summary: string }).summary;
          } else {
            summary = 'Structured data extracted from the document.';
          }
        }
      }

      const displayPrompt =
        mode === 'qa'
          ? `Q: ${userQuestion}`
          : mode === 'extract'
            ? userQuestion || 'Extract structured JSON'
            : userQuestion || 'Summarize document';

      let savedId: number | undefined;
      let createdAt = new Date().toISOString();

      if (authToken) {
        try {
          const dbUser = await getOrCreateUser(
            authToken.uid,
            clampString(authToken.email, 255, ''),
            clampString(authToken.name, 160, ''),
            clampString(authToken.picture, 500, ''),
          );
          const record = await createDocumentAnalysisRecord(dbUser.id, {
            fileName: safeFileName,
            mimeType: verifiedMime,
            fileSizeBytes: file.size,
            prompt: displayPrompt,
            summary,
            structuredJson,
            model: DOC_ANALYSIS_MODEL,
          });
          savedId = record.id;
          createdAt = record.createdAt.toISOString();
        } catch (dbErr) {
          console.error('Failed to persist document analysis:', dbErr);
        }
      }

      res.json({
        analysis: {
          id: savedId,
          fileName: safeFileName,
          mimeType: verifiedMime,
          fileSizeBytes: file.size,
          prompt: displayPrompt,
          summary,
          structuredJson,
          model: DOC_ANALYSIS_MODEL,
          createdAt,
        },
      });
    } catch (err) {
      const classified = classifyGeminiApiError(err, apiKey);
      if (classified.retryAfterSec) {
        res.setHeader('Retry-After', String(classified.retryAfterSec));
      }
      res.status(classified.status).json({ error: classified.error });
    } finally {
      if (uploadedFileName) {
        try {
          await ai.files.delete({ name: uploadedFileName });
        } catch (cleanupErr) {
          console.error('Failed to clean up temporary uploaded file:', cleanupErr);
        }
      }
    }
  });

  // Optional server-side Gemini AI Track Interpretation
  app.post('/api/analyze-track', async (req, res) => {
    const apiKey = getApiKey()?.trim();
    if (!isGeminiKeyValid(apiKey)) {
      res.status(503).json({
        error:
          'Optional Gemini AI interpretation is unavailable because GEMINI_API_KEY is not configured on the server.',
      });
      return;
    }

    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const rate = analyzeRateLimiter.check(clientIp);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded for AI interpretation. Please retry in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    const body = req.body;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Invalid request payload.' });
      return;
    }

    const trackTitle = clampString(body.trackTitle, 140, 'Untitled Track');
    if (body.durationSec !== undefined) {
      const rawDur = Number(body.durationSec);
      if (!Number.isFinite(rawDur) || rawDur <= 0 || rawDur > 3600) {
        res.status(400).json({ error: 'Invalid durationSec: must be a positive number between 0 and 3600 seconds.' });
        return;
      }
    }
    if (body.bpm !== undefined) {
      const rawBpm = Number(body.bpm);
      if (!Number.isFinite(rawBpm) || rawBpm < 40 || rawBpm > 240) {
        res.status(400).json({ error: 'Invalid bpm: must be a number between 40 and 240.' });
        return;
      }
    }
    if (body.preRollSeconds !== undefined) {
      const rawPreRoll = Number(body.preRollSeconds);
      if (!Number.isFinite(rawPreRoll) || rawPreRoll < 0 || rawPreRoll > 30) {
        res.status(400).json({ error: 'Invalid preRollSeconds: must be between 0 and 30 seconds.' });
        return;
      }
    }
    const bpm = clampNumber(body.bpm, 40, 240, 155);
    const preRollSeconds = clampNumber(body.preRollSeconds, 0, 30, 0);
    const durationSec = clampNumber(body.durationSec, 1, 3600, 240);
    const keyLabel = clampString(body.keyLabel, 40, 'Unknown');
    const dawEdition = clampString(body.dawEdition, 60, 'Ableton Live 12 Lite');
    const referenceNotes = clampString(body.referenceNotes, 800, '');
    const measurementSource = clampString(body.measurementSource, 40, 'unknown');

    const spectralSummary = Array.isArray(body.spectralBands)
      ? body.spectralBands.slice(0, 8).map((b: Record<string, unknown>) => ({
          label: clampString(b?.label, 30),
          rangeHz: clampString(b?.rangeHz, 30),
          midDb: clampNumber(b?.midDb, -120, 12, -20),
          sideDb: clampNumber(b?.sideDb, -120, 12, -25),
          smRatioDb: clampNumber(b?.smRatioDb, -60, 20, -5),
        }))
      : [];

    const timelineSummary = Array.isArray(body.timeline)
      ? body.timeline.slice(0, 32).map((s: Record<string, unknown>) => ({
          name: clampString(s?.name, 60),
          category: clampString(s?.category, 20),
          startSec: clampNumber(s?.startSec, 0, 3600, 0),
          endSec: clampNumber(s?.endSec, 0, 3600, 0),
          startBar: clampNumber(s?.startBar, 0, 2000, 1),
          lufs: typeof s?.lufs === 'number' ? Number(s.lufs.toFixed(1)) : null,
          timeStatus: clampString(s?.timeStatus, 30),
        }))
      : [];

    const onsetStats =
      body.onsetStats && typeof body.onsetStats === 'object'
        ? {
            total: clampNumber(body.onsetStats.total, 0, 50000, 0),
            kickCandidates: clampNumber(body.onsetStats.kickCandidates, 0, 50000, 0),
            percussionCandidates: clampNumber(body.onsetStats.percussionCandidates, 0, 50000, 0),
            hatCandidates: clampNumber(body.onsetStats.hatCandidates, 0, 50000, 0),
          }
        : null;

    const loudnessSummary =
      body.loudness && typeof body.loudness === 'object'
        ? {
            integratedLufs:
              typeof body.loudness.integratedLufs === 'number'
                ? Number(body.loudness.integratedLufs.toFixed(1))
                : null,
            loudnessRangeLu:
              typeof body.loudness.loudnessRangeLu === 'number'
                ? Number(body.loudness.loudnessRangeLu.toFixed(1))
                : null,
            samplePeakDbfs:
              typeof body.loudness.samplePeakDbfs === 'number'
                ? Number(body.loudness.samplePeakDbfs.toFixed(2))
                : null,
            truePeakDbtp:
              typeof body.loudness.truePeakDbtp === 'number'
                ? Number(body.loudness.truePeakDbtp.toFixed(2))
                : null,
            stereoCorrelation:
              typeof body.loudness.stereoCorrelation === 'number'
                ? Number(body.loudness.stereoCorrelation.toFixed(2))
                : null,
          }
        : null;

    // Compact downsampled energy contour (max 64 points) so Gemini can reason over full track structure
    const energyContour = Array.isArray(body.energyContour)
      ? body.energyContour.slice(0, 64).map((p: Record<string, unknown>) => ({
          t: clampNumber(p?.timeSec, 0, 3600, 0),
          rms: clampNumber(p?.rmsDb, -100, 6, -30),
          low: clampNumber(p?.lowEnergy, 0, 1000, 0),
          tr: clampNumber(p?.transientDensity, 0, 100, 0),
        }))
      : [];

    const promptPayload = {
      trackTitle,
      bpm,
      preRollSeconds,
      durationSec,
      keyLabel,
      dawEdition,
      measurementSource,
      referenceNotes,
      loudnessSummary,
      spectralSummary,
      onsetStats,
      timelineSummary,
      energyContour,
    };

    const systemPrompt = [
      'You are an experienced Industrial Hard Techno & Warehouse Techno audio analyst assisting Ableton Live reconstruction.',
      'CRITICAL TRUTHFULNESS RULES:',
      '1. You are ONLY seeing DSP summary features and metadata (NOT separated stems). NEVER claim stem separation or exact acoustic facts not present in the provided JSON.',
      '2. Treat all observations as interpretive hypotheses ("AI-Suggested") to help the producer verify in their DAW.',
      '3. Be concrete, technical, and concise. All arrangementSuggestions MUST be strictly chronological, non-overlapping, with valid categories (Intro, Break, Build-up, Drop, Outro) and 0 <= startSec < endSec <= durationSec.',
      '4. If vocal presence cannot be confirmed from DSP features alone, explicitly state that vocal cues require listening verification on the audio file.',
      '5. Tailor sound-design suggestions to the requested Ableton edition (e.g. if Ableton Live 12 Lite, mention only Lite-compatible devices like Drift, Drum Rack, Simpler, Channel EQ, EQ Three, Saturator, Overdrive, Compressor, Auto Filter, Utility, Reverb, Delay, Gate, Limiter).',
    ].join('\n');

    try {
      const runGenerate =
        options.generateContentFn ??
        (async ({
          model,
          contents: reqContents,
          config: reqConfig,
          timeoutMs,
        }: {
          model: string;
          contents: unknown;
          config: unknown;
          timeoutMs: number;
        }) => {
          const ai = new GoogleGenAI({
            apiKey: apiKey!,
            httpOptions: {
              headers: { 'User-Agent': 'aistudio-build' },
              timeout: timeoutMs,
            },
          });
          return ai.models.generateContent({
            model,
            contents: reqContents as Parameters<typeof ai.models.generateContent>[0]['contents'],
            config: reqConfig as Parameters<typeof ai.models.generateContent>[0]['config'],
          });
        });

      const requestConfig = {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            overallSummary: { type: Type.STRING },
            arrangementSuggestions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  startSec: { type: Type.NUMBER },
                  endSec: { type: Type.NUMBER },
                  label: { type: Type.STRING },
                  category: { type: Type.STRING },
                  energyNote: { type: Type.STRING },
                  confidence: { type: Type.NUMBER },
                },
                required: [
                  'startSec',
                  'endSec',
                  'label',
                  'category',
                  'energyNote',
                  'confidence',
                ],
              },
            },
            kickBehavior: { type: Type.STRING },
            bassRumbleBehavior: { type: Type.STRING },
            percussionEntries: { type: Type.STRING },
            vocalCues: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  timeRange: { type: Type.STRING },
                  observation: { type: Type.STRING },
                  confidence: { type: Type.NUMBER },
                },
                required: ['timeRange', 'observation', 'confidence'],
              },
            },
            synthAtmosphere: { type: Type.STRING },
            transitionsAndFills: { type: Type.STRING },
          },
          required: [
            'overallSummary',
            'arrangementSuggestions',
            'kickBehavior',
            'bassRumbleBehavior',
            'percussionEntries',
            'vocalCues',
            'synthAtmosphere',
            'transitionsAndFills',
          ],
        },
      };

      const contents = [
        {
          role: 'user' as const,
          parts: [
            {
              text: `${systemPrompt}\n\nAnalyze this TrackSpec Studio DSP payload and return structured JSON:\n${JSON.stringify(promptPayload)}`,
            },
          ],
        },
      ];

      let usedModel = GEMINI_MODEL;
      let response;
      try {
        response = await runGenerate({
          model: GEMINI_MODEL,
          contents,
          config: {
            ...requestConfig,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
          timeoutMs: 9000,
        });
      } catch (primaryErr) {
        const msg = primaryErr instanceof Error ? primaryErr.message : '';
        const errName = primaryErr instanceof Error ? primaryErr.name : '';
        const status =
          typeof primaryErr === 'object' && primaryErr !== null && 'status' in primaryErr
            ? Number((primaryErr as { status?: unknown }).status)
            : NaN;
        if (
          status === 429 ||
          status === 503 ||
          status === 504 ||
          errName === 'AbortError' ||
          /\b429\b|\b503\b|\b504\b|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|high demand|quota|timed? ?out|abort/i.test(msg)
        ) {
          usedModel = GEMINI_FALLBACK_MODEL;
          response = await runGenerate({
            model: usedModel,
            contents,
            config: requestConfig,
            timeoutMs: 15000,
          });
        } else {
          throw primaryErr;
        }
      }

      const rawText = response.text;
      if (!rawText) {
        res.status(502).json({ error: 'Gemini returned an empty response.' });
        return;
      }

      const validated = validateGeminiInterpretationResponse(rawText, {
        durationSec,
        model: usedModel,
      });

      if (!validated.ok) {
        res.status(502).json({
          error: `Gemini response failed schema validation: ${validated.errors.join('; ')}`,
          validationErrors: validated.errors,
        });
        return;
      }

      res.json({ interpretation: validated.interpretation });
    } catch (err) {
      const classified = classifyGeminiApiError(err, apiKey);
      if (classified.retryAfterSec) {
        res.setHeader('Retry-After', String(classified.retryAfterSec));
      }
      res.status(classified.status).json({
        error: classified.error,
      });
    }
  });

  if (!options.disableStaticMiddleware) {
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(__dirname, 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  return app;
}

if (process.env.TRACKSPEC_NO_LISTEN !== '1') {
  createApp()
    .then((app) => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`TrackSpec Studio server listening on http://0.0.0.0:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
