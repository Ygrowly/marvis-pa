type JsonObject = Record<string, unknown>;

export type ReplayOutcome = {
  kind: string;
  message: string | null;
};

export type ReplaySummary = {
  id: string;
  version: number;
  cwd: string | null;
  eventCount: number;
  lastSeq: number | null;
  turns: number;
  steps: number;
  openTurns: number[];
  messages: {
    system: number;
    user: number;
    assistant: number;
  };
  outcome: ReplayOutcome | null;
  warnings: string[];
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: JsonObject | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' ? value : null;
}

function numberField(record: JsonObject | null, key: string): number | null {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function attemptFailure(data: JsonObject | null): string | null {
  const stream = data?.stream;
  if (!Array.isArray(stream)) {
    return null;
  }

  for (const frame of stream) {
    if (!isObject(frame) || frame.type !== 'chunk') {
      continue;
    }
    const chunk = isObject(frame.chunk) ? frame.chunk : null;
    if (chunk?.type !== 'finish') {
      continue;
    }
    const reason = isObject(chunk.reason) ? chunk.reason : null;
    if (reason?.kind !== 'error') {
      continue;
    }
    const failure = isObject(reason.failure) ? reason.failure : null;
    const message = stringField(failure, 'message');
    if (message) {
      return message;
    }
  }

  return null;
}

export function replaySession(text: string): ReplaySummary {
  const warnings: string[] = [];
  const lines = text.split(/\r?\n/);
  let header: JsonObject | null = null;
  let eventCount = 0;
  let lastSeq: number | null = null;
  let turns = 0;
  let steps = 0;
  let outcome: ReplayOutcome | null = null;

  const openTurns = new Set<number>();
  const openSteps = new Set<string>();
  const messages = { system: 0, user: 0, assistant: 0 };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }

    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      warnings.push(`line ${index + 1}: invalid JSON`);
      continue;
    }
    if (!isObject(record)) {
      warnings.push(`line ${index + 1}: not a JSON object`);
      continue;
    }

    const type = stringField(record, 'type');
    if (!type) {
      warnings.push(`line ${index + 1}: missing type`);
      continue;
    }

    if (!header) {
      if (type !== 'session') {
        warnings.push(`line ${index + 1}: first record is not a session header`);
        header = {};
      } else {
        header = record;
        continue;
      }
    }

    if (type === 'session') {
      warnings.push(`line ${index + 1}: duplicate session header`);
      continue;
    }

    eventCount++;
    const seq = numberField(record, 'seq');
    if (seq === null) {
      warnings.push(`line ${index + 1}: ${type} has no seq`);
    } else {
      if (lastSeq !== null && seq !== lastSeq + 1) {
        warnings.push(`line ${index + 1}: seq gap, expected ${lastSeq + 1}, got ${seq}`);
      }
      lastSeq = seq;
    }

    const data = isObject(record.data) ? record.data : null;
    const turn = numberField(data, 'turn');
    const step = numberField(data, 'step');

    if (type === 'turn/start') {
      turns++;
      if (turn !== null) {
        openTurns.add(turn);
      }
    } else if (type === 'turn/end') {
      if (turn !== null) {
        openTurns.delete(turn);
      }
      const reason = isObject(data?.reason) ? data.reason : null;
      const kind = stringField(reason, 'kind') ?? 'unknown';
      const error = isObject(reason?.error) ? reason.error : null;
      outcome = { kind, message: stringField(error, 'message') };
    } else if (type === 'step/start') {
      steps++;
      if (turn !== null && step !== null) {
        openSteps.add(`${turn}.${step}`);
      }
    } else if (type === 'step/end') {
      if (turn !== null && step !== null) {
        openSteps.delete(`${turn}.${step}`);
      }
    } else if (type === 'system/message') {
      messages.system++;
    } else if (type === 'user/message') {
      messages.user++;
    } else if (type === 'assistant/message') {
      messages.assistant++;
    } else if (type === 'assistant/attempt') {
      const failure = attemptFailure(data);
      if (failure && !outcome) {
        outcome = { kind: 'error', message: failure };
      }
    }
  }

  if (header === null) {
    warnings.push('no session header found');
  }

  for (const turn of [...openTurns].sort((a, b) => a - b)) {
    warnings.push(`turn ${turn} started but not closed`);
  }
  for (const step of [...openSteps].sort()) {
    warnings.push(`step ${step} started but not closed`);
  }

  return {
    id: stringField(header, 'id') ?? 'unknown',
    version: numberField(header, 'version') ?? 0,
    cwd: stringField(header, 'cwd'),
    eventCount,
    lastSeq,
    turns,
    steps,
    openTurns: [...openTurns].sort((a, b) => a - b),
    messages,
    outcome,
    warnings,
  };
}

export function formatReplaySummary(summary: ReplaySummary): string {
  const lines = [
    `session ${summary.id}`,
    `cwd ${summary.cwd ?? '(unknown)'}`,
    `events ${summary.eventCount}, last seq ${summary.lastSeq ?? '(none)'}`,
    `turns ${summary.turns}, steps ${summary.steps}, open turns ${summary.openTurns.length}`,
    `messages system ${summary.messages.system} / user ${summary.messages.user} / assistant ${summary.messages.assistant}`,
  ];

  if (summary.outcome) {
    lines.push(
      summary.outcome.message
        ? `outcome ${summary.outcome.kind}: ${summary.outcome.message}`
        : `outcome ${summary.outcome.kind}`,
    );
  } else {
    lines.push('outcome (none)');
  }

  if (summary.warnings.length === 0) {
    lines.push('warnings: none');
  } else {
    lines.push('warnings:');
    for (const warning of summary.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  return lines.join('\n');
}
