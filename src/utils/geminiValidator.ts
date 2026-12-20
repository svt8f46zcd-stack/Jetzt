import type {
  AiArrangementSuggestion,
  AiTrackInterpretation,
  SectionCategory,
} from '../types/analysis';

const VALID_CATEGORIES = new Set<SectionCategory>([
  'Intro',
  'Break',
  'Build-up',
  'Drop',
  'Outro',
]);

const STEM_SEPARATION_CLAIM_RE =
  /\b(separated stems|extracted stems|performed stem separation|stem separation (?:completed|performed|succeeded|extracted)|isolated (?:the )?(?:vocal|kick|bass|drum|synth) stems?)\b/i;

const MANDATORY_DISCLAIMER =
  'AI-Suggested interpretation generated from DSP summary metrics only. This does NOT perform audio stem separation or replace verified DSP measurements.';

export interface GeminiValidationOptions {
  durationSec: number;
  model: string;
  generatedAt?: string;
}

export type GeminiValidationResult =
  | { ok: true; interpretation: AiTrackInterpretation }
  | { ok: false; errors: string[] };

export function sanitizeSecretFromText(text: string, secretKey?: string): string {
  let out = text;
  if (secretKey && secretKey.trim().length > 4) {
    out = out.split(secretKey.trim()).join('[REDACTED]');
  }
  out = out.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
  out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  return out;
}

export function classifyGeminiApiError(
  err: unknown,
  secretKey?: string
): { status: number; error: string; retryAfterSec?: number } {
  const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown Gemini API error');
  const statusProp =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  const safeMsg = sanitizeSecretFromText(rawMsg, secretKey);

  if (
    statusProp === 429 ||
    /\b429\b|RESOURCE_EXHAUSTED|rate[ _-]?limit|quota exceeded/i.test(safeMsg)
  ) {
    return {
      status: 429,
      error: 'Gemini API rate limit exceeded. Please wait before retrying.',
      retryAfterSec: 30,
    };
  }

  if (
    statusProp === 503 ||
    /\b503\b|UNAVAILABLE|high demand|overloaded/i.test(safeMsg)
  ) {
    return {
      status: 503,
      error: 'Gemini AI service is temporarily unavailable due to upstream load. Please retry shortly.',
      retryAfterSec: 15,
    };
  }

  const errName = err instanceof Error ? err.name : '';
  if (
    statusProp === 504 ||
    errName === 'AbortError' ||
    /\b504\b|DEADLINE_EXCEEDED|timed? ?out|abort/i.test(safeMsg)
  ) {
    return {
      status: 504,
      error: 'Gemini AI request timed out upstream. Please retry shortly.',
      retryAfterSec: 10,
    };
  }

  if (
    statusProp === 401 ||
    statusProp === 403 ||
    /\b401\b|\b403\b|API_KEY_INVALID|invalid api key|PERMISSION_DENIED/i.test(safeMsg)
  ) {
    return {
      status: 502,
      error: 'Gemini API authentication failed on the server.',
    };
  }

  return {
    status: 502,
    error: `Gemini track interpretation failed: ${safeMsg.slice(0, 220)}`,
  };
}

function clampString(val: string, maxLen: number): string {
  return val.trim().slice(0, maxLen);
}

/**
 * Strictly validates a raw Gemini JSON response against TrackSpec Studio's AiTrackInterpretation schema.
 * - Rejects malformed JSON or missing/wrong-typed required fields.
 * - Rejects invalid timestamps (NaN, < 0, > durationSec) and impossible section boundaries (end <= start, overlaps).
 * - Rejects responses that falsely claim audio stem separation.
 * - Always enforces provenance = 'AI-Suggested' and the mandatory non-stem-separation disclaimer.
 */
export function validateGeminiInterpretationResponse(
  rawText: string,
  options: GeminiValidationOptions
): GeminiValidationResult {
  const errors: string[] = [];
  const durationSec = options.durationSec;

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { ok: false, errors: ['Invalid reference durationSec for validation.'] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, errors: ['Gemini response is not valid JSON.'] };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Gemini response root must be a JSON object.'] };
  }

  const obj = parsed as Record<string, unknown>;

  const requiredStringFields = [
    'overallSummary',
    'kickBehavior',
    'bassRumbleBehavior',
    'percussionEntries',
    'synthAtmosphere',
    'transitionsAndFills',
  ] as const;

  for (const field of requiredStringFields) {
    const val = obj[field];
    if (typeof val !== 'string' || val.trim().length === 0) {
      errors.push(`Missing or empty required string field "${field}".`);
    }
  }

  if (!Array.isArray(obj.arrangementSuggestions)) {
    errors.push('Field "arrangementSuggestions" must be an array.');
  }
  if (!Array.isArray(obj.vocalCues)) {
    errors.push('Field "vocalCues" must be an array.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const rawSuggestions = (obj.arrangementSuggestions as unknown[]).slice(0, 24);
  const arrangementSuggestions: AiArrangementSuggestion[] = [];
  let prevEndSec = -Infinity;

  for (let i = 0; i < rawSuggestions.length; i++) {
    const item = rawSuggestions[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`arrangementSuggestions[${i}] must be an object.`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const startSec = Number(rec.startSec);
    const endSec = Number(rec.endSec);
    const confidence = Number(rec.confidence);
    const rawCat = typeof rec.category === 'string' ? rec.category.trim() : '';
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    const energyNote = typeof rec.energyNote === 'string' ? rec.energyNote.trim() : '';

    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
      errors.push(`arrangementSuggestions[${i}] has non-finite timestamps.`);
      continue;
    }
    if (startSec < 0) {
      errors.push(`arrangementSuggestions[${i}].startSec (${startSec}) is negative.`);
      continue;
    }
    if (endSec > durationSec + 0.05) {
      errors.push(
        `arrangementSuggestions[${i}].endSec (${endSec}) exceeds audio duration (${durationSec}).`
      );
      continue;
    }
    if (endSec <= startSec) {
      errors.push(
        `arrangementSuggestions[${i}] has impossible section boundary: endSec (${endSec}) <= startSec (${startSec}).`
      );
      continue;
    }
    if (startSec < prevEndSec - 0.05) {
      errors.push(
        `arrangementSuggestions[${i}] overlaps or precedes previous section (startSec ${startSec} < prev endSec ${prevEndSec}).`
      );
      continue;
    }
    if (!VALID_CATEGORIES.has(rawCat as SectionCategory)) {
      errors.push(`arrangementSuggestions[${i}].category "${rawCat}" is not a valid SectionCategory.`);
      continue;
    }
    if (!label) {
      errors.push(`arrangementSuggestions[${i}].label must be a non-empty string.`);
      continue;
    }
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      errors.push(`arrangementSuggestions[${i}].confidence (${confidence}) must be within [0, 1].`);
      continue;
    }

    const clampedEnd = Math.min(durationSec, endSec);
    prevEndSec = clampedEnd;

    arrangementSuggestions.push({
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(clampedEnd.toFixed(3)),
      label: clampString(label, 80),
      category: rawCat as SectionCategory,
      energyNote: clampString(energyNote, 240),
      confidence: Number(Math.max(0.05, Math.min(0.95, confidence)).toFixed(2)),
    });
  }

  const rawVocals = (obj.vocalCues as unknown[]).slice(0, 12);
  const vocalCues: Array<{ timeRange: string; observation: string; confidence: number }> = [];
  for (let i = 0; i < rawVocals.length; i++) {
    const item = rawVocals[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`vocalCues[${i}] must be an object.`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const timeRange = typeof rec.timeRange === 'string' ? rec.timeRange.trim() : '';
    const observation = typeof rec.observation === 'string' ? rec.observation.trim() : '';
    const confidence = Number(rec.confidence);

    if (!timeRange) {
      errors.push(`vocalCues[${i}].timeRange must be a non-empty string.`);
      continue;
    }
    if (!observation) {
      errors.push(`vocalCues[${i}].observation must be a non-empty string.`);
      continue;
    }
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      errors.push(`vocalCues[${i}].confidence (${confidence}) must be within [0, 1].`);
      continue;
    }

    // If timeRange contains an explicit numeric second span like "12.5-24.0s", verify bounds
    const secRangeMatch = timeRange.match(/^(-?\d+(?:\.\d+)?)\s*[-–]\s*(-?\d+(?:\.\d+)?)\s*s?$/i);
    if (secRangeMatch) {
      const s = Number(secRangeMatch[1]);
      const e = Number(secRangeMatch[2]);
      if (s < 0 || e > durationSec + 0.05 || e <= s) {
        errors.push(`vocalCues[${i}].timeRange "${timeRange}" has impossible bounds for ${durationSec}s audio.`);
        continue;
      }
    }

    vocalCues.push({
      timeRange: clampString(timeRange, 50),
      observation: clampString(observation, 240),
      confidence: Number(Math.max(0.05, Math.min(0.95, confidence)).toFixed(2)),
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Policy enforcement: reject any false claim of audio stem separation
  const textFieldsToCheck = [
    String(obj.overallSummary),
    String(obj.kickBehavior),
    String(obj.bassRumbleBehavior),
    String(obj.percussionEntries),
    String(obj.synthAtmosphere),
    String(obj.transitionsAndFills),
    ...arrangementSuggestions.map((s) => `${s.label} ${s.energyNote}`),
    ...vocalCues.map((v) => v.observation),
  ];

  for (const txt of textFieldsToCheck) {
    if (STEM_SEPARATION_CLAIM_RE.test(txt)) {
      return {
        ok: false,
        errors: ['Gemini response falsely claimed audio stem separation, which is not performed.'],
      };
    }
  }

  return {
    ok: true,
    interpretation: {
      model: options.model,
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      provenance: 'AI-Suggested',
      overallSummary: clampString(String(obj.overallSummary), 600),
      arrangementSuggestions,
      kickBehavior: clampString(String(obj.kickBehavior), 500),
      bassRumbleBehavior: clampString(String(obj.bassRumbleBehavior), 500),
      percussionEntries: clampString(String(obj.percussionEntries), 500),
      vocalCues,
      synthAtmosphere: clampString(String(obj.synthAtmosphere), 500),
      transitionsAndFills: clampString(String(obj.transitionsAndFills), 500),
      disclaimer: MANDATORY_DISCLAIMER,
    },
  };
}

export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 15, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  check(key: string, now = Date.now()): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const existing = this.hits.get(key);
    if (!existing || now >= existing.resetAt) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, this.maxRequests - 1),
        retryAfterSec: 0,
      };
    }

    if (existing.count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - existing.count),
      retryAfterSec: 0,
    };
  }
}
