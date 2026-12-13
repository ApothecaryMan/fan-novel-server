import { z } from 'zod';

// ==========================================
// Reading synchronization v2 protocol contracts.
//
// The v2 channel is intentionally separate from the legacy sync payloads.
// Every object below is allowlisted and strict. In particular, a Free request
// cannot add a Pro-only key and have it silently stripped by Zod: the parser
// reports a structured `pro_fields_not_allowed` issue before a route can write.
// ==========================================

export const READING_SYNC_VERSION = 2 as const;
export const readingPlanSchema = z.enum(['free', 'pro']);
export const syncVersionSchema = z.literal(READING_SYNC_VERSION);
export const COMPLETION_THRESHOLD = 85;
export const MAX_SESSIONS_PER_PUSH = 500;
export const MAX_COLLECTION_ROWS = 500;
export const MAX_NOVEL_ID_LENGTH = 100;
export const MAX_SECONDS_PER_SESSION = 86_400;
export const MAX_WORDS_PER_SESSION = 1_000_000;
export const MAX_WPM = 1_000;

export const CLIENT_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Derive an allowlist from the schema shape so field renames stay in sync. */
type ShapeKey<T extends z.ZodRawShape> = Extract<keyof T, string>;

function keysOfShape<T extends z.ZodRawShape>(shape: T): readonly ShapeKey<T>[] {
  return Object.keys(shape) as ShapeKey<T>[];
}

const FREE_ENVELOPE_FORBIDDEN_KEYS = [
  'library',
  'history',
  'chapterStates',
  'novels',
] as const;

const finiteInteger = () => z.number().finite().int().safe();
const epochMilliseconds = () => finiteInteger().nonnegative();
const nonNegativeInteger = () => finiteInteger().nonnegative();
const percentage = () => z.number().finite().min(0).max(100);
const levelProgress = () => z.number().finite().min(0).max(1);
export const epochMillisecondsSchema = epochMilliseconds;
export const nonNegativeIntegerSchema = nonNegativeInteger;
export const percentageSchema = percentage;
export const levelProgressSchema = levelProgress;

const validCalendarDay = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  if (year < 1) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

export const readDaySchema = z.string().refine(validCalendarDay, {
  message: 'readDay must be a valid YYYY-MM-DD calendar date',
  params: { code: 'invalid_read_day' },
});

export const novelIdSchema = z.union([
  z.string().trim().min(1).max(MAX_NOVEL_ID_LENGTH),
  z.number().finite().int().safe().transform(String),
]);

export const chapterIdSchema = z.number().finite().int().safe().positive();
export const secondsSchema = z.number().finite().int().min(0).max(MAX_SECONDS_PER_SESSION);
export const wordsSchema = z.number().finite().int().min(0).max(MAX_WORDS_PER_SESSION);
export const minuteOfDaySchema = z.number().finite().int().min(0).max(1439);

export const isoDateTimeSchema = z.string().datetime({ offset: true });
export const cursorSchema = z.string().trim().min(1).max(1024).nullable();

/**
 * Build a strict object schema while retaining a useful error code for
 * unknown fields. Zod's built-in `.strict()` reports `unrecognized_keys` but
 * cannot distinguish a Free client trying to smuggle Pro data from a typo.
 * The preflight adds a custom issue and removes the unknown key only after that
 * issue has made the parse fail; the inner schema remains `.strict()` as a
 * second line of defense.
 */
function strictObject<T extends z.ZodRawShape>(
  shape: T,
  options: {
    forbiddenKeys?: readonly string[];
    forbiddenCode?: string;
  } = {},
) {
  const allowedKeys = new Set(Object.keys(shape));
  const forbiddenKeys = new Set(options.forbiddenKeys ?? []);
  const forbiddenCode = options.forbiddenCode ?? 'forbidden_field';

  return z.preprocess((value, ctx) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      let hasUnknownKey = false;
      for (const key of Object.keys(value as Record<string, unknown>)) {
        if (allowedKeys.has(key)) continue;
        hasUnknownKey = true;
        const code = forbiddenKeys.has(key) ? forbiddenCode : 'unknown_key';
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: code,
          params: { code, key },
        });
      }
      if (hasUnknownKey) {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).filter(([key]) => allowedKeys.has(key)),
        );
      }
    }
    return value;
  }, z.object(shape).strict());
}

function withCompletionConsistency<T extends z.ZodTypeAny>(
  schema: T,
): z.ZodEffects<T, z.output<T>, z.input<T>> {
  return schema.superRefine((value, ctx) => {
    if (value === null || typeof value !== 'object') return;
    const candidate = value as { progressPercent?: unknown; completed?: unknown };
    if (typeof candidate.progressPercent !== 'number' || typeof candidate.completed !== 'boolean') return;
    const shouldBeCompleted = candidate.progressPercent >= COMPLETION_THRESHOLD;
    if (candidate.completed !== shouldBeCompleted) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed'],
        message: 'completion_mismatch',
        params: { code: 'completion_mismatch' },
      });
    }
  });
}

function withProWordPlausibility<T extends z.ZodTypeAny>(
  schema: T,
): z.ZodEffects<T, z.output<T>, z.input<T>> {
  return schema.superRefine((value, ctx) => {
    if (value === null || typeof value !== 'object') return;
    const candidate = value as { seconds?: unknown; words?: unknown };
    if (typeof candidate.seconds !== 'number' || typeof candidate.words !== 'number') return;

    const maxWords = Math.floor((MAX_WPM * candidate.seconds) / 60);
    if (candidate.words > maxWords) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['words'],
        message: 'implausible_word_count',
        params: { code: 'implausible_word_count', maxWords },
      });
    }
  });
}

const remainingTimeSchema = strictObject({
  seconds: nonNegativeInteger().nullable(),
  minutes: nonNegativeInteger().nullable(),
});

const activityDaySchema = strictObject({
  date: readDaySchema,
  activeSeconds: nonNegativeInteger(),
});

const mostReadNovelSchema = strictObject({
  novelId: novelIdSchema,
  title: z.string().trim().max(255).nullable().optional(),
  activeSeconds: nonNegativeInteger(),
  words: nonNegativeInteger(),
  chapters: nonNegativeInteger(),
});

const completedNovelSchema = strictObject({
  novelId: novelIdSchema,
  title: z.string().trim().max(255).nullable().optional(),
});

const freeStatsShape = {
  level: z.number().finite().int().min(1).max(50),
  levelProgress: levelProgress(),
  totalSecondsRead: nonNegativeInteger(),
  uniqueInAppCompletedChapters: nonNegativeInteger(),
  currentStreakDays: nonNegativeInteger().optional(),
  longestStreakDays: nonNegativeInteger().optional(),
  commentsWritten: nonNegativeInteger().optional(),
  ratingsGiven: nonNegativeInteger().optional(),
};

const proStatsShape = {
  asOfDay: readDaySchema,
  level: z.number().finite().int().min(1).max(50),
  tier: z.number().finite().int().min(1).max(5),
  levelProgress: levelProgress(),
  remainingTime: remainingTimeSchema,
  totalSecondsRead: nonNegativeInteger(),
  currentStreakDays: nonNegativeInteger(),
  longestStreakDays: nonNegativeInteger(),
  totalWords: nonNegativeInteger(),
  uniqueInAppCompletedChapters: nonNegativeInteger(),
  last7DaysActivity: z.array(activityDaySchema).length(7),
  yearlyActivity: z.record(readDaySchema, nonNegativeInteger()),
  hourlyDistribution: z.array(nonNegativeInteger()).length(24),
  mostReadNovels: z.array(mostReadNovelSchema).max(100),
  mostReadNovelsTruncated: z.boolean(),
  completedNovels: z.array(completedNovelSchema).max(100),
  commentsWritten: nonNegativeInteger().optional(),
  ratingsGiven: nonNegativeInteger().optional(),
};

export const FREE_STATS_KEYS = keysOfShape(freeStatsShape);
export const PRO_STATS_KEYS = keysOfShape(proStatsShape);

/**
 * Pro aggregates that a Free response must never contain. Derived once here so
 * every privacy assertion compares against the same derived allowlist instead of
 * re-filtering the two key lists at each call site.
 */
export const PRO_ONLY_STATS_KEYS: readonly string[] = PRO_STATS_KEYS.filter(
  (key) => !(FREE_STATS_KEYS as readonly string[]).includes(key),
);

const FREE_SESSION_FORBIDDEN_KEYS = [
  // Pro session dimensions.
  'words',
  'minuteOfDay',
  'readDay',
  'genre',
  // Privacy/file fields that are not valid reading evidence.
  'fullWords',
  'scrollY',
  'content',
  'cover',
  'filePath',
  'novelCover',
  'coverUrl',
  // Aggregate/client-authoritative fields.
  ...PRO_STATS_KEYS,
  'asOfDay',
  'readingStats',
  'stats',
  'summary',
  'isPro',
  'statsPlan',
  'isRead',
  'isCompleted',
  'totalWordsRead',
  'totalChaptersCompleted',
  'totalNovelsCompleted',
  'lastReadDate',
  'last7DaysActivity',
  'yearlyActivity',
  'hourlyDistribution',
  'averageWPM',
  'genreDistribution',
  'mostReadNovels',
  'mostReadNovelsTruncated',
  'completedNovels',
] as const;

export const freeStatsSchema = strictObject(freeStatsShape, {
  forbiddenKeys: PRO_STATS_KEYS,
  forbiddenCode: 'pro_fields_not_allowed',
});

export const syncUserSchema = strictObject({
  externalId: z.string().trim().min(1).max(255),
});

export const deviceIdSchema = z.string().trim().min(1).max(100).optional();
export const clientSessionIdSchema = z.string().regex(CLIENT_SESSION_ID_PATTERN);
export const progressPercentSchema = percentage();

/**
 * Explicit opt-in for the two Free streak fields (`currentStreakDays`,
 * `longestStreakDays`). Shipped clients validate the Free aggregate with an
 * exact 4-key allowlist, so a Free response that always carried the streaks
 * would make every old client reject it. Without this flag a Free response is
 * byte-for-byte the old 4-key shape; with it (numeric or string `"1"`,
 * boolean `true`) the response carries all six keys.
 */
const freeStreaksFlagSchema = z.union([
  z.literal(1),
  z.literal(0),
  z.literal('1'),
  z.literal('0'),
  z.literal(true),
  z.literal(false),
  z.literal('true'),
  z.literal('false'),
]).optional();

export function isFreeStreaksOptIn(value: unknown): boolean {
  return value === 1 || value === '1' || value === true || value === 'true';
}

const freeSessionShape = {
  clientSessionId: clientSessionIdSchema,
  novelId: novelIdSchema,
  chapterId: chapterIdSchema,
  seconds: secondsSchema,
  progressPercent: progressPercentSchema,
  completed: z.boolean(),
  ts: epochMilliseconds(),
};

const freeSessionBaseSchema = strictObject(freeSessionShape, {
  forbiddenKeys: FREE_SESSION_FORBIDDEN_KEYS,
  forbiddenCode: 'pro_fields_not_allowed',
});
export const freeSessionSchema = withCompletionConsistency(freeSessionBaseSchema);

const proSessionShape = {
  ...freeSessionShape,
  words: wordsSchema,
  minuteOfDay: minuteOfDaySchema,
  readDay: readDaySchema,
};

export const FREE_SESSION_KEYS = keysOfShape(freeSessionShape);
export const PRO_SESSION_KEYS = keysOfShape(proSessionShape);

const proSessionBaseSchema = strictObject(proSessionShape, {
  forbiddenKeys: [
    'fullWords',
    'scrollY',
    'content',
    'cover',
    'filePath',
    'novelCover',
    'coverUrl',
  ],
  forbiddenCode: 'forbidden_field',
});
export const proSessionSchema = withProWordPlausibility(
  withCompletionConsistency(proSessionBaseSchema),
);

const proStatsBaseSchema = strictObject(proStatsShape);

function withRemainingTimeConsistency<T extends z.ZodTypeAny>(
  schema: T,
): z.ZodEffects<T, z.output<T>, z.input<T>> {
  return schema.superRefine((value, ctx) => {
    if (value === null || typeof value !== 'object') return;
    const candidate = value as {
      level?: unknown;
      remainingTime?: { seconds?: unknown; minutes?: unknown };
    };
    if (typeof candidate.level !== 'number'
      || candidate.remainingTime === null
      || typeof candidate.remainingTime !== 'object') return;

    const atMaxLevel = candidate.level === 50;
    const secondsIsNull = candidate.remainingTime.seconds === null;
    const minutesIsNull = candidate.remainingTime.minutes === null;
    const remainingTimeIsValid = atMaxLevel
      ? secondsIsNull && minutesIsNull
      : !secondsIsNull && !minutesIsNull;
    if (!remainingTimeIsValid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['remainingTime'],
        message: 'remaining_time_mismatch',
        params: { code: 'remaining_time_mismatch' },
      });
    }
  });
}

export const proStatsSchema = withRemainingTimeConsistency(proStatsBaseSchema);

const categoryIdsSchema = z.array(z.string().trim().min(1).max(100)).max(100);

export const readingSyncLibraryItemSchema = strictObject({
  novelId: novelIdSchema,
  sourceId: z.string().trim().max(100).nullable().optional(),
  categoryIds: categoryIdsSchema.optional(),
  lastReadChapterId: chapterIdSchema.nullable().optional(),
  lastReadChapterNumber: nonNegativeInteger().nullable().optional(),
  lastReadChapterTitle: z.string().trim().max(255).nullable().optional(),
  progressPercent: percentage().optional(),
  lastReadAt: isoDateTimeSchema.nullable().optional(),
  addedAt: isoDateTimeSchema.nullable().optional(),
  updatedAt: epochMilliseconds().optional(),
  deletedAt: epochMilliseconds().nullable().optional(),
}, {
  forbiddenKeys: ['content', 'cover', 'coverUrl', 'novelCover', 'filePath', 'scrollY'],
  forbiddenCode: 'forbidden_field',
});

export const readingSyncNovelMetadataSchema = strictObject({
  novelId: novelIdSchema,
  title: z.string().trim().max(255),
  genre: z.string().trim().max(100),
  sourceId: z.string().trim().max(100).nullable().optional(),
  totalChapters: nonNegativeInteger().nullable().optional(),
  updatedAt: epochMilliseconds(),
}, {
  forbiddenKeys: ['cover', 'coverUrl', 'novelCover', 'content', 'filePath', 'scrollY'],
  forbiddenCode: 'forbidden_field',
});

const freeReadingSyncPushShape = {
  syncVersion: syncVersionSchema,
  user: syncUserSchema,
  deviceId: deviceIdSchema,
  sessions: z.array(freeSessionSchema).max(MAX_SESSIONS_PER_PUSH),
};
export const freeReadingSyncPushSchema = strictObject(freeReadingSyncPushShape, {
  forbiddenKeys: FREE_ENVELOPE_FORBIDDEN_KEYS,
  forbiddenCode: 'pro_fields_not_allowed',
});

const proReadingSyncPushShape = {
  syncVersion: syncVersionSchema,
  user: syncUserSchema,
  deviceId: deviceIdSchema,
  sessions: z.array(proSessionSchema).max(MAX_SESSIONS_PER_PUSH),
  library: z.array(readingSyncLibraryItemSchema).max(MAX_COLLECTION_ROWS).optional(),
  novels: z.array(readingSyncNovelMetadataSchema).max(MAX_COLLECTION_ROWS).optional(),
};
export const proReadingSyncPushSchema = strictObject(proReadingSyncPushShape, {
  forbiddenKeys: ['content', 'cover', 'coverUrl', 'filePath', 'scrollY'],
  forbiddenCode: 'forbidden_field',
});

const freeReadingSyncPullShape = {
  syncVersion: syncVersionSchema,
  user: syncUserSchema,
  deviceId: deviceIdSchema,
  readingStatsTz: z.string().trim().min(1).max(100).optional(),
  readingStatsTzOffset: z.number().finite().int().min(-720).max(840).optional(),
  readingStatsFreeStreaks: freeStreaksFlagSchema,
};
export const freeReadingSyncPullSchema = strictObject(freeReadingSyncPullShape, {
  forbiddenKeys: FREE_ENVELOPE_FORBIDDEN_KEYS,
  forbiddenCode: 'pro_fields_not_allowed',
});

export const readingStatsQuerySchema = strictObject({
  libraryCursor: cursorSchema,
  sessionCursor: cursorSchema,
  year: z.number().finite().int().min(1).max(9999),
  readingStatsTz: z.string().trim().min(1).max(100).optional(),
  readingStatsTzOffset: z.number().finite().int().min(-720).max(840).optional(),
  // Accepted and ignored on the Pro channel (Pro streaks are always present);
  // a plan-agnostic client can send one envelope shape for both plans.
  readingStatsFreeStreaks: freeStreaksFlagSchema,
  // Optional opt-in used by newer clients: on a cursor page (sessionCursor
  // non-null) skip the full-history stats recomputation and omit `stats` from
  // the response. Shipped clients never send it and still receive `stats` on
  // every page, because their strict reader requires the field.
  omitStats: z.boolean().optional(),
});

const proReadingSyncPullShape = {
  syncVersion: syncVersionSchema,
  user: syncUserSchema,
  deviceId: deviceIdSchema,
  // Accepted and ignored (see above); keeps a shared pull envelope valid.
  readingStatsFreeStreaks: freeStreaksFlagSchema,
  readingStats: readingStatsQuerySchema,
};
export const proReadingSyncPullSchema = strictObject(proReadingSyncPullShape);

// A plan-neutral union is useful to a route after it has resolved the plan;
// neither branch accepts a client-supplied `plan` key.
export const readingSyncPushSchema = z.union([
  freeReadingSyncPushSchema,
  proReadingSyncPushSchema,
]);
export const readingSyncPullSchema = z.union([
  freeReadingSyncPullSchema,
  proReadingSyncPullSchema,
]);

const successSchema = z.literal(true);
const acceptedSessionIdsSchema = z.array(clientSessionIdSchema).max(MAX_SESSIONS_PER_PUSH);

export const freeReadingSyncAppliedCountsSchema = strictObject({
  sessions: nonNegativeInteger(),
});
export const proReadingSyncAppliedCountsSchema = strictObject({
  sessions: nonNegativeInteger(),
  library: nonNegativeInteger(),
  novels: nonNegativeInteger(),
});

// A push response deliberately carries NO `stats`.
//
// Nothing consumes it: the client validates the envelope and then reads only
// `acceptedSessionIds` and `applied` (its flush result has no stats field). On
// the Pro channel the aggregate cost three unbounded scans of the account's
// entire history per push, which is the single hottest write path there is.
// The aggregate still ships on PULL, where it is actually read.
export const freeReadingSyncPushResponseSchema = strictObject({
  success: successSchema,
  plan: z.literal('free'),
  serverNow: epochMilliseconds(),
  applied: freeReadingSyncAppliedCountsSchema,
  acceptedSessionIds: acceptedSessionIdsSchema,
});

export const proReadingSyncPushResponseSchema = strictObject({
  success: successSchema,
  plan: z.literal('pro'),
  serverNow: epochMilliseconds(),
  applied: proReadingSyncAppliedCountsSchema,
  acceptedSessionIds: acceptedSessionIdsSchema,
});

export const readingSyncPushResponseSchema = z.union([
  freeReadingSyncPushResponseSchema,
  proReadingSyncPushResponseSchema,
]);

export const freeReadingSyncPullResponseSchema = strictObject({
  success: successSchema,
  plan: z.literal('free'),
  stats: freeStatsSchema,
});

export const readingSyncLibraryPageSchema = strictObject({
  rows: z.array(readingSyncLibraryItemSchema).max(MAX_COLLECTION_ROWS),
  nextCursor: cursorSchema,
});
export const readingSyncSessionPageSchema = strictObject({
  rows: z.array(proSessionSchema).max(MAX_COLLECTION_ROWS),
  nextCursor: cursorSchema,
});

export const proReadingSyncPullResponseSchema = strictObject({
  success: successSchema,
  plan: z.literal('pro'),
  library: readingSyncLibraryPageSchema,
  sessions: readingSyncSessionPageSchema,
  stats: proStatsSchema,
});

export const readingSyncPullResponseSchema = z.union([
  freeReadingSyncPullResponseSchema,
  proReadingSyncPullResponseSchema,
]);

// Reset and per-novel delete envelopes. Plan-neutral on purpose: both plans
// share the reading_sessions table, and neither request carries Pro fields.
// Old clients never call these, so the shapes are new; the fields stay
// optional/additive so a future client can extend them without breaking this.
export const readingSyncResetRequestSchema = strictObject({
  syncVersion: syncVersionSchema.optional(),
  user: syncUserSchema,
  deviceId: deviceIdSchema,
  readingStatsFreeStreaks: freeStreaksFlagSchema,
});

export const readingSyncDeleteNovelRequestSchema = strictObject({
  syncVersion: syncVersionSchema.optional(),
  user: syncUserSchema,
  deviceId: deviceIdSchema,
  novelId: novelIdSchema,
  readingStatsFreeStreaks: freeStreaksFlagSchema,
});

export const readingSyncUserSchema = syncUserSchema;
export const freeStatsProjectionSchema = freeStatsSchema;
export const proStatsProjectionSchema = proStatsSchema;
export const readingSyncVersionSchema = syncVersionSchema;
export const readingSyncStatsQuerySchema = readingStatsQuerySchema;

export type ReadingPlan = z.infer<typeof readingPlanSchema>;
export type FreeSession = z.infer<typeof freeSessionSchema>;
export type ProSession = z.infer<typeof proSessionSchema>;
export type FreeStats = z.infer<typeof freeStatsSchema>;
export type ProStats = z.infer<typeof proStatsSchema>;
export type ProRemainingTime = z.infer<typeof remainingTimeSchema>;
export type ProActivityDay = z.infer<typeof activityDaySchema>;
export type ProMostReadNovel = z.infer<typeof mostReadNovelSchema>;
export type ProCompletedNovel = z.infer<typeof completedNovelSchema>;
export type ReadingSyncUser = z.infer<typeof syncUserSchema>;
export type FreeReadingSyncPush = z.infer<typeof freeReadingSyncPushSchema>;
export type ProReadingSyncPush = z.infer<typeof proReadingSyncPushSchema>;
export type ReadingSyncPush = z.infer<typeof readingSyncPushSchema>;
export type FreeReadingSyncPull = z.infer<typeof freeReadingSyncPullSchema>;
export type ProReadingSyncPull = z.infer<typeof proReadingSyncPullSchema>;
export type ReadingSyncPull = z.infer<typeof readingSyncPullSchema>;
export type FreeReadingSyncAppliedCounts = z.infer<typeof freeReadingSyncAppliedCountsSchema>;
export type ProReadingSyncAppliedCounts = z.infer<typeof proReadingSyncAppliedCountsSchema>;
export type ReadingSyncAppliedCounts =
  | FreeReadingSyncAppliedCounts
  | ProReadingSyncAppliedCounts;
export type FreeReadingSyncPushResponse = z.infer<typeof freeReadingSyncPushResponseSchema>;
export type ProReadingSyncPushResponse = z.infer<typeof proReadingSyncPushResponseSchema>;
export type ReadingSyncPushResponse = z.infer<typeof readingSyncPushResponseSchema>;
export type FreeReadingSyncPullResponse = z.infer<typeof freeReadingSyncPullResponseSchema>;
export type ProReadingSyncPullResponse = z.infer<typeof proReadingSyncPullResponseSchema>;
export type ReadingSyncPullResponse = z.infer<typeof readingSyncPullResponseSchema>;
export interface FreeReadingStatsSnapshot {
  plan: 'free';
  stats: FreeStats;
}
export interface ProReadingStatsSnapshot {
  plan: 'pro';
  stats: ProStats;
}
export type ReadingStatsSnapshot = FreeReadingStatsSnapshot | ProReadingStatsSnapshot;
export type ReadingSyncPage<T> = {
  rows: T[];
  nextCursor: string | null;
};
export type ReadingSyncLibraryPage = z.infer<typeof readingSyncLibraryPageSchema>;
export type ReadingSyncSessionPage = z.infer<typeof readingSyncSessionPageSchema>;
export type ReadingStatsQuery = z.infer<typeof readingStatsQuerySchema>;
export type ReadingSyncLibraryItem = z.infer<typeof readingSyncLibraryItemSchema>;
export type ReadingSyncNovelMetadata = z.infer<typeof readingSyncNovelMetadataSchema>;
export type ReadingSyncResetRequest = z.infer<typeof readingSyncResetRequestSchema>;
export type ReadingSyncDeleteNovelRequest = z.infer<typeof readingSyncDeleteNovelRequestSchema>;

export type ReadingSyncErrorCode =
  | 'pro_fields_not_allowed'
  | 'forbidden_field'
  | 'unknown_key'
  | 'completion_mismatch'
  | 'implausible_word_count'
  | 'remaining_time_mismatch'
  | 'invalid_sync_payload';

function issueCode(issue: z.ZodIssue): string | null {
  if (!('params' in issue)) return null;
  const params = issue.params as { code?: unknown } | undefined;
  return typeof params?.code === 'string' ? params.code : null;
}

/** Error thrown by the convenience parsers; routes can map `code` to a status. */
export class ReadingSyncContractError extends Error {
  readonly code: ReadingSyncErrorCode;
  readonly issues: z.ZodIssue[];

  constructor(error: unknown) {
    const isZodError = error instanceof z.ZodError;
    const issues = isZodError ? error.issues : [];
    const discoveredCodes = issues.map(issueCode).filter((code): code is string => Boolean(code));
    const priority: readonly ReadingSyncErrorCode[] = [
      'pro_fields_not_allowed',
      'forbidden_field',
      'completion_mismatch',
      'implausible_word_count',
      'remaining_time_mismatch',
      'unknown_key',
    ];
    const code = priority.find((candidate) => discoveredCodes.includes(candidate))
      ?? 'invalid_sync_payload';
    const detail = issues.length > 0 ? issues.map((issue) => issue.message).join('; ') : 'invalid payload';
    super(`${code}: ${detail}`);
    this.name = 'ReadingSyncContractError';
    this.code = code;
    this.issues = issues;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function parseContract<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T {
  try {
    return schema.parse(input);
  } catch (error) {
    if (error instanceof ReadingSyncContractError) throw error;
    throw new ReadingSyncContractError(error);
  }
}

export function parseFreeSession(input: unknown): FreeSession {
  return parseContract(freeSessionSchema, input);
}

export function parseProSession(input: unknown): ProSession {
  return parseContract(proSessionSchema, input);
}

export function parseFreeStats(input: unknown): FreeStats {
  return parseContract(freeStatsSchema, input);
}

export function parseProStats(input: unknown): ProStats {
  return parseContract(proStatsSchema, input);
}

export function parseFreeReadingSyncPush(input: unknown): FreeReadingSyncPush {
  return parseContract(freeReadingSyncPushSchema, input);
}

export function parseProReadingSyncPush(input: unknown): ProReadingSyncPush {
  return parseContract(proReadingSyncPushSchema, input);
}

export function parseFreeReadingSyncPull(input: unknown): FreeReadingSyncPull {
  return parseContract(freeReadingSyncPullSchema, input);
}

export function parseProReadingSyncPull(input: unknown): ProReadingSyncPull {
  return parseContract(proReadingSyncPullSchema, input);
}

/**
 * Serialize the Free fields, preserving whatever the input carries.
 *
 * The streak keys are present in the output ONLY when the input carries them:
 * `loadFreeStatsForUser` includes them solely on explicit opt-in
 * (`readingStatsFreeStreaks`), so old clients keep receiving byte-for-byte the
 * old 4-key shape while opted-in clients get all six. Nothing here invents or
 * drops keys — the opt-in gate lives at the load layer.
 */
export function freeProjection(input: FreeStats | ProStats): FreeStats {
  const projected: FreeStats = {
    level: input.level,
    levelProgress: input.levelProgress,
    totalSecondsRead: input.totalSecondsRead,
    uniqueInAppCompletedChapters: input.uniqueInAppCompletedChapters,
  };
  const current = (input as Partial<ProStats> & Partial<FreeStats>).currentStreakDays;
  const longest = (input as Partial<ProStats> & Partial<FreeStats>).longestStreakDays;
  if (typeof current === 'number' && Number.isSafeInteger(current) && current >= 0) {
    projected.currentStreakDays = current;
  }
  if (typeof longest === 'number' && Number.isSafeInteger(longest) && longest >= 0) {
    projected.longestStreakDays = longest;
  }
  const activity = input as Partial<FreeStats> & Partial<ProStats>;
  if (typeof activity.commentsWritten === 'number' && Number.isSafeInteger(activity.commentsWritten) && activity.commentsWritten >= 0) {
    projected.commentsWritten = activity.commentsWritten;
  }
  if (typeof activity.ratingsGiven === 'number' && Number.isSafeInteger(activity.ratingsGiven) && activity.ratingsGiven >= 0) {
    projected.ratingsGiven = activity.ratingsGiven;
  }
  return projected;
}

export const projectFreeStats = freeProjection;

/** Serialize every approved Pro aggregate/data key without spreading input. */
export function proProjection(input: ProStats): ProStats {
  const projected: ProStats = {
    asOfDay: input.asOfDay,
    level: input.level,
    tier: input.tier,
    levelProgress: input.levelProgress,
    remainingTime: {
      seconds: input.remainingTime.seconds,
      minutes: input.remainingTime.minutes,
    },
    totalSecondsRead: input.totalSecondsRead,
    currentStreakDays: input.currentStreakDays,
    longestStreakDays: input.longestStreakDays,
    totalWords: input.totalWords,
    uniqueInAppCompletedChapters: input.uniqueInAppCompletedChapters,
    last7DaysActivity: input.last7DaysActivity.map((day) => ({
      date: day.date,
      activeSeconds: day.activeSeconds,
    })),
    yearlyActivity: Object.fromEntries(
      Object.entries(input.yearlyActivity).map(([date, activeSeconds]) => [date, activeSeconds]),
    ),
    hourlyDistribution: [...input.hourlyDistribution],
    mostReadNovels: input.mostReadNovels.map((novel) => {
      const projected = {
        novelId: novel.novelId,
        activeSeconds: novel.activeSeconds,
        words: novel.words,
        chapters: novel.chapters,
      } as {
        novelId: string;
        title?: string | null;
        activeSeconds: number;
        words: number;
        chapters: number;
      };
      if (novel.title !== undefined) projected.title = novel.title;
      return projected;
    }),
    mostReadNovelsTruncated: input.mostReadNovelsTruncated,
    completedNovels: input.completedNovels.map((novel) => {
      const projected = { novelId: novel.novelId } as {
        novelId: string;
        title?: string | null;
      };
      if (novel.title !== undefined) projected.title = novel.title;
      return projected;
    }),
  };
  if (typeof input.commentsWritten === 'number' && Number.isSafeInteger(input.commentsWritten) && input.commentsWritten >= 0) {
    projected.commentsWritten = input.commentsWritten;
  }
  if (typeof input.ratingsGiven === 'number' && Number.isSafeInteger(input.ratingsGiven) && input.ratingsGiven >= 0) {
    projected.ratingsGiven = input.ratingsGiven;
  }
  return projected;
}

export const projectProStats = proProjection;

type FreeStatsProjectionInput = FreeStats & Partial<Record<
  Exclude<keyof ProStats, keyof FreeStats>,
  never
>>;

export function projectReadingStats(plan: 'free', input: FreeStatsProjectionInput): FreeStats;
export function projectReadingStats(plan: 'pro', input: ProStats): ProStats;
export function projectReadingStats(
  plan: ReadingPlan,
  input: FreeStats | ProStats,
): FreeStats | ProStats {
  if (plan === 'free') {
    return freeProjection(parseFreeStats(input));
  }
  return proProjection(parseProStats(input));
}
