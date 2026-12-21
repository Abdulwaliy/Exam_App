import crypto from 'node:crypto';
import type { AttemptRow, ExamRow } from './types.js';

export function nowUtcIso(): string {
  return new Date().toISOString();
}

export function isExamUnlocked(exam: ExamRow, nowMs: number = Date.now()): boolean {
  if (exam.manual_start === 1) {
    return exam.is_started === 1 && nowMs >= Date.parse(exam.start_time_utc);
  }
  return nowMs >= Date.parse(exam.start_time_utc);
}

/**
 * Computes total paused seconds including any currently active paused break.
 */
export function getTotalPausedSeconds(attempt: AttemptRow, nowMs: number = Date.now()): number {
  let total = attempt.paused_seconds || 0;
  if (
    attempt.status === 'ON_BREAK' &&
    attempt.break_paused_timer === 1 &&
    attempt.pause_started_at_utc
  ) {
    const activeDelta = Math.max(0, Math.floor((nowMs - Date.parse(attempt.pause_started_at_utc)) / 1000));
    total += activeDelta;
  }
  return total;
}

/**
 * Server-authoritative effective deadline for a specific student attempt:
 * effective_end = exam_end_utc + paused_seconds + bonus_seconds
 */
export function getEffectiveEndTimeMs(
  exam: ExamRow,
  attempt: AttemptRow,
  nowMs: number = Date.now()
): number {
  const baseEndMs = Date.parse(exam.end_time_utc);
  const pausedSec = getTotalPausedSeconds(attempt, nowMs);
  const bonusSec = attempt.bonus_seconds || 0;
  return baseEndMs + (pausedSec + bonusSec) * 1000;
}

export function getRemainingSeconds(
  exam: ExamRow,
  attempt: AttemptRow,
  nowMs: number = Date.now()
): number {
  const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
  return Math.max(0, Math.ceil((effectiveEndMs - nowMs) / 1000));
}

export function generatePaperVerificationCode(attemptId: string, studentId: string, timestampIso: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${attemptId}:${studentId}:${timestampIso}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `PPR-${digest}`;
}
