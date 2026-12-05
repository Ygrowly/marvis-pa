import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import {
  type CheckAnswer,
  type CheckInput,
  type JudgeResult,
  type MasteryCheckRunner,
  MasteryOutputError,
} from './mastery-check.js';
import { MasteryModelError, MasteryModelUnavailableError } from './mastery-model.js';
import {
  isEvidenceStage,
  isMasteryStatus,
  isQuestionMode,
  MasteryNotFoundError,
  MasteryStateError,
  MasteryValidationError,
} from './mastery-state.js';
import type {
  AttachEvidenceInput,
  BreakpointRecord,
  CoverageEntry,
  KeyPointInput,
  KeyPointRecord,
  MasteryEvidenceRecord,
  MasteryProfilePatch,
  MasteryProfileRecord,
  MasterySummary,
  QuestionInput,
  QuestionRecord,
  SqliteMasteryRepository,
} from './mastery-store.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const PROFILE_CLONE_KEYS = ['template_id', 'new_id', 'name'] as const;
const PROFILE_UPDATE_KEYS = ['id', 'patch'] as const;
const CREATE_BREAKPOINT_KEYS = ['goal_id', 'title', 'profile_id'] as const;
const CONFIRM_KEY_POINTS_KEYS = ['breakpoint_id', 'key_points'] as const;
const SAVE_QUESTIONS_KEYS = ['breakpoint_id', 'questions'] as const;
const ATTACH_EVIDENCE_KEYS = [
  'breakpoint_id',
  'evidence_type',
  'source_refs',
  'note',
  'stage',
  'passed',
  'score',
  'coverage',
  'judge_model',
  'rubric_version',
  'mode',
] as const;
const CONTEST_KEYS = ['evidence_id', 'reason'] as const;
const DUE_KEYS = ['within_days'] as const;
const SUMMARY_KEYS = ['goal_id'] as const;
const BREAKPOINT_KEYS = ['id'] as const;
const LIST_KEYS = ['breakpoint_id', 'include_archived'] as const;
const QUESTION_LIST_KEYS = ['breakpoint_id', 'include_inactive'] as const;
const PROPOSE_KEY_POINTS_KEYS = ['breakpoint_id', 'source', 'source_ref'] as const;
const GENERATE_QUESTIONS_KEYS = ['breakpoint_id'] as const;
const CHECK_KEYS = [
  'breakpoint_id',
  'answers',
  'closed_book',
  'source_refs',
  'session_id',
] as const;
const ANSWER_KEYS = ['question_id', 'answer'] as const;

/**
 * JSON-RPC `mastery.*` methods. Mutations are user actions in v1: the gateway
 * is the single writer, and the agent proposes key points / questions through
 * chat before the user confirms them here.
 */
export async function handleMasteryRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository | undefined,
  check?: MasteryCheckRunner,
): Promise<JsonRpcResponse> {
  if (mastery === undefined) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery unavailable');
  }
  switch (method) {
    case 'mastery.profile_list':
      return run(id, () => mastery.listProfiles().then((items) => items.map(toApiProfile)));
    case 'mastery.profile_clone':
      return profileClone(id, params, mastery);
    case 'mastery.profile_update':
      return profileUpdate(id, params, mastery);
    case 'mastery.create_breakpoint':
      return createBreakpoint(id, params, mastery);
    case 'mastery.get':
      return getBreakpoint(id, params, mastery);
    case 'mastery.list':
      return listBreakpoints(id, params, mastery);
    case 'mastery.confirm_key_points':
      return confirmKeyPoints(id, params, mastery);
    case 'mastery.key_points':
      return listKeyPoints(id, params, mastery);
    case 'mastery.save_questions':
      return saveQuestions(id, params, mastery);
    case 'mastery.questions':
      return listQuestions(id, params, mastery);
    case 'mastery.attach_evidence':
      return attachEvidence(id, params, mastery);
    case 'mastery.evidence':
      return listEvidence(id, params, mastery);
    case 'mastery.contest':
      return contestEvidence(id, params, mastery);
    case 'mastery.due':
      return due(id, params, mastery);
    case 'mastery.summary':
      return summary(id, params, mastery);
    case 'mastery.propose_key_points':
      return proposeKeyPoints(id, params, check);
    case 'mastery.generate_questions':
      return generateQuestions(id, params, check);
    case 'mastery.check':
      return checkAnswers(id, params, check);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function profileClone(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, PROFILE_CLONE_KEYS)) return invalidParams(id);
  const templateId = readString(params?.template_id);
  const newId = readString(params?.new_id);
  const name = readOptionalString(params?.name);
  if (templateId === null || newId === null || name === undefined) return invalidParams(id);
  return run(id, () =>
    mastery
      .cloneProfile(templateId, newId, name ?? undefined)
      .then((profile) => toApiProfile(profile)),
  );
}

async function profileUpdate(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, PROFILE_UPDATE_KEYS)) return invalidParams(id);
  const profileId = readString(params?.id);
  if (profileId === null || !isRecord(params?.patch)) return invalidParams(id);
  return run(id, () =>
    mastery
      .updateProfile(profileId, params.patch as unknown as MasteryProfilePatch)
      .then((profile) => toApiProfile(profile)),
  );
}

async function createBreakpoint(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, CREATE_BREAKPOINT_KEYS)) return invalidParams(id);
  const goalId = readString(params?.goal_id);
  const title = readString(params?.title);
  const profileId = readString(params?.profile_id);
  if (goalId === null || title === null || profileId === null) return invalidParams(id);
  return run(id, () =>
    mastery
      .createBreakpoint({ goalId, title, profileId })
      .then((breakpoint) => toApiBreakpoint(breakpoint)),
  );
}

async function getBreakpoint(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, BREAKPOINT_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.id);
  if (breakpointId === null) return invalidParams(id);
  return run(id, async () => {
    const breakpoint = await mastery.getBreakpoint(breakpointId);
    if (breakpoint === null) throw new MasteryNotFoundError(`breakpoint ${breakpointId} not found`);
    const [keyPoints, questions, evidence] = await Promise.all([
      mastery.listKeyPoints(breakpointId),
      mastery.listQuestions(breakpointId),
      mastery.listEvidence(breakpointId),
    ]);
    return {
      breakpoint: toApiBreakpoint(breakpoint),
      key_points: keyPoints.map(toApiKeyPoint),
      questions: questions.map(toApiQuestion),
      evidence: evidence.map(toApiEvidence),
    };
  });
}

async function listBreakpoints(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  const goalId = readOptionalString(params);
  if (goalId === null) return invalidParams(id);
  if (isRecord(params)) {
    if (!hasOnlyKeys(params, ['goal_id', 'status'])) return invalidParams(id);
  }
  let status: BreakpointRecord['status'] | undefined;
  if (isRecord(params) && params.status !== undefined) {
    if (!isMasteryStatus(params.status)) return invalidParams(id);
    status = params.status;
  }
  return run(id, () =>
    mastery
      .listBreakpoints({ ...(goalId ? { goalId } : {}), ...(status ? { status } : {}) })
      .then((items) => items.map(toApiBreakpoint)),
  );
}

async function confirmKeyPoints(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, CONFIRM_KEY_POINTS_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  if (breakpointId === null || !Array.isArray(params?.key_points)) return invalidParams(id);
  const inputs: KeyPointInput[] = [];
  for (const item of params.key_points) {
    const parsed = readKeyPoint(item);
    if (parsed === null) return invalidParams(id);
    inputs.push(parsed);
  }
  return run(id, () =>
    mastery.confirmKeyPoints(breakpointId, inputs).then((items) => items.map(toApiKeyPoint)),
  );
}

async function listKeyPoints(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, LIST_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  const includeArchived = readOptionalBoolean(params?.include_archived);
  if (breakpointId === null || includeArchived === undefined) return invalidParams(id);
  return run(id, () =>
    mastery
      .listKeyPoints(breakpointId, { includeArchived: includeArchived ?? false })
      .then((items) => items.map(toApiKeyPoint)),
  );
}

async function saveQuestions(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SAVE_QUESTIONS_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  if (breakpointId === null || !Array.isArray(params?.questions)) return invalidParams(id);
  const inputs: QuestionInput[] = [];
  for (const item of params.questions) {
    const parsed = readQuestion(item);
    if (parsed === null) return invalidParams(id);
    inputs.push(parsed);
  }
  return run(id, () =>
    mastery.saveQuestions(breakpointId, inputs).then((items) => items.map(toApiQuestion)),
  );
}

async function listQuestions(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, QUESTION_LIST_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  const includeInactive = readOptionalBoolean(params?.include_inactive);
  if (breakpointId === null || includeInactive === undefined) return invalidParams(id);
  return run(id, () =>
    mastery
      .listQuestions(breakpointId, { includeInactive: includeInactive ?? false })
      .then((items) => items.map(toApiQuestion)),
  );
}

async function attachEvidence(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, ATTACH_EVIDENCE_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  const evidenceType = readString(params?.evidence_type);
  if (breakpointId === null || evidenceType === null) return invalidParams(id);
  const sourceRefs = readStringArray(params?.source_refs);
  if (sourceRefs === null) return invalidParams(id);
  const note = readOptionalString(params?.note);
  if (note === undefined) return invalidParams(id);

  if (evidenceType === 'artifact') {
    const score = readOptionalNumber(params?.score);
    if (score === undefined) return invalidParams(id);
    const input: AttachEvidenceInput = {
      breakpointId,
      evidenceType,
      sourceRefs,
      ...(note === null ? {} : { note }),
      ...(score === null ? {} : { score }),
    };
    return run(id, () => attachResult(mastery, input));
  }

  if (evidenceType === 'external') {
    const score = readOptionalNumber(params?.score);
    if (score === undefined || note === null) return invalidParams(id);
    const input: AttachEvidenceInput = {
      breakpointId,
      evidenceType,
      sourceRefs,
      note,
      ...(score === null ? {} : { score }),
    };
    return run(id, () => attachResult(mastery, input));
  }

  if (evidenceType !== 'closed_book') return invalidParams(id);
  const stage = params?.stage;
  if (!isEvidenceStage(stage) || (stage !== 'K1' && stage !== 'K2')) return invalidParams(id);
  const passed = readOptionalBoolean(params?.passed);
  const score = readOptionalNumber(params?.score);
  const judgeModel = readString(params?.judge_model);
  const rubricVersion = readString(params?.rubric_version);
  const mode = readOptionalString(params?.mode);
  if (
    passed === undefined ||
    passed === null ||
    score === undefined ||
    score === null ||
    judgeModel === null ||
    rubricVersion === null ||
    mode === undefined
  ) {
    return invalidParams(id);
  }
  if (mode !== null && mode !== 'mixed' && !isQuestionMode(mode)) return invalidParams(id);
  const coverage = readCoverage(params?.coverage);
  if (coverage === undefined) return invalidParams(id);
  const input: AttachEvidenceInput = {
    breakpointId,
    evidenceType: 'closed_book',
    stage,
    passed,
    score,
    judgeModel,
    rubricVersion,
    sourceRefs,
    ...(mode === null ? {} : { mode }),
    ...(coverage === null ? {} : { coverage }),
    ...(note === null ? {} : { note }),
  };
  return run(id, () => attachResult(mastery, input));
}

async function attachResult(
  mastery: SqliteMasteryRepository,
  input: AttachEvidenceInput,
): Promise<unknown> {
  const result = await mastery.attachEvidence(input);
  return {
    evidence: toApiEvidence(result.evidence),
    breakpoint: toApiBreakpoint(result.breakpoint),
  };
}

async function listEvidence(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, ['breakpoint_id'])) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  if (breakpointId === null) return invalidParams(id);
  return run(id, () =>
    mastery.listEvidence(breakpointId).then((items) => items.map(toApiEvidence)),
  );
}

async function contestEvidence(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, CONTEST_KEYS)) return invalidParams(id);
  const evidenceId = readString(params?.evidence_id);
  const reason = readString(params?.reason);
  if (evidenceId === null || reason === null) return invalidParams(id);
  return run(id, async () => {
    const result = await mastery.contestEvidence(evidenceId, reason);
    return {
      evidence: toApiEvidence(result.evidence),
      breakpoint: toApiBreakpoint(result.breakpoint),
    };
  });
}

async function due(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, DUE_KEYS)) return invalidParams(id);
  const withinDays = readOptionalNumber(isRecord(params) ? params.within_days : undefined);
  if (withinDays === undefined) return invalidParams(id);
  const days = withinDays ?? 7;
  if (!Number.isInteger(days)) return invalidParams(id);
  return run(id, () => mastery.due(days).then((items) => items.map(toApiBreakpoint)));
}

async function summary(
  id: JsonRpcId,
  params: unknown,
  mastery: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SUMMARY_KEYS)) return invalidParams(id);
  const goalId = readString(params?.goal_id);
  if (goalId === null) return invalidParams(id);
  return run(id, () => mastery.summary(goalId).then(toApiSummary));
}

async function proposeKeyPoints(
  id: JsonRpcId,
  params: unknown,
  check: MasteryCheckRunner | undefined,
): Promise<JsonRpcResponse> {
  if (check === undefined) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery model unavailable');
  }
  if (!hasOnlyKeys(params, PROPOSE_KEY_POINTS_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  const source = readString(params?.source);
  const sourceRef = readString(params?.source_ref);
  if (breakpointId === null || source === null || sourceRef === null) return invalidParams(id);
  return run(id, async () => {
    const keyPoints = await check.proposeKeyPoints(breakpointId, { source, sourceRef });
    return { key_points: keyPoints.map(toApiKeyPointProposal) };
  });
}

async function generateQuestions(
  id: JsonRpcId,
  params: unknown,
  check: MasteryCheckRunner | undefined,
): Promise<JsonRpcResponse> {
  if (check === undefined) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery model unavailable');
  }
  if (!hasOnlyKeys(params, GENERATE_QUESTIONS_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  if (breakpointId === null) return invalidParams(id);
  return run(id, async () => {
    const questions = await check.generateQuestions(breakpointId);
    return { questions: questions.map(toApiQuestionProposal) };
  });
}

async function checkAnswers(
  id: JsonRpcId,
  params: unknown,
  check: MasteryCheckRunner | undefined,
): Promise<JsonRpcResponse> {
  if (check === undefined) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery model unavailable');
  }
  if (!hasOnlyKeys(params, CHECK_KEYS)) return invalidParams(id);
  const breakpointId = readString(params?.breakpoint_id);
  const closedBook = readOptionalBoolean(params?.closed_book);
  const answers = readAnswers(params?.answers);
  if (
    breakpointId === null ||
    closedBook === undefined ||
    closedBook === null ||
    answers === null
  ) {
    return invalidParams(id);
  }
  let sourceRefs: string[] | undefined;
  if (params?.source_refs !== undefined) {
    const parsed = readStringArray(params.source_refs);
    if (parsed === null) return invalidParams(id);
    sourceRefs = parsed;
  }
  const sessionId = readOptionalString(params?.session_id);
  if (sessionId === undefined) return invalidParams(id);
  const input: CheckInput = {
    answers,
    closedBook,
    ...(sourceRefs === undefined ? {} : { sourceRefs }),
    ...(sessionId === null ? {} : { sessionId }),
  };
  return run(id, async () => {
    const result = await check.check(breakpointId, input);
    return {
      evidence: toApiEvidence(result.evidence),
      breakpoint: toApiBreakpoint(result.breakpoint),
      judge: toApiJudge(result.judge),
    };
  });
}

function toApiProfile(profile: MasteryProfileRecord) {
  return {
    id: profile.id,
    name: profile.name,
    definition: profile.definition,
    version: profile.version,
    is_template: profile.isTemplate,
    parent_id: profile.parentId,
    created_at: profile.createdAt,
    updated_at: profile.updatedAt,
  };
}

function toApiBreakpoint(breakpoint: BreakpointRecord) {
  return {
    id: breakpoint.id,
    goal_id: breakpoint.goalId,
    title: breakpoint.title,
    profile_id: breakpoint.profileId,
    profile_version: breakpoint.profileVersion,
    current_stage: breakpoint.currentStage,
    status: breakpoint.status,
    next_check_at: breakpoint.nextCheckAt,
    last_checked_at: breakpoint.lastCheckedAt,
    created_at: breakpoint.createdAt,
    updated_at: breakpoint.updatedAt,
  };
}

function toApiKeyPoint(keyPoint: KeyPointRecord) {
  return {
    id: keyPoint.id,
    breakpoint_id: keyPoint.breakpointId,
    title: keyPoint.title,
    expected_points: keyPoint.expectedPoints,
    importance: keyPoint.importance,
    target_stage: keyPoint.targetStage,
    source_ref: keyPoint.sourceRef,
    status: keyPoint.status,
    created_at: keyPoint.createdAt,
  };
}

function toApiQuestion(question: QuestionRecord) {
  return {
    id: question.id,
    breakpoint_id: question.breakpointId,
    key_point_id: question.keyPointId,
    question: question.question,
    mode: question.mode,
    target_stage: question.targetStage,
    expected_points: question.expectedPoints,
    active: question.active,
    created_at: question.createdAt,
  };
}

function toApiEvidence(evidence: MasteryEvidenceRecord) {
  return {
    id: evidence.id,
    breakpoint_id: evidence.breakpointId,
    stage: evidence.stage,
    evidence_type: evidence.evidenceType,
    mode: evidence.mode,
    source_refs: evidence.sourceRefs,
    judge_model: evidence.judgeModel,
    rubric_version: evidence.rubricVersion,
    profile_version: evidence.profileVersion,
    coverage: evidence.coverage,
    score: evidence.score,
    passed: evidence.passed,
    contested: evidence.contested,
    contested_at: evidence.contestedAt,
    contest_reason: evidence.contestReason,
    note: evidence.note,
    checked_at: evidence.checkedAt,
  };
}

function toApiKeyPointProposal(keyPoint: KeyPointInput) {
  return {
    title: keyPoint.title,
    expected_points: keyPoint.expectedPoints,
    importance: keyPoint.importance,
    target_stage: keyPoint.targetStage,
    source_ref: keyPoint.sourceRef,
  };
}

function toApiQuestionProposal(question: QuestionInput) {
  return {
    key_point_id: question.keyPointId,
    question: question.question,
    mode: question.mode,
    target_stage: question.targetStage,
    expected_points: question.expectedPoints,
  };
}

function toApiJudge(judge: JudgeResult) {
  return {
    model: judge.model,
    stage: judge.stage,
    score: judge.score,
    passed: judge.passed,
    rubric: judge.rubric,
    coverage: judge.coverage.map((entry) => ({
      key_point_id: entry.keyPointId,
      question_id: entry.questionId,
      stage: entry.stage,
      score: entry.score,
      passed: entry.passed,
      ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
    })),
    verdict: judge.verdict,
  };
}

function toApiSummary(value: MasterySummary) {
  return {
    goal_id: value.goalId,
    total: value.total,
    by_status: value.byStatus,
    by_stage: value.byStage,
    due_now: value.dueNow,
    breakpoints: value.breakpoints.map(toApiBreakpoint),
  };
}

function readKeyPoint(value: unknown): KeyPointInput | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, ['title', 'expected_points', 'importance', 'target_stage', 'source_ref'])
  ) {
    return null;
  }
  const title = readString(value.title);
  const expectedPoints = readString(value.expected_points);
  const importance = readString(value.importance);
  const targetStage = readString(value.target_stage);
  const sourceRef = readString(value.source_ref);
  if (
    title === null ||
    expectedPoints === null ||
    importance === null ||
    targetStage === null ||
    sourceRef === null ||
    (importance !== 'core' && importance !== 'normal') ||
    (targetStage !== 'K1' && targetStage !== 'K2')
  ) {
    return null;
  }
  return { title, expectedPoints, importance, targetStage, sourceRef };
}

function readQuestion(value: unknown): QuestionInput | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, ['key_point_id', 'question', 'mode', 'target_stage', 'expected_points'])
  ) {
    return null;
  }
  const keyPointId = readString(value.key_point_id);
  const question = readString(value.question);
  const mode = readString(value.mode);
  const targetStage = readString(value.target_stage);
  const expectedPoints = readString(value.expected_points);
  if (
    keyPointId === null ||
    question === null ||
    mode === null ||
    targetStage === null ||
    expectedPoints === null ||
    !isQuestionMode(mode) ||
    (targetStage !== 'K1' && targetStage !== 'K2')
  ) {
    return null;
  }
  return { keyPointId, question, mode, targetStage, expectedPoints };
}

function readCoverage(value: unknown): CoverageEntry[] | null | undefined {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return undefined;
  const entries: CoverageEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    if (
      !hasOnlyKeys(item, ['key_point_id', 'question_id', 'stage', 'score', 'passed', 'rationale'])
    ) {
      return undefined;
    }
    const keyPointId = readString(item.key_point_id);
    const questionId = readString(item.question_id);
    const stage = readString(item.stage);
    const score = readOptionalNumber(item.score);
    const passed = readOptionalBoolean(item.passed);
    const rationale = readOptionalString(item.rationale);
    if (
      keyPointId === null ||
      questionId === null ||
      (stage !== 'K1' && stage !== 'K2') ||
      score === undefined ||
      score === null ||
      passed === undefined ||
      passed === null ||
      rationale === undefined
    ) {
      return undefined;
    }
    entries.push({
      keyPointId,
      questionId,
      stage,
      score,
      passed,
      ...(rationale === null ? {} : { rationale }),
    });
  }
  return entries;
}

function readAnswers(value: unknown): CheckAnswer[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const answers: CheckAnswer[] = [];
  for (const item of value) {
    if (!isRecord(item) || !hasOnlyKeys(item, ANSWER_KEYS)) return null;
    const questionId = readString(item.question_id);
    if (questionId === null || typeof item.answer !== 'string' || item.answer.trim().length === 0) {
      return null;
    }
    answers.push({ questionId, answer: item.answer });
  }
  return answers;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return null;
    items.push(item);
  }
  return items;
}

function readOptionalBoolean(value: unknown): boolean | null | undefined {
  if (value === undefined) return null;
  return typeof value === 'boolean' ? value : undefined;
}

function readOptionalNumber(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function hasOnlyKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function invalidParams(id: JsonRpcId): JsonRpcFailure {
  return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
}

async function run(id: JsonRpcId, fn: () => Promise<unknown> | unknown): Promise<JsonRpcResponse> {
  try {
    return { jsonrpc: '2.0', id, result: await fn() };
  } catch (error) {
    return masteryFailure(id, error);
  }
}

function masteryFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof MasteryNotFoundError) {
    return failure(id, RPC_ERROR_CODES.masteryNotFound, error.message);
  }
  if (error instanceof MasteryValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof MasteryStateError) {
    return failure(id, RPC_ERROR_CODES.masteryState, error.message);
  }
  if (error instanceof MasteryOutputError) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery model output invalid');
  }
  if (error instanceof MasteryModelUnavailableError) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery model unavailable');
  }
  if (error instanceof MasteryModelError) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery model request failed');
  }
  console.warn(`mastery RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
