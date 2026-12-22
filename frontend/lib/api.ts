import axios from 'axios';

export const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000';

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

// ---------------------------------------------------------------------------
// 少しずつ表示する生成（サーバーは1行1つの JSON を返す：{"delta"} を続け、最後に {"done"} か {"error"}）
// onDelta には、それまでに届いた全文を渡す。戻り値は全文
//
// rejoin を付けた生成（前提知識文・平易化・要約）は、届くのが止まったら自動でつなぎ直す。
// サーバーはこれらを1つのセッションで1回だけ生成し、つなぎ直すと同じ生成に合流して、それまでの分から送り直す。
// チャット（提案手法・GPT自由使用）は送るたびに新しい回答を作るため、つなぎ直さない（同じ質問が二重になる）。
// 12-16 本人：平易化の表示が途中で止まって見えた（サーバーは最後まで生成していた。原因は未特定）
// ---------------------------------------------------------------------------
const STALL_MS = 20000; // この間なにも届かなければ、止まったとみなす
const RESUME_STALL_MS = 5000; // 画面に戻ったとき、この間なにも届いていなければ、すぐつなぎ直す
const MAX_REJOINS = 5;
const DISCONNECTED = '生成の途中で接続が切れました。ページを開き直してください。';

// つなぎ直せる途切れ（届くのが止まった、接続が切れた）
class StreamInterrupted extends Error {}

const streamOnce = async (
  path: string,
  body: unknown,
  onDelta: (textSoFar: string) => void,
  watchStall: boolean
): Promise<string> => {
  const controller = new AbortController();
  let lastDataAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimer = () => {
    if (!watchStall) return;
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), STALL_MS);
  };
  // 画面が隠れている間は処理が抑えられることがある。戻ったときに止まっていれば、待たずにつなぎ直す
  const onVisible = () => {
    if (document.visibilityState === 'visible' && Date.now() - lastDataAt > RESUME_STALL_MS) controller.abort();
  };
  if (watchStall) document.addEventListener('visibilitychange', onVisible);
  armTimer();
  try {
    let res: Response;
    try {
      res = await fetch(`${API_BASE_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      throw new StreamInterrupted(DISCONNECTED);
    }
    if (!res.ok || !res.body) {
      let detail = '生成に失敗しました';
      try {
        detail = (await res.json()).detail || detail;
      } catch {}
      throw new StreamError(detail);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new StreamInterrupted(DISCONNECTED);
      }
      const { value, done } = chunk;
      if (value) {
        lastDataAt = Date.now();
        armTimer();
        buffer += decoder.decode(value, { stream: true });
      }
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.delta) {
          text += msg.delta;
          onDelta(text);
        } else if (msg.error) {
          throw new StreamError(msg.error);
        } else if (msg.done) {
          return text;
        }
      }
      if (done) throw new StreamInterrupted(DISCONNECTED);
    }
  } finally {
    clearTimeout(timer);
    if (watchStall) document.removeEventListener('visibilitychange', onVisible);
    controller.abort();
  }
};

export const streamText = async (
  path: string,
  body: unknown,
  onDelta: (textSoFar: string) => void,
  { rejoin = false }: { rejoin?: boolean } = {}
): Promise<string> => {
  for (let attempt = 0; ; attempt++) {
    try {
      // つなぎ直すと、サーバーはそれまでの全文から送り直す。届いた全文で表示を置き換えるので、二重にはならない
      return await streamOnce(path, body, onDelta, rejoin);
    } catch (err) {
      if (!(err instanceof StreamInterrupted)) throw err;
      if (!rejoin || attempt >= MAX_REJOINS) throw new StreamError(err.message);
      console.warn(`生成の受け取りが止まったため、つなぎ直します（${attempt + 1}回目）: ${path}`);
    }
  }
};

// 少しずつ表示する生成の失敗。画面では err.message を出す
export class StreamError extends Error {}

export const streamPrerequisiteText = (sessionId: string, onDelta: (t: string) => void) =>
  streamText('/generate-prerequisite-text-stream', { session_id: sessionId }, onDelta, { rejoin: true });

export const streamComparisonText = (sessionId: string, task: ComparisonTask, onDelta: (t: string) => void) =>
  streamText('/generate-comparison-text-stream', { session_id: sessionId, task }, onDelta, { rejoin: true });

export const streamChatMessage = (sessionId: string, message: string, onDelta: (t: string) => void) =>
  streamText('/chat-stream', { session_id: sessionId, message }, onDelta);

export const streamGptMessage = (sessionId: string, message: string, onDelta: (t: string) => void) =>
  streamText('/gpt-chat-stream', { session_id: sessionId, message }, onDelta);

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

// ---------------------------------------------------------------------------
// 評価実験（/experiment のページ）
// ---------------------------------------------------------------------------

export type ExperimentCondition = 'proposed' | 'simplify' | 'summarize' | 'gpt' | 'original';
// assessment：知識確認（提案手法のみ）、generating：前提知識文の生成中、reading：読解中、test：理解度テスト
export type ExperimentStage = 'assessment' | 'generating' | 'reading' | 'test';
export type ExperimentEvent =
  | 'knowledge_check_done'
  | 'prerequisite_shown'
  | 'paper_opened'
  | 'hidden'
  | 'visible'
  | 'reading_done'
  | 'test_done';

export interface ExperimentRound {
  round: number;
  condition: ExperimentCondition;
  paper_title: string;
}

export interface ExperimentStatus {
  order_no: number;
  rounds: ExperimentRound[];
  completed: number;
  // null：まだ答えていない、true：同意した、false：同意しなかった
  consented: boolean | null;
  questionnaire_done: boolean;
  // paper_opened：この回の論文をサーバーが配ったか（配っていないと「読み終えた」を受け付けない）
  active: { round: number; stage: ExperimentStage; session_id: string; paper_opened: boolean } | null;
}

export const experimentConsentPdfUrl = (pid: string): string =>
  `${API_BASE_URL}/experiment/consent-pdf?pid=${encodeURIComponent(pid)}`;

// 同意のページ（研究参加への同意書）の文面
// 説明文書の1つの節。check は□の番号（1から）。□を置かない節は null
export interface ExplanationSection {
  title: string;
  lines: string[];
  check: number | null;
}

export interface ConsentItems {
  title: string;
  addressee: string;
  lead_researcher: string;
  research_name: string;
  lead: string;
  sections: ExplanationSection[];
  statement: string;
}

// pid が空のとき（共通の URL から来て、まだ ID がないとき）は pid を付けずに読む
export const getConsentItems = async (pid: string): Promise<ConsentItems> => {
  const response = await api.get('/experiment/consent-items', { params: pid ? { pid } : {} });
  return response.data;
};

// 共通の URL から来た人を、まだ受け付けているか（締め切っていたら message に出す文面）
export const getRecruitment = async (test: boolean): Promise<{ open: boolean; message: string }> => {
  const response = await api.get('/experiment/recruitment', { params: { test } });
  return response.data;
};

// 共通の URL から来た人が同意したときに呼ぶ。協力者ID が割り振られて返る。
// test：動作確認用（T で始まる ID をテスト用のシートに割り振る）
export const registerParticipant = async (
  checkedItems: number[],
  test: boolean
): Promise<{ pid: string; consented: boolean }> => {
  const response = await api.post('/experiment/register', { checked_items: checkedItems, test });
  return response.data;
};

// checkedItems：印を付けた確認項目の番号（1から）
export const sendConsent = async (
  pid: string,
  agree: boolean,
  checkedItems: number[] = []
): Promise<{ consented: boolean }> => {
  const response = await api.post('/experiment/consent', { pid, agree, checked_items: checkedItems });
  return response.data;
};

export interface QuestionnaireItem {
  id: string;
  type: 'choice' | 'text';
  label: string;
  options?: string[];
  required?: boolean;
}

// 謝金の手続きのフォーム（実験とは別の Google フォーム）。5回すべてを終えた人にだけ返る
export const getPaymentFormUrl = async (pid: string): Promise<string> => {
  const response = await api.get('/experiment/payment-form', { params: { pid } });
  return response.data.url;
};

export const getQuestionnaire = async (pid: string): Promise<QuestionnaireItem[]> => {
  const response = await api.get('/experiment/questionnaire', { params: { pid } });
  return response.data.items;
};

export const submitQuestionnaire = async (pid: string, answers: Record<string, string>): Promise<void> => {
  await api.post('/experiment/questionnaire', { pid, answers });
};

export interface TestQuestion {
  number: number;
  text: string;
  choices: string[];
}

export const getTest = async (
  pid: string,
  round: number
): Promise<{ available: boolean; questions: TestQuestion[] }> => {
  const response = await api.get('/experiment/test', { params: { pid, round } });
  return response.data;
};

// answers：問題番号 → "A"〜"D" または "unknown"（分からない）
export const submitTest = async (
  pid: string,
  round: number,
  answers: Record<string, string>
): Promise<{ stage: 'done' }> => {
  const response = await api.post('/experiment/test-submit', { pid, round, answers });
  return response.data;
};

export const getExperimentStatus = async (pid: string): Promise<ExperimentStatus> => {
  const response = await api.get('/experiment/status', { params: { pid } });
  return response.data;
};

export const startExperimentRound = async (
  pid: string,
  round: number
): Promise<{ session_id: string; stage: ExperimentStage; paper_opened: boolean }> => {
  const response = await api.post('/experiment/start-round', { pid, round });
  return response.data;
};

export const sendExperimentEvent = async (
  pid: string,
  round: number,
  event: ExperimentEvent,
  detail = ''
): Promise<{ stage: ExperimentStage | 'done' }> => {
  const response = await api.post('/experiment/event', { pid, round, event, detail });
  return response.data;
};

// 読解中の回の論文 PDF（読み終えた後はサーバーが返さない）。
// 末尾の指定で、Chrome の PDF 表示を「左のページ一覧を閉じる・拡大率100%」で開く
export const experimentPaperUrl = (pid: string, round: number): string =>
  `${API_BASE_URL}/experiment/paper?pid=${encodeURIComponent(pid)}&round=${round}#navpanes=0&zoom=100`;

export const participantId = participantIdFromUrl;

export default api;
