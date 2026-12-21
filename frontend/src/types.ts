export type QuestionMode = 'STRUCTURED' | 'PDF_SPLIT';
export type QuestionType = 'ESSAY' | 'SHORT_ANSWER' | 'MCQ';

export type AttemptStatus =
  | 'WAITING'
  | 'ACTIVE'
  | 'BREAK_REQUESTED'
  | 'ON_BREAK'
  | 'REENTRY_PENDING'
  | 'SWITCHED_TO_PAPER'
  | 'SUBMITTED';

export interface ExamSummary {
  id: string;
  title: string;
  course_code: string;
  quiz_code: string;
  question_mode: QuestionMode;
  pdf_url: string | null;
  start_time_utc: string;
  end_time_utc: string;
  allowed_student_ids?: string[];
  shuffle_questions?: boolean;
  seb_required: boolean;
  seb_config_key_hash?: string | null;
  room_pin?: string | null;
  manual_start?: boolean;
  is_started?: boolean;
  duration_minutes?: number;
  is_unlocked?: boolean;
  question_count?: number;
  student_count?: number;
  online_count?: number;
  alert_count?: number;
  break_requests?: number;
  reentry_requests?: number;
  paper_return_requests?: number;
  offline_count?: number;
}

export interface ExamQuestion {
  id: string;
  exam_id: string;
  order_index: number;
  prompt: string;
  question_type: QuestionType;
  options: string[];
  correct_option?: string | null;
  marks: number;
}

export interface EnrichedAttempt {
  id: string;
  exam_id: string;
  student_id: string;
  student_name: string;
  status: AttemptStatus;
  is_online: boolean;
  break_paused_timer: boolean;
  break_allow_close: boolean;
  pause_started_at_utc: string | null;
  paused_seconds: number;
  bonus_seconds: number;
  total_paused_seconds: number;
  remaining_seconds: number;
  effective_end_utc: string;
  paper_switched_at_utc: string | null;
  paper_verification_code: string | null;
  paper_return_requested?: boolean;
  client_ip?: string;
  security_flags?: number;
  submitted_at_utc: string | null;
  last_seen_utc: string;
}

export interface AnswerRecord {
  attempt_id: string;
  question_id: string;
  answer_text: string;
  client_updated_at: string;
  server_updated_at: string;
  revision: number;
}

export interface GradeRecord {
  attempt_id: string;
  question_id: string;
  awarded_marks: number;
  feedback: string;
}

export interface AuditLogRecord {
  id: number;
  exam_id: string;
  attempt_id: string | null;
  student_id: string | null;
  event_type: string;
  details: string;
  prev_hash?: string;
  entry_hash?: string;
  created_at_utc: string;
}

export interface QuestionDraft {
  prompt: string;
  question_type: QuestionType;
  options: string[];
  correct_option: string | null;
  marks: number;
}
