import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const MEMORY_KINDS = ['preference', 'fact', 'event', 'procedure'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_ORIGINS = ['user_stated', 'inferred', 'imported'] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

export const MEMORY_STATUSES = [
  'candidate',
  'active',
  'contested',
  'superseded',
  'archived',
] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SENSITIVITIES = ['normal', 'sensitive'] as const;
export type MemorySensitivity = (typeof MEMORY_SENSITIVITIES)[number];

export const SUBJECT_TYPES = ['goal', 'project', 'person', 'topic'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];

export const MEMORY_SCOPE_TYPES = ['user', 'project', 'agent'] as const;
export type MemoryScopeType = (typeof MEMORY_SCOPE_TYPES)[number];

export const MEMORY_AUTHORITIES = ['user', 'agent'] as const;
export type MemoryAuthority = (typeof MEMORY_AUTHORITIES)[number];

export const MEMORY_ACTORS = ['user', 'agent', 'system'] as const;
export type MemoryActor = (typeof MEMORY_ACTORS)[number];

export const REJECTION_REASONS = ['user_rejected', 'superseded', 'forgotten'] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export const MEMORY_AUDIT_ACTIONS = [
  'create',
  'update',
  'add_evidence',
  'confirm',
  'contest',
  'archive',
  'forget',
  'reject',
  'supersede',
  'pin',
  'unpin',
  'lift_rejection',
  'feedback',
] as const;
export type MemoryAuditAction = (typeof MEMORY_AUDIT_ACTIONS)[number];

const DEFAULT_SCOPE_TYPE: MemoryScopeType = 'user';
const DEFAULT_SCOPE_ID = 'owner';
const MAX_SCOPE_ID_CHARS = 200;
const MAX_PINNED_MEMORIES = 20;

const MAX_CONTENT_CHARS = 200;
const MAX_EXCERPT_CHARS = 500;
const MAX_SOURCE_REF_CHARS = 500;
const MAX_SESSION_REF_CHARS = 200;
const MAX_SUBJECT_ID_CHARS = 200;
const MAX_SEARCH_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const MAX_LIST_OFFSET = 100_000;
const MAX_EVIDENCE_PER_WRITE = 50;
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_LIST_LIMIT = 50;
const PROMOTION_MAX_DAY_SPAN = 14;
export const STALE_CANDIDATE_ARCHIVE_DAYS = 30;
export const STALE_CANDIDATE_ARCHIVE_MAX_IMPORTANCE = 3;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryValidationError';
  }
}

export class MemoryNotFoundError extends Error {
  constructor(readonly memoryId: string) {
    super(`memory ${memoryId} not found`);
    this.name = 'MemoryNotFoundError';
  }
}

export class MemoryStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryStateError';
  }
}

export class MemoryPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryPermissionError';
  }
}

export class MemoryRejectedError extends Error {
  constructor(
    readonly rejectionId: string,
    message: string,
  ) {
    super(message);
    this.name = 'MemoryRejectedError';
  }
}

export class MemoryRejectionNotFoundError extends Error {
  constructor(readonly rejectionId: string) {
    super(`memory rejection ${rejectionId} not found`);
    this.name = 'MemoryRejectionNotFoundError';
  }
}

export interface MemoryEvidenceInput {
  readonly sourceRef: string;
  /** The day the fact happened, not the extraction day (`YYYY-MM-DD`). */
  readonly observedAt: string;
  readonly sessionRef?: string | null;
  readonly excerpt?: string | null;
}

export interface MemoryCreateInput {
  readonly kind: MemoryKind;
  readonly content: string;
  readonly origin: MemoryOrigin;
  readonly importance: number;
  readonly sensitivity?: MemorySensitivity;
  readonly subjectType?: SubjectType | null;
  readonly subjectId?: string | null;
  readonly supersedesId?: string | null;
  readonly scopeType?: MemoryScopeType;
  readonly scopeId?: string;
  /** Who performed the write; authority is derived, not caller-supplied. */
  readonly actor?: MemoryActor;
  /** A user may explicitly re-assert a value that was previously rejected. */
  readonly overrideRejection?: boolean;
  readonly evidence: readonly MemoryEvidenceInput[];
}

export interface MemoryEvidenceRecord {
  readonly id: string;
  readonly memoryId: string;
  readonly sourceRef: string;
  readonly observedAt: string;
  readonly sessionRef: string | null;
  readonly excerpt: string | null;
  readonly createdAt: string;
}

export interface MemoryRecord {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly origin: MemoryOrigin;
  readonly sensitivity: MemorySensitivity;
  readonly scopeType: MemoryScopeType;
  readonly scopeId: string;
  readonly authority: MemoryAuthority;
  readonly pinned: boolean;
  readonly subjectType: SubjectType | null;
  readonly subjectId: string | null;
  readonly importance: number;
  readonly confidence: number;
  readonly status: MemoryStatus;
  readonly supersedesId: string | null;
  readonly supersededAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastRetrievedAt: string | null;
  readonly retrievedCount: number;
  readonly lastUsedAt: string | null;
  readonly usedCount: number;
  readonly feedbackScore: -1 | 0 | 1;
  /** COUNT(DISTINCT observed_at), derived on read. */
  readonly evidenceCount: number;
}

export interface MemoryWithEvidence extends MemoryRecord {
  readonly evidence: readonly MemoryEvidenceRecord[];
}

export interface MemoryListOptions {
  readonly status?: MemoryStatus | readonly MemoryStatus[];
  readonly kind?: MemoryKind | readonly MemoryKind[];
  readonly subjectType?: SubjectType;
  readonly subjectId?: string;
  readonly sensitivity?: MemorySensitivity;
  readonly scopeType?: MemoryScopeType;
  readonly scopeId?: string;
  readonly pinned?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  /** Sensitive content is redacted unless the caller explicitly opts in. */
  readonly includeSensitive?: boolean;
}

export type MemorySearchOptions = Omit<MemoryListOptions, 'offset'>;

export interface MemoryGetOptions {
  /** Sensitive content is redacted unless the caller explicitly opts in. */
  readonly includeSensitive?: boolean;
}

export interface MemorySearchResult {
  readonly memory: MemoryRecord;
  /** 0–1; LIKE fallback uses a neutral 0.5 because it has no BM25 signal. */
  readonly score: number;
}

export interface MemoryExportOptions {
  readonly includeSensitive?: boolean;
  readonly status?: MemoryStatus | readonly MemoryStatus[];
  readonly scopeType?: MemoryScopeType;
  readonly scopeId?: string;
}

export interface MemoryUpdatePatch {
  readonly content?: string;
  readonly importance?: number;
  readonly sensitivity?: MemorySensitivity;
  /** Both subject fields must be supplied together; null clears the pair. */
  readonly subjectType?: SubjectType | null;
  readonly subjectId?: string | null;
}

export interface MemoryMutationOptions {
  readonly actor?: MemoryActor;
  readonly reason?: string;
}

export interface MemoryUpdateOptions extends MemoryMutationOptions {
  /** A user may explicitly re-assert a value that was previously rejected. */
  readonly overrideRejection?: boolean;
}

export interface ArchiveOptions extends MemoryMutationOptions {
  /** Also writes a rejected-value tombstone so the value cannot be re-learned. */
  readonly forgotten?: boolean;
}

export interface MemoryStoreOptions {
  readonly now?: () => number;
}

export interface SupersedeOptions extends MemoryMutationOptions {
  /** Required when an agent assertion replaces a user-authorised memory. */
  readonly confirmedByUser?: boolean;
}

export interface RejectionListOptions {
  readonly scopeType?: MemoryScopeType;
  readonly scopeId?: string;
  readonly kind?: MemoryKind;
  readonly includeLifted?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface AuditListOptions {
  readonly limit?: number;
}

export interface StaleCandidateArchiveOptions {
  /** Defaults to 30 days since the candidate was created. */
  readonly olderThanDays?: number;
  /** Defaults to importance 3; only low-importance candidates are archived. */
  readonly maxImportance?: number;
}

export interface MemoryRejectionRecord {
  readonly id: string;
  readonly scopeType: MemoryScopeType;
  readonly scopeId: string;
  readonly kind: MemoryKind;
  readonly subjectType: SubjectType | null;
  readonly subjectId: string | null;
  readonly normalizedValue: string;
  readonly reason: RejectionReason;
  readonly rejectedAt: string;
  readonly liftedAt: string | null;
  readonly liftedBy: MemoryActor | null;
}

export interface MemoryAuditRecord {
  readonly id: string;
  readonly memoryId: string | null;
  readonly action: MemoryAuditAction;
  readonly actor: MemoryActor;
  readonly reason: string | null;
  readonly beforeJson: string | null;
  readonly afterJson: string | null;
  readonly createdAt: string;
}

interface MemoryRow {
  id: string;
  kind: string;
  content: string;
  origin: string;
  sensitivity: string;
  scope_type: string;
  scope_id: string;
  authority: string;
  pinned: number;
  subject_type: string | null;
  subject_id: string | null;
  importance: number;
  confidence: number;
  status: string;
  supersedes_id: string | null;
  superseded_at: string | null;
  created_at: string;
  updated_at: string;
  last_retrieved_at: string | null;
  retrieved_count: number;
  last_used_at: string | null;
  used_count: number;
  feedback_score: number;
  evidence_count: number;
}

interface RejectionRow {
  id: string;
  scope_type: string;
  scope_id: string;
  kind: string;
  subject_type: string | null;
  subject_id: string | null;
  normalized_value: string;
  reason: string;
  rejected_at: string;
  lifted_at: string | null;
  lifted_by: string | null;
}

interface AuditRow {
  id: string;
  memory_id: string | null;
  action: string;
  actor: string;
  reason: string | null;
  before_json: string | null;
  after_json: string | null;
  created_at: string;
}

interface EvidenceRow {
  id: string;
  memory_id: string;
  source_ref: string;
  observed_at: string;
  session_ref: string | null;
  excerpt: string | null;
  created_at: string;
}

const MEMORY_COLUMNS = `
  m.id, m.kind, m.content, m.origin, m.sensitivity,
  m.scope_type, m.scope_id, m.authority, m.pinned,
  m.subject_type, m.subject_id, m.importance, m.confidence, m.status,
  m.supersedes_id, m.superseded_at, m.created_at, m.updated_at,
  m.last_retrieved_at, m.retrieved_count, m.last_used_at, m.used_count,
  m.feedback_score,
  (SELECT COUNT(DISTINCT e.observed_at)
     FROM memory_evidence e
    WHERE e.memory_id = m.id) AS evidence_count
`;

/**
 * SQLite-backed memory store. The gateway owns the connection and is the only
 * writer; extraction and injection call this class instead of touching tables.
 *
 * The connection must come from `openGatewayDatabase` so the memory tables and
 * FTS triggers exist.
 */
export class SqliteMemoryRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options: MemoryStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  async create(input: MemoryCreateInput): Promise<MemoryWithEvidence> {
    const kind = requireKind(input.kind);
    const content = requireContent(input.content);
    const origin = requireOrigin(input.origin);
    const importance = requireImportance(input.importance);
    const sensitivity =
      input.sensitivity === undefined ? 'normal' : requireSensitivity(input.sensitivity);
    const subject = normalizeSubject(input.subjectType, input.subjectId);
    const scope = normalizeScope(input.scopeType, input.scopeId);
    const actor = input.actor === undefined ? 'agent' : requireActor(input.actor);
    const evidence = normalizeEvidenceList(input.evidence);
    const supersedesId = input.supersedesId ?? null;

    if (supersedesId !== null) {
      this.requireSupersedeTarget(supersedesId, kind, subject, scope);
    }

    const rejection = this.findLiveRejection(scope, kind, subject, normalizeMemoryValue(content));
    if (rejection !== null) {
      if (input.overrideRejection !== true) {
        throw new MemoryRejectedError(
          rejection.id,
          `value was rejected at ${rejection.rejectedAt}; lift the rejection or override it as a user`,
        );
      }
      if (actor !== 'user') {
        throw new MemoryRejectedError(
          rejection.id,
          'only a user action may override a rejected value',
        );
      }
    }
    const authority: MemoryAuthority =
      origin === 'user_stated' || (rejection !== null && actor === 'user') ? 'user' : 'agent';

    const id = `mem-${randomUUID()}`;
    const now = this.timestamp();
    const candidateConfidence = computeConfidence(
      origin,
      'candidate',
      evidence.map((item) => item.observedAt),
    );

    withTransaction(this.db, () => {
      if (rejection !== null) {
        this.liftRejectionSync(rejection, actor, now, 'override on create');
      }

      this.db
        .prepare(
          `
            INSERT INTO memories
              (id, kind, content, origin, sensitivity, scope_type, scope_id,
               authority, pinned, subject_type, subject_id, importance, confidence,
               status, supersedes_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'candidate', ?, ?, ?)
          `,
        )
        .run(
          id,
          kind,
          content,
          origin,
          sensitivity,
          scope.type,
          scope.id,
          authority,
          subject?.type ?? null,
          subject?.id ?? null,
          importance,
          candidateConfidence,
          supersedesId,
          now,
          now,
        );

      const insertEvidence = this.db.prepare(
        `
          INSERT INTO memory_evidence
            (id, memory_id, source_ref, observed_at, session_ref, excerpt, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const item of evidence) {
        insertEvidence.run(
          `mev-${randomUUID()}`,
          id,
          item.sourceRef,
          item.observedAt,
          item.sessionRef,
          item.excerpt,
          now,
        );
      }

      // A replacement proposal must never auto-activate: both old and new
      // would otherwise be active until the user confirms the switch.
      // `user_stated` normal memories are the user's own words, so they can
      // activate immediately; inferred preferences/procedures still wait.
      const promoted =
        supersedesId === null && autoActivationEligible(origin, sensitivity, kind, this.db, id);
      const status: MemoryStatus = promoted ? 'active' : 'candidate';
      const confidence = computeConfidence(origin, status, this.observedDates(id));
      this.db
        .prepare('UPDATE memories SET status = ?, confidence = ? WHERE id = ?')
        .run(status, confidence, id);
      this.recordAudit({
        memoryId: id,
        action: 'create',
        actor,
        after: this.getSync(id),
      });
    });

    return this.requireMemory(id);
  }

  async addEvidence(
    memoryId: string,
    input: MemoryEvidenceInput,
    options: MemoryMutationOptions = {},
  ): Promise<MemoryWithEvidence> {
    const evidence = normalizeEvidence(input);
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    if (memory.status === 'superseded' || memory.status === 'archived') {
      throw new MemoryStateError(`cannot add evidence to a ${memory.status} memory`);
    }

    const now = this.timestamp();
    // A rejected value must not be resurrected by attaching new evidence to an
    // older candidate with the same normalized value.
    const blockedByRejection = this.findLiveRejectionByMemory(memory) !== null;
    withTransaction(this.db, () => {
      const result = this.db
        .prepare(
          `
            INSERT INTO memory_evidence
              (id, memory_id, source_ref, observed_at, session_ref, excerpt, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(memory_id, source_ref) DO NOTHING
          `,
        )
        .run(
          `mev-${randomUUID()}`,
          memoryId,
          evidence.sourceRef,
          evidence.observedAt,
          evidence.sessionRef,
          evidence.excerpt,
          now,
        );
      if (Number(result.changes) === 0) {
        return;
      }

      const promoted =
        memory.status === 'candidate' &&
        memory.supersedesId === null &&
        !blockedByRejection &&
        autoActivationEligible(memory.origin, memory.sensitivity, memory.kind, this.db, memoryId);
      const status: MemoryStatus = promoted ? 'active' : memory.status;
      const confidence = computeConfidence(memory.origin, status, this.observedDates(memoryId));
      this.db
        .prepare('UPDATE memories SET status = ?, confidence = ?, updated_at = ? WHERE id = ?')
        .run(status, confidence, now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'add_evidence',
        actor,
        after: this.getSync(memoryId),
      });
    });

    return this.requireMemory(memoryId);
  }

  async get(memoryId: string, options: MemoryGetOptions = {}): Promise<MemoryWithEvidence | null> {
    const memory = this.getSync(memoryId);
    return memory === null
      ? null
      : redactMemoryWithEvidence(memory, options.includeSensitive === true);
  }

  async list(options: MemoryListOptions = {}): Promise<MemoryRecord[]> {
    const filter = buildFilter(options);
    const limit = clampLimit(options.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const offset = clampOffset(options.offset);
    const rows = this.db
      .prepare(
        `
          SELECT ${MEMORY_COLUMNS}
          FROM memories m
          ${whereClause(filter.conditions)}
          ORDER BY m.updated_at DESC, m.created_at DESC
          LIMIT ? OFFSET ?
        `,
      )
      .all(...filter.params, limit, offset) as unknown as MemoryRow[];
    const includeSensitive = options.includeSensitive === true;
    return rows.map((row) => redactMemory(mapMemoryRow(row), includeSensitive));
  }

  async search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchResult[]> {
    const text = query.trim();
    const filter = buildFilter(options);
    const limit = clampLimit(options.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    const includeSensitive = options.includeSensitive === true;

    if (text.length === 0) {
      const rows = this.db
        .prepare(
          `
            SELECT ${MEMORY_COLUMNS}
            FROM memories m
            ${whereClause(filter.conditions)}
            ORDER BY m.importance DESC, m.updated_at DESC
            LIMIT ?
          `,
        )
        .all(...filter.params, limit) as unknown as MemoryRow[];
      return rows.map((row) => ({
        memory: redactMemory(mapMemoryRow(row), includeSensitive),
        score: 0,
      }));
    }

    const terms = text.split(/\s+/u).filter(Boolean);
    if (terms.length > 0 && terms.every((term) => codePointLength(term) >= 3)) {
      const results = this.searchFts(terms, filter, limit);
      if (results.length > 0) {
        return redactSearchResults(results, includeSensitive);
      }
    }
    return redactSearchResults(this.searchLike(terms, filter, limit), includeSensitive);
  }

  async update(
    memoryId: string,
    patch: MemoryUpdatePatch,
    options: MemoryUpdateOptions = {},
  ): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (memory.authority === 'user' && actor !== 'user') {
      throw new MemoryPermissionError('only a user may edit a user-authorised memory');
    }
    if (
      patch.content === undefined &&
      patch.importance === undefined &&
      patch.sensitivity === undefined &&
      !('subjectType' in patch) &&
      !('subjectId' in patch)
    ) {
      throw new MemoryValidationError('update requires at least one field');
    }

    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    let nextSubject: { type: SubjectType; id: string } | null =
      memory.subjectType === null || memory.subjectId === null
        ? null
        : { type: memory.subjectType, id: memory.subjectId };
    let nextContent = memory.content;

    if (patch.content !== undefined) {
      nextContent = requireContent(patch.content);
      sets.push('content = ?');
      params.push(nextContent);
    }
    if (patch.importance !== undefined) {
      sets.push('importance = ?');
      params.push(requireImportance(patch.importance));
    }
    if (patch.sensitivity !== undefined) {
      sets.push('sensitivity = ?');
      params.push(requireSensitivity(patch.sensitivity));
    }
    if ('subjectType' in patch || 'subjectId' in patch) {
      if (!('subjectType' in patch) || !('subjectId' in patch)) {
        throw new MemoryValidationError('subject_type and subject_id must be updated together');
      }
      nextSubject = normalizeSubject(patch.subjectType, patch.subjectId);
      const hasSupersedeRelation =
        memory.supersedesId !== null ||
        this.db
          .prepare(
            `
              SELECT 1 AS present
              FROM memories
              WHERE supersedes_id = ?
                AND status IN ('candidate', 'active', 'contested')
              LIMIT 1
            `,
          )
          .get(memoryId) !== undefined;
      if (hasSupersedeRelation) {
        throw new MemoryStateError('cannot change the subject of a memory in a supersede relation');
      }
      sets.push('subject_type = ?', 'subject_id = ?');
      params.push(nextSubject?.type ?? null, nextSubject?.id ?? null);
    }

    let rejection: MemoryRejectionRecord | null = null;
    if (patch.content !== undefined) {
      rejection = this.findLiveRejection(
        { type: memory.scopeType, id: memory.scopeId },
        memory.kind,
        nextSubject,
        normalizeMemoryValue(nextContent),
      );
      if (rejection !== null && options.overrideRejection !== true) {
        throw new MemoryRejectedError(
          rejection.id,
          `value was rejected at ${rejection.rejectedAt}; lift the rejection or override it as a user`,
        );
      }
      if (rejection !== null && actor !== 'user') {
        throw new MemoryRejectedError(
          rejection.id,
          'only a user action may override a rejected value',
        );
      }
    }

    const now = this.timestamp();
    sets.push('updated_at = ?');
    params.push(now, memoryId);
    if (sets.length === 1) {
      throw new MemoryValidationError('update requires at least one field');
    }

    const before = this.getSync(memoryId);
    withTransaction(this.db, () => {
      if (rejection !== null) {
        this.liftRejectionSync(rejection, actor, now, 'override on update');
      }
      this.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      this.recordAudit({
        memoryId,
        action: 'update',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async confirm(
    memoryId: string,
    options: MemoryMutationOptions = {},
  ): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (actor !== 'user') {
      throw new MemoryPermissionError('only a user may confirm a memory');
    }
    if (memory.status === 'active' && memory.authority === 'user') {
      return this.requireMemory(memoryId);
    }
    if (
      memory.status !== 'candidate' &&
      memory.status !== 'contested' &&
      memory.status !== 'active'
    ) {
      throw new MemoryStateError(`cannot confirm a ${memory.status} memory`);
    }
    if (memory.status === 'candidate' && memory.supersedesId !== null) {
      throw new MemoryStateError('use supersede() to confirm a replacement candidate');
    }

    const confidence = computeConfidence(memory.origin, 'active', this.observedDates(memoryId));
    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE memories SET status = 'active', authority = 'user', confidence = ?, updated_at = ? WHERE id = ?",
        )
        .run(confidence, now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'confirm',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async contest(
    memoryId: string,
    options: MemoryMutationOptions = {},
  ): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (memory.status === 'contested') {
      return this.requireMemory(memoryId);
    }
    if (memory.pinned) {
      throw new MemoryStateError('unpin the memory before contesting it');
    }
    if (memory.status !== 'active') {
      throw new MemoryStateError(`cannot contest a ${memory.status} memory`);
    }

    const confidence = computeConfidence(memory.origin, 'contested', this.observedDates(memoryId));
    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE memories SET status = 'contested', confidence = ?, updated_at = ? WHERE id = ?",
        )
        .run(confidence, now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'contest',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async archive(memoryId: string, options: ArchiveOptions = {}): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (actor !== 'user') {
      throw new MemoryPermissionError('only a user may archive or forget a memory');
    }
    const forgotten = options.forgotten === true;

    if (memory.status === 'archived') {
      if (!forgotten) {
        return this.requireMemory(memoryId);
      }
      const live = this.findLiveRejectionByMemory(memory);
      if (live !== null) {
        return this.requireMemory(memoryId);
      }
      const now = this.timestamp();
      withTransaction(this.db, () => {
        this.insertRejection(memory, 'forgotten', now);
        this.recordAudit({
          memoryId,
          action: 'forget',
          actor,
          reason: options.reason ?? null,
          after: this.getSync(memoryId),
        });
      });
      return this.requireMemory(memoryId);
    }

    if (memory.pinned) {
      throw new MemoryStateError('unpin the memory before archiving it');
    }
    const pending = this.db
      .prepare(
        `
          SELECT id
          FROM memories
          WHERE supersedes_id = ?
            AND status IN ('candidate', 'active', 'contested')
          LIMIT 1
        `,
      )
      .get(memoryId) as unknown as { id: string } | undefined;
    if (pending !== undefined) {
      throw new MemoryStateError(
        `cannot archive a memory while ${pending.id} supersedes it; resolve the replacement candidate first`,
      );
    }

    const confidence = computeConfidence(memory.origin, 'archived', this.observedDates(memoryId));
    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      if (forgotten) {
        this.insertRejection(memory, 'forgotten', now);
      }
      this.db
        .prepare(
          "UPDATE memories SET status = 'archived', confidence = ?, updated_at = ? WHERE id = ?",
        )
        .run(confidence, now, memoryId);
      this.recordAudit({
        memoryId,
        action: forgotten ? 'forget' : 'archive',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async forget(memoryId: string, options: MemoryMutationOptions = {}): Promise<MemoryWithEvidence> {
    return this.archive(memoryId, { ...options, forgotten: true });
  }

  async reject(memoryId: string, options: MemoryMutationOptions = {}): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (actor !== 'user') {
      throw new MemoryPermissionError('only a user may reject a candidate');
    }
    if (memory.status === 'active' || memory.status === 'superseded') {
      throw new MemoryStateError(`cannot reject a ${memory.status} memory; use forget instead`);
    }
    if (memory.status === 'archived') {
      if (this.findLiveRejectionByMemory(memory) === null) {
        const now = this.timestamp();
        withTransaction(this.db, () => {
          this.insertRejection(memory, 'user_rejected', now);
          this.recordAudit({
            memoryId,
            action: 'reject',
            actor,
            reason: options.reason ?? null,
            after: this.getSync(memoryId),
          });
        });
      }
      return this.requireMemory(memoryId);
    }

    const confidence = computeConfidence(memory.origin, 'archived', this.observedDates(memoryId));
    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.insertRejection(memory, 'user_rejected', now);
      this.db
        .prepare(
          "UPDATE memories SET status = 'archived', confidence = ?, updated_at = ? WHERE id = ?",
        )
        .run(confidence, now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'reject',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async pin(memoryId: string, options: MemoryMutationOptions = {}): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (actor !== 'user') {
      throw new MemoryPermissionError('only a user may pin a memory');
    }
    if (memory.pinned) {
      return this.requireMemory(memoryId);
    }
    if (memory.status !== 'active') {
      throw new MemoryStateError('only an active memory can be pinned');
    }
    const pinnedCount = this.db
      .prepare("SELECT COUNT(*) AS count FROM memories WHERE pinned = 1 AND status = 'active'")
      .get() as unknown as { count: number };
    if (Number(pinnedCount.count) >= MAX_PINNED_MEMORIES) {
      throw new MemoryStateError(`at most ${MAX_PINNED_MEMORIES} memories can be pinned`);
    }

    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE memories SET pinned = 1, authority = 'user', updated_at = ? WHERE id = ?")
        .run(now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'pin',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async unpin(memoryId: string, options: MemoryMutationOptions = {}): Promise<MemoryWithEvidence> {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (actor !== 'user') {
      throw new MemoryPermissionError('only a user may unpin a memory');
    }
    if (!memory.pinned) {
      return this.requireMemory(memoryId);
    }

    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE memories SET pinned = 0, updated_at = ? WHERE id = ?')
        .run(now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'unpin',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async liftRejection(
    rejectionId: string,
    options: MemoryMutationOptions = {},
  ): Promise<MemoryRejectionRecord> {
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (actor !== 'user') {
      throw new MemoryPermissionError('only a user may lift a rejection');
    }
    const rejection = this.findRejection(rejectionId);
    if (rejection === null) {
      throw new MemoryNotFoundError(rejectionId);
    }
    if (rejection.liftedAt !== null) {
      return rejection;
    }
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE memory_rejections SET lifted_at = ?, lifted_by = ? WHERE id = ?')
        .run(now, actor, rejectionId);
      this.recordAudit({
        memoryId: null,
        action: 'lift_rejection',
        actor,
        reason: options.reason ?? null,
        before: rejection,
        after: this.findRejection(rejectionId),
      });
    });
    return this.requireRejection(rejectionId);
  }

  async listRejections(options: RejectionListOptions = {}): Promise<MemoryRejectionRecord[]> {
    const scope = normalizeScopeFilter(options.scopeType, options.scopeId, true);
    if (scope === null) {
      throw new MemoryValidationError('scope filter is required');
    }
    const conditions = ['scope_type = ?', 'scope_id = ?'];
    const params: Array<string | number> = [scope.type, scope.id];
    if (options.kind !== undefined) {
      conditions.push('kind = ?');
      params.push(requireKind(options.kind));
    }
    if (options.includeLifted !== true) {
      conditions.push('lifted_at IS NULL');
    }
    const limit = clampLimit(options.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const offset = clampOffset(options.offset);
    const rows = this.db
      .prepare(
        `
          SELECT id, scope_type, scope_id, kind, subject_type, subject_id,
                 normalized_value, reason, rejected_at, lifted_at, lifted_by
          FROM memory_rejections
          WHERE ${conditions.join(' AND ')}
          ORDER BY rejected_at DESC
          LIMIT ? OFFSET ?
        `,
      )
      .all(...params, limit, offset) as unknown as RejectionRow[];
    return rows.map(mapRejectionRow);
  }

  async listAudit(memoryId?: string, options: AuditListOptions = {}): Promise<MemoryAuditRecord[]> {
    const limit = clampLimit(options.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const rows =
      memoryId === undefined
        ? (this.db
            .prepare(
              `
                SELECT id, memory_id, action, actor, reason, before_json, after_json, created_at
                FROM memory_audit
                ORDER BY created_at DESC, id DESC
                LIMIT ?
              `,
            )
            .all(limit) as unknown as AuditRow[])
        : (this.db
            .prepare(
              `
                SELECT id, memory_id, action, actor, reason, before_json, after_json, created_at
                FROM memory_audit
                WHERE memory_id = ?
                ORDER BY created_at DESC, id DESC
                LIMIT ?
              `,
            )
            .all(memoryId, limit) as unknown as AuditRow[]);
    return rows.map(mapAuditRow);
  }

  /**
   * Archives low-value agent candidates created more than the configured
   * window ago. Archive is cleanup, not rejection: no tombstone is written, so
   * the value can be re-learned if it appears again.
   */
  async archiveStaleCandidates(
    options: StaleCandidateArchiveOptions = {},
  ): Promise<MemoryRecord[]> {
    const olderThanDays = options.olderThanDays ?? STALE_CANDIDATE_ARCHIVE_DAYS;
    if (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 3650) {
      throw new MemoryValidationError('olderThanDays must be an integer between 1 and 3650');
    }
    const maxImportance = requireImportance(
      options.maxImportance ?? STALE_CANDIDATE_ARCHIVE_MAX_IMPORTANCE,
    );
    const cutoff = new Date(this.now() - olderThanDays * 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        `
          SELECT ${MEMORY_COLUMNS}
          FROM memories m
          WHERE m.status = 'candidate'
            AND m.authority = 'agent'
            AND m.supersedes_id IS NULL
            AND m.sensitivity = 'normal'
            AND m.importance <= ?
            AND m.created_at < ?
          ORDER BY m.created_at ASC
          LIMIT ?
        `,
      )
      .all(maxImportance, cutoff, MAX_LIST_LIMIT) as unknown as MemoryRow[];
    if (rows.length === 0) {
      return [];
    }

    const archived: MemoryRecord[] = [];
    const now = this.timestamp();
    withTransaction(this.db, () => {
      for (const row of rows) {
        const memory = mapMemoryRow(row);
        const before = this.getSync(memory.id);
        const confidence = computeConfidence(
          memory.origin,
          'archived',
          this.observedDates(memory.id),
        );
        this.db
          .prepare(
            "UPDATE memories SET status = 'archived', confidence = ?, updated_at = ? WHERE id = ?",
          )
          .run(confidence, now, memory.id);
        this.recordAudit({
          memoryId: memory.id,
          action: 'archive',
          actor: 'system',
          reason: 'stale_candidate',
          before,
          after: this.getSync(memory.id),
        });
        const after = this.findMemory(memory.id);
        if (after !== null) {
          archived.push(after);
        }
      }
    });
    return archived;
  }

  async supersede(
    oldMemoryId: string,
    newMemoryId: string,
    options: SupersedeOptions = {},
  ): Promise<{ superseded: MemoryWithEvidence; active: MemoryWithEvidence }> {
    const oldMemory = this.findMemory(oldMemoryId);
    if (oldMemory === null) {
      throw new MemoryNotFoundError(oldMemoryId);
    }
    const newMemory = this.findMemory(newMemoryId);
    if (newMemory === null) {
      throw new MemoryNotFoundError(newMemoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    if (options.confirmedByUser === true && actor !== 'user') {
      throw new MemoryPermissionError('confirmedByUser requires a user actor');
    }
    if (
      oldMemory.origin === 'user_stated' &&
      newMemory.origin === 'inferred' &&
      options.confirmedByUser !== true
    ) {
      throw new MemoryStateError(
        'user confirmation is required before an inferred memory supersedes a user_stated memory',
      );
    }
    if (actor !== 'user' && (oldMemory.authority !== 'agent' || newMemory.authority !== 'agent')) {
      throw new MemoryPermissionError(
        'an agent may only supersede when both memories are agent-authorised',
      );
    }
    if (oldMemory.authority === 'user' && options.confirmedByUser !== true) {
      throw new MemoryStateError(
        'user confirmation is required before superseding a user-authorised memory',
      );
    }
    if (oldMemory.pinned) {
      throw new MemoryStateError('unpin the memory before superseding it');
    }
    if (newMemory.status !== 'candidate' || newMemory.supersedesId !== oldMemoryId) {
      throw new MemoryStateError('new memory must be a candidate that supersedes the old memory');
    }
    if (oldMemory.status !== 'active' && oldMemory.status !== 'contested') {
      throw new MemoryStateError(`cannot supersede a ${oldMemory.status} memory`);
    }
    if (
      newMemory.kind !== oldMemory.kind ||
      newMemory.subjectType !== oldMemory.subjectType ||
      newMemory.subjectId !== oldMemory.subjectId
    ) {
      throw new MemoryStateError('superseding memory must share kind and subject');
    }
    if (newMemory.scopeType !== oldMemory.scopeType || newMemory.scopeId !== oldMemory.scopeId) {
      throw new MemoryStateError('superseding memory must share scope');
    }

    const now = this.timestamp();
    const beforeOld = this.getSync(oldMemoryId);
    const beforeNew = this.getSync(newMemoryId);
    withTransaction(this.db, () => {
      this.insertRejection(oldMemory, 'superseded', now);
      const supersededConfidence = computeConfidence(
        oldMemory.origin,
        'superseded',
        this.observedDates(oldMemoryId),
      );
      this.db
        .prepare(
          "UPDATE memories SET status = 'superseded', confidence = ?, superseded_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(supersededConfidence, now, now, oldMemoryId);
      const confidence = computeConfidence(
        newMemory.origin,
        'active',
        this.observedDates(newMemoryId),
      );
      this.db
        .prepare(
          "UPDATE memories SET status = 'active', authority = ?, confidence = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          options.confirmedByUser === true ? 'user' : newMemory.authority,
          confidence,
          now,
          newMemoryId,
        );
      this.recordAudit({
        memoryId: oldMemoryId,
        action: 'supersede',
        actor,
        reason: options.reason ?? null,
        before: beforeOld,
        after: this.getSync(oldMemoryId),
      });
      this.recordAudit({
        memoryId: newMemoryId,
        action: 'supersede',
        actor,
        reason: options.reason ?? null,
        before: beforeNew,
        after: this.getSync(newMemoryId),
      });
    });
    return {
      superseded: this.requireMemory(oldMemoryId),
      active: this.requireMemory(newMemoryId),
    };
  }

  async markRetrieved(memoryIds: readonly string[], at?: string): Promise<number> {
    return this.markUsage(memoryIds, 'retrieved', at);
  }

  async markUsed(memoryIds: readonly string[], at?: string): Promise<number> {
    return this.markUsage(memoryIds, 'used', at);
  }

  async feedback(
    memoryId: string,
    score: -1 | 0 | 1,
    options: MemoryMutationOptions = {},
  ): Promise<MemoryWithEvidence> {
    requireFeedback(score);
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    const actor = options.actor === undefined ? 'agent' : requireActor(options.actor);
    const before = this.getSync(memoryId);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE memories SET feedback_score = ?, updated_at = ? WHERE id = ?')
        .run(score, now, memoryId);
      this.recordAudit({
        memoryId,
        action: 'feedback',
        actor,
        reason: options.reason ?? null,
        before,
        after: this.getSync(memoryId),
      });
    });
    return this.requireMemory(memoryId);
  }

  async exportJsonl(options: MemoryExportOptions = {}): Promise<string> {
    const includeSensitive = options.includeSensitive === true;
    const memories = this.memoriesForExport(options);
    const exportedAt = this.timestamp();
    let redactedCount = 0;
    const lines: string[] = [
      JSON.stringify({
        type: 'meta',
        schema_version: 2,
        exported_at: exportedAt,
        include_sensitive: includeSensitive,
      }),
    ];

    for (const memory of memories) {
      const full = this.requireMemory(memory.id);
      const redacted = full.sensitivity === 'sensitive' && !includeSensitive;
      if (redacted) {
        redactedCount += 1;
      }
      lines.push(
        JSON.stringify({
          type: 'memory',
          schema_version: 2,
          id: full.id,
          kind: full.kind,
          content: redacted ? null : full.content,
          origin: full.origin,
          sensitivity: full.sensitivity,
          scope_type: full.scopeType,
          scope_id: full.scopeId,
          authority: full.authority,
          pinned: full.pinned,
          subject_type: full.subjectType,
          subject_id: redacted ? null : full.subjectId,
          importance: full.importance,
          confidence: full.confidence,
          status: full.status,
          supersedes_id: full.supersedesId,
          superseded_at: full.supersededAt,
          created_at: full.createdAt,
          updated_at: full.updatedAt,
          last_retrieved_at: full.lastRetrievedAt,
          retrieved_count: full.retrievedCount,
          last_used_at: full.lastUsedAt,
          used_count: full.usedCount,
          feedback_score: full.feedbackScore,
          evidence_count: full.evidenceCount,
          ...(redacted ? { redacted: true } : {}),
        }),
      );
      for (const evidence of full.evidence) {
        lines.push(
          JSON.stringify({
            type: 'evidence',
            schema_version: 2,
            id: evidence.id,
            memory_id: evidence.memoryId,
            source_ref: redacted ? '[redacted]' : evidence.sourceRef,
            observed_at: evidence.observedAt,
            session_ref: redacted ? null : evidence.sessionRef,
            excerpt: redacted ? null : evidence.excerpt,
            created_at: evidence.createdAt,
            ...(redacted ? { redacted: true } : {}),
          }),
        );
      }
    }

    // Rewrite the header after the loop so it can report the redaction count.
    lines[0] = JSON.stringify({
      type: 'meta',
      schema_version: 2,
      exported_at: exportedAt,
      include_sensitive: includeSensitive,
      redacted_sensitive: redactedCount,
    });
    return `${lines.join('\n')}\n`;
  }

  async exportMarkdown(options: MemoryExportOptions = {}): Promise<string> {
    const includeSensitive = options.includeSensitive === true;
    const memories = this.memoriesForExport(options);
    const lines: string[] = [
      '# Marvis memories',
      '',
      'schema_version: 2',
      `exported_at: ${this.timestamp()}`,
      `sensitive: ${includeSensitive ? 'included' : 'redacted'}`,
      '',
    ];

    for (const memory of memories) {
      const full = this.requireMemory(memory.id);
      const redacted = full.sensitivity === 'sensitive' && !includeSensitive;
      lines.push(`## ${full.kind} · ${full.id}`);
      lines.push('');
      lines.push(`- status: ${full.status}`);
      lines.push(`- scope: ${full.scopeType}:${full.scopeId}`);
      lines.push(`- authority: ${full.authority}`);
      lines.push(`- pinned: ${full.pinned}`);
      lines.push(`- importance: ${full.importance}`);
      lines.push(`- confidence: ${full.confidence}`);
      if (full.subjectType !== null) {
        const subjectId = redacted ? '[redacted]' : oneLine(full.subjectId ?? '');
        lines.push(`- subject: ${full.subjectType}:${subjectId}`);
      }
      lines.push(`- content: ${redacted ? '[redacted:sensitive]' : oneLine(full.content)}`);
      if (full.evidence.length > 0) {
        lines.push('- evidence:');
        for (const evidence of full.evidence) {
          lines.push(
            `  - ${evidence.observedAt} · ${redacted ? '[redacted]' : oneLine(evidence.sourceRef)}`,
          );
        }
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  private findMemory(memoryId: string): MemoryRecord | null {
    const row = this.db
      .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ?`)
      .get(memoryId) as unknown as MemoryRow | undefined;
    return row === undefined ? null : mapMemoryRow(row);
  }

  private requireMemory(memoryId: string): MemoryWithEvidence {
    const memory = this.getSync(memoryId);
    if (memory === null) {
      throw new MemoryNotFoundError(memoryId);
    }
    return memory;
  }

  private getSync(memoryId: string): MemoryWithEvidence | null {
    const memory = this.findMemory(memoryId);
    if (memory === null) {
      return null;
    }
    const rows = this.db
      .prepare(
        `
          SELECT id, memory_id, source_ref, observed_at, session_ref, excerpt, created_at
          FROM memory_evidence
          WHERE memory_id = ?
          ORDER BY observed_at ASC, created_at ASC
        `,
      )
      .all(memoryId) as unknown as EvidenceRow[];
    return { ...memory, evidence: rows.map(mapEvidenceRow) };
  }

  private observedDates(memoryId: string): string[] {
    const rows = this.db
      .prepare(
        `
          SELECT DISTINCT observed_at
          FROM memory_evidence
          WHERE memory_id = ?
          ORDER BY observed_at ASC
        `,
      )
      .all(memoryId) as unknown as Array<{ observed_at: string }>;
    return rows.map((row) => row.observed_at);
  }

  private memoriesForExport(options: MemoryExportOptions): MemoryRecord[] {
    const filter = buildFilter(
      {
        ...(options.status === undefined ? {} : { status: options.status }),
        ...(options.scopeType === undefined ? {} : { scopeType: options.scopeType }),
        ...(options.scopeId === undefined ? {} : { scopeId: options.scopeId }),
      },
      false,
    );
    const rows = this.db
      .prepare(
        `
          SELECT ${MEMORY_COLUMNS}
          FROM memories m
          ${whereClause(filter.conditions)}
          ORDER BY m.kind ASC, m.created_at ASC
        `,
      )
      .all(...filter.params) as unknown as MemoryRow[];
    return rows.map(mapMemoryRow);
  }

  private searchFts(
    terms: readonly string[],
    filter: FilterSql,
    limit: number,
  ): MemorySearchResult[] {
    const ftsQuery = terms.map(quoteFtsTerm).join(' AND ');
    const conditions = ['memories_fts MATCH ?', ...filter.conditions];
    let rows: Array<MemoryRow & { rank: number }>;
    try {
      rows = this.db
        .prepare(
          `
            SELECT ${MEMORY_COLUMNS}, bm25(memories_fts) AS rank
            FROM memories_fts
            JOIN memories m ON m.id = memories_fts.memory_id
            ${whereClause(conditions)}
            ORDER BY rank ASC, m.importance DESC
            LIMIT ?
          `,
        )
        .all(ftsQuery, ...filter.params, limit) as unknown as Array<MemoryRow & { rank: number }>;
    } catch {
      // A malformed FTS expression should not make the whole search fail.
      return [];
    }

    const rawScores = rows.map((row) => Math.max(0, -Number(row.rank)));
    const maxRaw = rawScores.reduce((max, value) => Math.max(max, value), 0);
    return rows.map((row, index) => ({
      memory: mapMemoryRow(row),
      score: maxRaw > 0 ? round4((rawScores[index] ?? 0) / maxRaw) : 0.5,
    }));
  }

  private searchLike(
    terms: readonly string[],
    filter: FilterSql,
    limit: number,
  ): MemorySearchResult[] {
    if (terms.length === 0) {
      return [];
    }
    const clauses = terms.map(() => "m.content LIKE ? ESCAPE '\\'");
    const params = terms.map((term) => `%${escapeLike(term)}%`);
    const conditions = [...filter.conditions, ...clauses];
    const rows = this.db
      .prepare(
        `
          SELECT ${MEMORY_COLUMNS}
          FROM memories m
          ${whereClause(conditions)}
          ORDER BY m.importance DESC, m.updated_at DESC
          LIMIT ?
        `,
      )
      .all(...filter.params, ...params, limit) as unknown as MemoryRow[];
    return rows.map((row) => ({ memory: mapMemoryRow(row), score: 0.5 }));
  }

  private markUsage(
    memoryIds: readonly string[],
    field: 'retrieved' | 'used',
    at?: string,
  ): number {
    if (memoryIds.length === 0) {
      return 0;
    }
    const ids = [...new Set(memoryIds)];
    const timestamp = at ?? this.timestamp();
    if (at !== undefined && !isIsoTimestamp(at)) {
      throw new MemoryValidationError('at must be an ISO timestamp');
    }
    const column = field === 'retrieved' ? 'last_retrieved_at' : 'last_used_at';
    const counter = field === 'retrieved' ? 'retrieved_count' : 'used_count';
    const statement = this.db.prepare(
      `UPDATE memories SET ${counter} = ${counter} + 1, ${column} = ? WHERE id = ?`,
    );
    let updated = 0;
    withTransaction(this.db, () => {
      for (const id of ids) {
        updated += Number(statement.run(timestamp, id).changes);
      }
    });
    return updated;
  }

  private requireSupersedeTarget(
    targetId: string,
    kind: MemoryKind,
    subject: { type: SubjectType; id: string } | null,
    scope: { type: MemoryScopeType; id: string },
  ): void {
    const target = this.findMemory(targetId);
    if (target === null) {
      throw new MemoryNotFoundError(targetId);
    }
    if (target.status !== 'active' && target.status !== 'contested') {
      throw new MemoryStateError(`cannot supersede a ${target.status} memory`);
    }
    if (target.kind !== kind) {
      throw new MemoryValidationError('superseding memory must share kind');
    }
    if (
      target.subjectType !== (subject?.type ?? null) ||
      target.subjectId !== (subject?.id ?? null)
    ) {
      throw new MemoryValidationError('superseding memory must share subject');
    }
    if (target.scopeType !== scope.type || target.scopeId !== scope.id) {
      throw new MemoryValidationError('superseding memory must share scope');
    }
    if (target.pinned) {
      throw new MemoryStateError('unpin the memory before superseding it');
    }
    const existing = this.db
      .prepare(
        `
          SELECT 1 AS present
          FROM memories
          WHERE supersedes_id = ?
            AND status IN ('candidate', 'active', 'contested')
          LIMIT 1
        `,
      )
      .get(targetId);
    if (existing !== undefined) {
      throw new MemoryStateError('target memory is already superseded by another memory');
    }
  }

  private findLiveRejection(
    scope: { type: MemoryScopeType; id: string },
    kind: MemoryKind,
    subject: { type: SubjectType; id: string } | null,
    normalizedValue: string,
  ): MemoryRejectionRecord | null {
    const row = this.db
      .prepare(
        `
          SELECT id, scope_type, scope_id, kind, subject_type, subject_id,
                 normalized_value, reason, rejected_at, lifted_at, lifted_by
          FROM memory_rejections
          WHERE scope_type = ?
            AND scope_id = ?
            AND kind = ?
            AND subject_type IS ?
            AND subject_id IS ?
            AND normalized_value = ?
            AND lifted_at IS NULL
          LIMIT 1
        `,
      )
      .get(
        scope.type,
        scope.id,
        kind,
        subject?.type ?? null,
        subject?.id ?? null,
        normalizedValue,
      ) as unknown as RejectionRow | undefined;
    return row === undefined ? null : mapRejectionRow(row);
  }

  private findLiveRejectionByMemory(memory: MemoryRecord): MemoryRejectionRecord | null {
    return this.findLiveRejection(
      { type: memory.scopeType, id: memory.scopeId },
      memory.kind,
      memory.subjectType === null || memory.subjectId === null
        ? null
        : { type: memory.subjectType, id: memory.subjectId },
      normalizeMemoryValue(memory.content),
    );
  }

  private insertRejection(memory: MemoryRecord, reason: RejectionReason, now: string): void {
    const existing = this.findLiveRejectionByMemory(memory);
    if (existing !== null) {
      return;
    }
    this.db
      .prepare(
        `
          INSERT INTO memory_rejections
            (id, scope_type, scope_id, kind, subject_type, subject_id,
             normalized_value, reason, rejected_at, lifted_at, lifted_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        `,
      )
      .run(
        `rej-${randomUUID()}`,
        memory.scopeType,
        memory.scopeId,
        memory.kind,
        memory.subjectType,
        memory.subjectId,
        normalizeMemoryValue(memory.content),
        requireRejectionReason(reason),
        now,
      );
  }

  private liftRejectionSync(
    rejection: MemoryRejectionRecord,
    actor: MemoryActor,
    now: string,
    reason: string | null,
  ): void {
    this.db
      .prepare('UPDATE memory_rejections SET lifted_at = ?, lifted_by = ? WHERE id = ?')
      .run(now, actor, rejection.id);
    this.recordAudit({
      memoryId: null,
      action: 'lift_rejection',
      actor,
      reason,
      before: rejection,
      after: this.findRejection(rejection.id),
    });
  }

  private findRejection(rejectionId: string): MemoryRejectionRecord | null {
    const row = this.db
      .prepare(
        `
          SELECT id, scope_type, scope_id, kind, subject_type, subject_id,
                 normalized_value, reason, rejected_at, lifted_at, lifted_by
          FROM memory_rejections
          WHERE id = ?
        `,
      )
      .get(rejectionId) as unknown as RejectionRow | undefined;
    return row === undefined ? null : mapRejectionRow(row);
  }

  private requireRejection(rejectionId: string): MemoryRejectionRecord {
    const rejection = this.findRejection(rejectionId);
    if (rejection === null) {
      throw new MemoryRejectionNotFoundError(rejectionId);
    }
    return rejection;
  }

  private recordAudit(input: {
    memoryId: string | null;
    action: MemoryAuditAction;
    actor: MemoryActor;
    reason?: string | null;
    before?: unknown;
    after?: unknown;
  }): void {
    const reason = input.reason ?? null;
    if (reason !== null && codePointLength(reason) > 500) {
      throw new MemoryValidationError('audit reason must be at most 500 characters');
    }
    this.db
      .prepare(
        `
          INSERT INTO memory_audit
            (id, memory_id, action, actor, reason, before_json, after_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        `aud-${randomUUID()}`,
        input.memoryId,
        requireAuditAction(input.action),
        requireActor(input.actor),
        reason,
        input.before === undefined ? null : JSON.stringify(input.before),
        input.after === undefined ? null : JSON.stringify(input.after),
        this.timestamp(),
      );
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

interface FilterSql {
  readonly conditions: readonly string[];
  readonly params: Array<string | number>;
}

function buildFilter(options: MemoryListOptions, defaultScope = true): FilterSql {
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  const scope = normalizeScopeFilter(options.scopeType, options.scopeId, defaultScope);
  if (scope !== null) {
    conditions.push('m.scope_type = ?', 'm.scope_id = ?');
    params.push(scope.type, scope.id);
  }
  const statuses = normalizeStatusFilter(options.status);
  if (statuses !== undefined) {
    conditions.push(`m.status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  const kinds = normalizeKindFilter(options.kind);
  if (kinds !== undefined) {
    conditions.push(`m.kind IN (${kinds.map(() => '?').join(', ')})`);
    params.push(...kinds);
  }
  if (options.subjectType !== undefined || options.subjectId !== undefined) {
    if (options.subjectType === undefined || options.subjectId === undefined) {
      throw new MemoryValidationError('subject_type and subject_id must be filtered together');
    }
    requireSubjectType(options.subjectType);
    conditions.push('m.subject_type = ?', 'm.subject_id = ?');
    params.push(options.subjectType, requireSubjectId(options.subjectId));
  }
  if (options.sensitivity !== undefined) {
    conditions.push('m.sensitivity = ?');
    params.push(requireSensitivity(options.sensitivity));
  }
  if (options.pinned !== undefined) {
    conditions.push('m.pinned = ?');
    params.push(options.pinned ? 1 : 0);
  }

  return {
    conditions,
    params,
  };
}

function whereClause(conditions: readonly string[]): string {
  return conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
}

function mapMemoryRow(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    kind: requireKind(row.kind),
    content: row.content,
    origin: requireOrigin(row.origin),
    sensitivity: requireSensitivity(row.sensitivity),
    scopeType: requireScopeType(row.scope_type),
    scopeId: requireScopeId(row.scope_id),
    authority: requireAuthority(row.authority),
    pinned: Number(row.pinned) === 1,
    subjectType: row.subject_type === null ? null : requireSubjectType(row.subject_type),
    subjectId: row.subject_id,
    importance: Number(row.importance),
    confidence: Number(row.confidence),
    status: requireStatus(row.status),
    supersedesId: row.supersedes_id,
    supersededAt: row.superseded_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRetrievedAt: row.last_retrieved_at,
    retrievedCount: Number(row.retrieved_count),
    lastUsedAt: row.last_used_at,
    usedCount: Number(row.used_count),
    feedbackScore: requireFeedback(Number(row.feedback_score)),
    evidenceCount: Number(row.evidence_count),
  };
}

function mapRejectionRow(row: RejectionRow): MemoryRejectionRecord {
  return {
    id: row.id,
    scopeType: requireScopeType(row.scope_type),
    scopeId: requireScopeId(row.scope_id),
    kind: requireKind(row.kind),
    subjectType: row.subject_type === null ? null : requireSubjectType(row.subject_type),
    subjectId: row.subject_id,
    normalizedValue: row.normalized_value,
    reason: requireRejectionReason(row.reason),
    rejectedAt: row.rejected_at,
    liftedAt: row.lifted_at,
    liftedBy: row.lifted_by === null ? null : requireActor(row.lifted_by),
  };
}

function mapAuditRow(row: AuditRow): MemoryAuditRecord {
  return {
    id: row.id,
    memoryId: row.memory_id,
    action: requireAuditAction(row.action),
    actor: requireActor(row.actor),
    reason: row.reason,
    beforeJson: row.before_json,
    afterJson: row.after_json,
    createdAt: row.created_at,
  };
}

const REDACTED_CONTENT = '[redacted:sensitive]';

function redactMemory(memory: MemoryRecord, includeSensitive: boolean): MemoryRecord {
  if (includeSensitive || memory.sensitivity !== 'sensitive') {
    return memory;
  }
  return { ...memory, content: REDACTED_CONTENT, subjectId: null };
}

function redactMemoryWithEvidence(
  memory: MemoryWithEvidence,
  includeSensitive: boolean,
): MemoryWithEvidence {
  if (includeSensitive || memory.sensitivity !== 'sensitive') {
    return memory;
  }
  return {
    ...memory,
    content: REDACTED_CONTENT,
    subjectId: null,
    evidence: memory.evidence.map((evidence) => ({
      ...evidence,
      sourceRef: '[redacted]',
      sessionRef: null,
      excerpt: null,
    })),
  };
}

function redactSearchResults(
  results: readonly MemorySearchResult[],
  includeSensitive: boolean,
): MemorySearchResult[] {
  if (includeSensitive) {
    return [...results];
  }
  return results.map((result) => ({
    ...result,
    memory: redactMemory(result.memory, false),
  }));
}

function mapEvidenceRow(row: EvidenceRow): MemoryEvidenceRecord {
  return {
    id: row.id,
    memoryId: row.memory_id,
    sourceRef: row.source_ref,
    observedAt: row.observed_at,
    sessionRef: row.session_ref,
    excerpt: row.excerpt,
    createdAt: row.created_at,
  };
}

/** Confidence is derived; callers must not persist a model-supplied value. */
export function computeConfidence(
  origin: MemoryOrigin,
  status: MemoryStatus,
  observedDates: readonly string[],
): number {
  let value: number;
  switch (origin) {
    case 'user_stated':
      value = status === 'contested' ? 0 : 1;
      break;
    case 'imported':
      value = 0.5;
      break;
    case 'inferred':
      value = Math.min(0.9, 0.3 * new Set(observedDates).size);
      break;
  }
  return round4(value);
}

function promotionEligible(db: DatabaseSync, memoryId: string, kind: MemoryKind): boolean {
  // Preference and procedure memories shape behaviour; only the user may
  // promote inferred ones, even when the extractor sees them in multiple
  // sessions.
  if (kind === 'preference' || kind === 'procedure') {
    return false;
  }
  const row = db
    .prepare(
      `
        SELECT 1 AS present
        FROM memory_evidence a
        JOIN memory_evidence b
          ON a.memory_id = b.memory_id
         AND a.session_ref IS NOT NULL
         AND b.session_ref IS NOT NULL
         AND a.session_ref <> b.session_ref
         AND ABS(julianday(a.observed_at) - julianday(b.observed_at)) <= ?
        WHERE a.memory_id = ?
        LIMIT 1
      `,
    )
    .get(PROMOTION_MAX_DAY_SPAN, memoryId);
  return row !== undefined;
}

/**
 * Status policy for freshly extracted memories:
 * - `user_stated` normal values are direct user statements, so they activate
 *   immediately; sensitive values and replacement proposals still wait.
 * - `inferred` facts/events activate after two independent sessions.
 * - `inferred` preferences/procedures, imported values, and sensitive values
 *   stay candidates.
 */
function autoActivationEligible(
  origin: MemoryOrigin,
  sensitivity: MemorySensitivity,
  kind: MemoryKind,
  db: DatabaseSync,
  memoryId: string,
): boolean {
  if (sensitivity === 'sensitive') {
    return false;
  }
  if (origin === 'user_stated') {
    return true;
  }
  if (origin === 'inferred') {
    return promotionEligible(db, memoryId, kind);
  }
  return false;
}

function normalizeEvidenceList(inputs: readonly MemoryEvidenceInput[] | undefined): Array<{
  sourceRef: string;
  observedAt: string;
  sessionRef: string | null;
  excerpt: string | null;
}> {
  if (!Array.isArray(inputs)) {
    throw new MemoryValidationError('evidence must be an array');
  }
  if (inputs.length === 0) {
    throw new MemoryValidationError('at least one evidence item is required');
  }
  if (inputs.length > MAX_EVIDENCE_PER_WRITE) {
    throw new MemoryValidationError(`at most ${MAX_EVIDENCE_PER_WRITE} evidence items are allowed`);
  }
  const seen = new Set<string>();
  const normalized = inputs.map(normalizeEvidence);
  for (const item of normalized) {
    if (seen.has(item.sourceRef)) {
      throw new MemoryValidationError('duplicate source_ref in one create');
    }
    seen.add(item.sourceRef);
  }
  return normalized;
}

function normalizeEvidence(input: MemoryEvidenceInput | null | undefined): {
  sourceRef: string;
  observedAt: string;
  sessionRef: string | null;
  excerpt: string | null;
} {
  if (input === null || input === undefined || typeof input !== 'object') {
    throw new MemoryValidationError('evidence item must be an object');
  }
  return {
    sourceRef: requireSourceRef(input.sourceRef),
    observedAt: requireObservedAt(input.observedAt),
    sessionRef: optionalTrimmed(input.sessionRef, MAX_SESSION_REF_CHARS, 'session_ref'),
    excerpt: optionalTrimmed(input.excerpt, MAX_EXCERPT_CHARS, 'excerpt'),
  };
}

function normalizeSubject(
  type: SubjectType | null | undefined,
  id: string | null | undefined,
): { type: SubjectType; id: string } | null {
  if (type === undefined || type === null) {
    if (id !== undefined && id !== null) {
      throw new MemoryValidationError('subject_id requires subject_type');
    }
    return null;
  }
  if (id === undefined || id === null) {
    throw new MemoryValidationError('subject_type requires subject_id');
  }
  return { type: requireSubjectType(type), id: requireSubjectId(id) };
}

function requireKind(value: unknown): MemoryKind {
  if (typeof value !== 'string' || !MEMORY_KINDS.includes(value as MemoryKind)) {
    throw new MemoryValidationError(`invalid kind: ${String(value)}`);
  }
  return value as MemoryKind;
}

function requireOrigin(value: unknown): MemoryOrigin {
  if (typeof value !== 'string' || !MEMORY_ORIGINS.includes(value as MemoryOrigin)) {
    throw new MemoryValidationError(`invalid origin: ${String(value)}`);
  }
  return value as MemoryOrigin;
}

function requireStatus(value: unknown): MemoryStatus {
  if (typeof value !== 'string' || !MEMORY_STATUSES.includes(value as MemoryStatus)) {
    throw new MemoryValidationError(`invalid status: ${String(value)}`);
  }
  return value as MemoryStatus;
}

function requireSensitivity(value: unknown): MemorySensitivity {
  if (typeof value !== 'string' || !MEMORY_SENSITIVITIES.includes(value as MemorySensitivity)) {
    throw new MemoryValidationError(`invalid sensitivity: ${String(value)}`);
  }
  return value as MemorySensitivity;
}

function requireScopeType(value: unknown): MemoryScopeType {
  if (typeof value !== 'string' || !MEMORY_SCOPE_TYPES.includes(value as MemoryScopeType)) {
    throw new MemoryValidationError(`invalid scope_type: ${String(value)}`);
  }
  return value as MemoryScopeType;
}

function requireScopeId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new MemoryValidationError('scope_id must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || codePointLength(trimmed) > MAX_SCOPE_ID_CHARS) {
    throw new MemoryValidationError(`scope_id must be 1-${MAX_SCOPE_ID_CHARS} characters`);
  }
  return trimmed;
}

function requireAuthority(value: unknown): MemoryAuthority {
  if (typeof value !== 'string' || !MEMORY_AUTHORITIES.includes(value as MemoryAuthority)) {
    throw new MemoryValidationError(`invalid authority: ${String(value)}`);
  }
  return value as MemoryAuthority;
}

function requireActor(value: unknown): MemoryActor {
  if (typeof value !== 'string' || !MEMORY_ACTORS.includes(value as MemoryActor)) {
    throw new MemoryValidationError(`invalid actor: ${String(value)}`);
  }
  return value as MemoryActor;
}

function requireRejectionReason(value: unknown): RejectionReason {
  if (typeof value !== 'string' || !REJECTION_REASONS.includes(value as RejectionReason)) {
    throw new MemoryValidationError(`invalid rejection reason: ${String(value)}`);
  }
  return value as RejectionReason;
}

function requireAuditAction(value: unknown): MemoryAuditAction {
  if (typeof value !== 'string' || !MEMORY_AUDIT_ACTIONS.includes(value as MemoryAuditAction)) {
    throw new MemoryValidationError(`invalid audit action: ${String(value)}`);
  }
  return value as MemoryAuditAction;
}

function normalizeScope(
  type: MemoryScopeType | undefined,
  id: string | undefined,
): { type: MemoryScopeType; id: string } {
  if (type === undefined && id === undefined) {
    return { type: DEFAULT_SCOPE_TYPE, id: DEFAULT_SCOPE_ID };
  }
  if (type === undefined || id === undefined) {
    throw new MemoryValidationError('scope_type and scope_id must be provided together');
  }
  return { type: requireScopeType(type), id: requireScopeId(id) };
}

function normalizeScopeFilter(
  type: MemoryScopeType | undefined,
  id: string | undefined,
  defaultScope: boolean,
): { type: MemoryScopeType; id: string } | null {
  if (type === undefined && id === undefined) {
    return defaultScope ? { type: DEFAULT_SCOPE_TYPE, id: DEFAULT_SCOPE_ID } : null;
  }
  if (type === undefined || id === undefined) {
    throw new MemoryValidationError('scope_type and scope_id must be filtered together');
  }
  return normalizeScope(type, id);
}

function normalizeMemoryValue(value: string): string {
  return value.normalize('NFKC').trim().replaceAll(/\s+/gu, ' ').toLowerCase();
}

function requireSubjectType(value: unknown): SubjectType {
  if (typeof value !== 'string' || !SUBJECT_TYPES.includes(value as SubjectType)) {
    throw new MemoryValidationError(`invalid subject_type: ${String(value)}`);
  }
  return value as SubjectType;
}

function requireSubjectId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new MemoryValidationError('subject_id must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || codePointLength(trimmed) > MAX_SUBJECT_ID_CHARS) {
    throw new MemoryValidationError(`subject_id must be 1-${MAX_SUBJECT_ID_CHARS} characters`);
  }
  return trimmed;
}

function requireContent(value: unknown): string {
  if (typeof value !== 'string') {
    throw new MemoryValidationError('content must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new MemoryValidationError('content must not be empty');
  }
  if (codePointLength(trimmed) > MAX_CONTENT_CHARS) {
    throw new MemoryValidationError(`content must be at most ${MAX_CONTENT_CHARS} characters`);
  }
  return trimmed;
}

function requireImportance(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10) {
    throw new MemoryValidationError('importance must be an integer from 1 to 10');
  }
  return value;
}

function requireFeedback(value: unknown): -1 | 0 | 1 {
  if (value !== -1 && value !== 0 && value !== 1) {
    throw new MemoryValidationError('feedback must be -1, 0, or 1');
  }
  return value;
}

function requireSourceRef(value: unknown): string {
  if (typeof value !== 'string') {
    throw new MemoryValidationError('source_ref must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || codePointLength(trimmed) > MAX_SOURCE_REF_CHARS) {
    throw new MemoryValidationError(`source_ref must be 1-${MAX_SOURCE_REF_CHARS} characters`);
  }
  return trimmed;
}

function requireObservedAt(value: unknown): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw new MemoryValidationError('observed_at must be YYYY-MM-DD');
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new MemoryValidationError('observed_at must be a real calendar date');
  }
  return value;
}

function optionalTrimmed(
  value: string | null | undefined,
  max: number,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new MemoryValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (codePointLength(trimmed) > max) {
    throw new MemoryValidationError(`${field} must be at most ${max} characters`);
  }
  return trimmed;
}

function normalizeStatusFilter(
  value: MemoryStatus | readonly MemoryStatus[] | undefined,
): MemoryStatus[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const values = Array.isArray(value) ? value : [value];
  if (values.length === 0) {
    throw new MemoryValidationError('status filter must not be empty');
  }
  return values.map(requireStatus);
}

function normalizeKindFilter(
  value: MemoryKind | readonly MemoryKind[] | undefined,
): MemoryKind[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const values = Array.isArray(value) ? value : [value];
  if (values.length === 0) {
    throw new MemoryValidationError('kind filter must not be empty');
  }
  return values.map(requireKind);
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new MemoryValidationError('limit must be a positive integer');
  }
  return Math.min(value, max);
}

function clampOffset(value: number | undefined): number {
  if (value === undefined) {
    return 0;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_LIST_OFFSET
  ) {
    throw new MemoryValidationError(`offset must be an integer from 0 to ${MAX_LIST_OFFSET}`);
  }
  return value;
}

function quoteFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function escapeLike(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function isIsoTimestamp(value: string): boolean {
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function oneLine(value: string): string {
  return value.replaceAll(/\s+/gu, ' ').trim();
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
