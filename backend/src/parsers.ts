import mammoth from 'mammoth';
import type { ParsedQuestionInput, QuestionType } from './types.js';

/**
 * Parses CSV content with columns:
 * prompt, question_type (ESSAY | SHORT_ANSWER | MCQ), marks, options (semicolon-separated), correct_option
 */
export function parseQuestionsFromCsv(csvText: string): ParsedQuestionInput[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const results: ParsedQuestionInput[] = [];
  for (let i = 0; i < lines.length; i++) {
    const row = splitCsvLine(lines[i]);
    if (i === 0 && row[0]?.toLowerCase().includes('prompt')) {
      continue; // header row
    }
    const prompt = (row[0] || '').trim();
    if (!prompt) continue;

    const rawType = (row[1] || 'ESSAY').trim().toUpperCase();
    const question_type: QuestionType =
      rawType === 'MCQ' || rawType === 'SHORT_ANSWER' ? rawType : 'ESSAY';
    const marks = Number(row[2]) > 0 ? Number(row[2]) : 10;
    const options = row[3]
      ? row[3]
          .split(';')
          .map((o) => o.trim())
          .filter(Boolean)
      : [];
    const correct_option = row[4]?.trim() || null;

    results.push({ prompt, question_type, marks, options, correct_option });
  }
  return results;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Parses a Word (.docx) buffer into structured questions.
 * Supports numbered blocks like "1. ...", "Q1: ...", "[10 marks]", and MCQ options "A) ...".
 */
export async function parseQuestionsFromDocx(buffer: Buffer): Promise<ParsedQuestionInput[]> {
  const { value } = await mammoth.extractRawText({ buffer });
  return parseQuestionsFromPlainText(value);
}

export function parseQuestionsFromPlainText(rawText: string): ParsedQuestionInput[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const questions: ParsedQuestionInput[] = [];
  let currentPromptLines: string[] = [];
  let currentOptions: string[] = [];
  let currentMarks = 10;
  let currentAnswer: string | null = null;

  const flush = () => {
    const fullPrompt = currentPromptLines.join('\n').trim();
    if (!fullPrompt) return;
    const question_type: QuestionType =
      currentOptions.length >= 2
        ? 'MCQ'
        : fullPrompt.length < 110 && currentMarks <= 5
        ? 'SHORT_ANSWER'
        : 'ESSAY';
    questions.push({
      prompt: fullPrompt,
      question_type,
      options: currentOptions,
      correct_option: currentAnswer,
      marks: currentMarks,
    });
    currentPromptLines = [];
    currentOptions = [];
    currentMarks = 10;
    currentAnswer = null;
  };

  const questionStartRe = /^(?:Q(?:uestion)?\s*\d+|\d+)\s*[.):-]\s*(.+)$/i;
  const optionRe = /^([A-E])\s*[.):-]\s*(.+)$/i;
  const answerRe = /^Answer\s*:\s*(.+)$/i;
  const marksRe = /\[(\d+(?:\.\d+)?)\s*(?:marks?|pts?|points?)\]/i;

  for (const line of lines) {
    const qMatch = line.match(questionStartRe);
    if (qMatch) {
      flush();
      let text = qMatch[1].trim();
      const mMatch = text.match(marksRe);
      if (mMatch) {
        currentMarks = Number(mMatch[1]);
        text = text.replace(marksRe, '').trim();
      }
      currentPromptLines.push(text);
      continue;
    }

    const optMatch = line.match(optionRe);
    if (optMatch && currentPromptLines.length > 0) {
      currentOptions.push(`${optMatch[1].toUpperCase()}. ${optMatch[2].trim()}`);
      continue;
    }

    const ansMatch = line.match(answerRe);
    if (ansMatch && currentPromptLines.length > 0) {
      currentAnswer = ansMatch[1].trim();
      continue;
    }

    if (currentPromptLines.length > 0) {
      const mMatch = line.match(marksRe);
      if (mMatch) {
        currentMarks = Number(mMatch[1]);
        const cleaned = line.replace(marksRe, '').trim();
        if (cleaned) currentPromptLines.push(cleaned);
      } else {
        currentPromptLines.push(line);
      }
    }
  }

  flush();

  // Fallback: if document didn't use numbering, treat each paragraph as a question
  if (questions.length === 0 && lines.length > 0) {
    for (const line of lines) {
      questions.push({
        prompt: line,
        question_type: 'ESSAY',
        options: [],
        correct_option: null,
        marks: 10,
      });
    }
  }

  return questions;
}
