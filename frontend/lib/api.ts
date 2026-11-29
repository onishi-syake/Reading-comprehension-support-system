import axios from 'axios';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000';

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

export interface ConceptQuestion {
  concept: string;
  description: string;
}

export interface SessionResponse {
  session_id: string;
  message: string;
  method?: 'pypdfium2' | 'ocr';
}

export interface ConceptsResponse {
  concepts: string[];
}

export interface QuestionResponse {
  finished: boolean;
  question: ConceptQuestion | null;
}

export interface PrerequisiteTextResponse {
  prerequisite_text: string;
}

export interface ChatResponse {
  reply: string;
}

// 比較手法：simplify（平易化）、summarize（要約）
export type ComparisonTask = 'simplify' | 'summarize';

export interface ComparisonTextResponse {
  text: string;
}

// GPT自由使用条件のメッセージ送信
export const sendGptMessage = async (
  sessionId: string,
  message: string
): Promise<ChatResponse> => {
  const response = await api.post('/gpt-chat', {
    session_id: sessionId,
    message,
  });
  return response.data;
};

// 比較手法の文章生成
export const generateComparisonText = async (
  sessionId: string,
  task: ComparisonTask
): Promise<ComparisonTextResponse> => {
  const response = await api.post('/generate-comparison-text', {
    session_id: sessionId,
    task,
  });
  return response.data;
};

// ファイルアップロード（PDF / Word）
// 実験協力者ID：ページの URL の ?pid=… を記録用に送る（なければ空）
const participantIdFromUrl = (): string => {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('pid')?.trim() ?? '';
};

export const uploadFile = async (file: File): Promise<SessionResponse> => {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('participant_id', participantIdFromUrl());

  const response = await api.post('/upload-file', formData, {
    headers: {
      'Content-Type': 'multipart/form-data',
    },
  });
  return response.data;
};

// 概念抽出
export const extractConcepts = async (sessionId: string): Promise<ConceptsResponse> => {
  const response = await api.post('/extract-concepts', { session_id: sessionId });
  return response.data;
};

// 次の質問取得
export const getNextQuestion = async (sessionId: string): Promise<QuestionResponse> => {
  const response = await api.post('/get-next-question', { session_id: sessionId });
  return response.data;
};

// 概念への回答
export const answerConcept = async (
  sessionId: string,
  concept: string,
  understands: boolean
): Promise<void> => {
  await api.post('/answer-concept', {
    session_id: sessionId,
    concept,
    understands,
  });
};

// 前提知識文生成
export const generatePrerequisiteText = async (
  sessionId: string
): Promise<PrerequisiteTextResponse> => {
  const response = await api.post('/generate-prerequisite-text', { session_id: sessionId });
  return response.data;
};

// チャットメッセージ送信
export const sendChatMessage = async (
  sessionId: string,
  message: string
): Promise<ChatResponse> => {
  const response = await api.post('/chat', {
    session_id: sessionId,
    message,
  });
  return response.data;
};

export default api;
