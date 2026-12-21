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

export interface ExamRow {
  id: string;
  title: string;
  course_code: string;
  quiz_code: string;
  question_mode: QuestionMode;
  pdf_url: string | null;
  start_time_utc: string;
  end_time_utc: string;
  allowed_student_ids: string; // JSON string[]
  shuffle_questions: number; // 0 | 1
  seb_required: number; // 0 | 1
  seb_config_key_hash: string | null;
  room_pin: string | null;
  manual_start: number; // 0 | 1
  is_started: number; // 0 | 1
  duration_minutes: number;
  created_at_utc: string;
}

export interface QuestionRow {
  id: string;
  exam_id: string;
  order_index: number;
  prompt: string;
  question_type: QuestionType;
  options_json: string; // JSON string[]
  correct_option: string | null;
  marks: number;
}

export interface AttemptRow {
  id: string;
  exam_id: string;
  student_id: string;
  student_name: string;
  session_token: string;
  status: AttemptStatus;
  is_online: number; // 0 | 1
  break_paused_timer: number; // 0 | 1
  break_allow_close: number; // 0 | 1
  pause_started_at_utc: string | null;
  paused_seconds: number;
  bonus_seconds: number;
  paper_switched_at_utc: string | null;
  paper_verification_code: string | null;
  paper_return_requested: number; // 0 | 1
  client_ip: string;
  security_flags: number;
  went_offline_at_utc: string | null;
  submitted_at_utc: string | null;
  last_seen_utc: string;
}

export interface AnswerRow {
  attempt_id: string;
  question_id: string;
  answer_text: string;
  client_updated_at: string;
  server_updated_at: string;
  revision: number;
}

export interface GradeRow {
  attempt_id: string;
  question_id: string;
  awarded_marks: number;
  feedback: string;
}

export interface AuditLogRow {
  id: number;
  exam_id: string;
  attempt_id: string | null;
  student_id: string | null;
  event_type: string;
  details: string;
  prev_hash: string;
  entry_hash: string;
  created_at_utc: string;
}

export interface ParsedQuestionInput {
  prompt: string;
  question_type: QuestionType;
  options?: string[];
  correct_option?: string | null;
  marks: number;
}
