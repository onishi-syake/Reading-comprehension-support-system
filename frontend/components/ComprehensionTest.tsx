'use client';

import { useEffect, useState } from 'react';
import { TestQuestion, getTest, submitTest } from '@/lib/api';

// 理解度確認テスト。10問を1ページに出し、すべてに答えると送信できる（送信の前なら答えを変えられる）。
// 問題と選択肢の順番は全員同じ。正答は画面に送られず、採点はサーバーで行う。

const CHOICE_LABELS = ['A', 'B', 'C', 'D'];
const UNKNOWN = 'unknown';

export default function ComprehensionTest({
  pid,
  round,
  total,
  onDone,
  onSkip,
}: {
  pid: string;
  round: number;
  total: number;
  onDone: () => void;
  // 問題をまだ作っていない論文（開発中）で、仮の「テストを終えた」を押したとき
  onSkip: () => void;
}) {
  const [questions, setQuestions] = useState<TestQuestion[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    getTest(pid, round)
      .then((res) => {
        setAvailable(res.available);
        setQuestions(res.questions);
      })
      .catch((err) => setError(err.response?.data?.detail || 'テストの読み込みに失敗しました。ページを開き直してください。'));
  }, [pid, round]);

  const unanswered = (questions ?? []).filter((q) => !answers[String(q.number)]).length;

  const submit = async () => {
    if (!window.confirm('回答を送信しますか？送信した後は、答えを変えられません。')) return;
    setSending(true);
    setError('');
    try {
      await submitTest(pid, round, answers);
      onDone();
    } catch (err: any) {
      setError(err.response?.data?.detail || '送信に失敗しました。もう一度押してください。');
      setSending(false);
    }
  };

  const heading = (
    <>
      <p className="text-sm text-gray-500 mb-1">
        第{round}回（全{total}回）
      </p>
      <h2 className="text-2xl font-bold text-gray-800 mb-4">理解度確認テスト</h2>
    </>
  );

  if (error && !questions) {
    return (
      <div>
        {heading}
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div>
      </div>
    );
  }
  if (!questions) return null;

  if (!available) {
    return (
      <div>
        {heading}
        <p className="text-gray-700 mb-8">（この論文の理解度確認テストは、まだ用意されていません。）</p>
        <button
          onClick={onSkip}
          className="w-full py-3 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors"
        >
          テストを終えた
        </button>
      </div>
    );
  }

  return (
    <div>
      {heading}
      <p className="text-gray-800 mb-8">
        読んだ論文の内容について答えてください。各問題で、最も適切なものを1つ選んでください。分からない場合は「分からない」を選んでください。
      </p>
      <div className="space-y-10 mb-8">
        {questions.map((q) => {
          const key = String(q.number);
          return (
            <fieldset key={key}>
              <legend className="font-semibold text-gray-800 mb-3 leading-relaxed">
                問{q.number}　{q.text}
              </legend>
              <div className="space-y-2">
                {[...q.choices.map((c, i) => ({ value: CHOICE_LABELS[i], text: `${CHOICE_LABELS[i]}. ${c}` })),
                  { value: UNKNOWN, text: '分からない' }].map((opt) => (
                  <label
                    key={opt.value}
                    className={`flex items-start gap-3 px-3 py-2 rounded-lg border cursor-pointer text-gray-800 ${
                      answers[key] === opt.value ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <input
                      type="radio"
                      name={`q${key}`}
                      value={opt.value}
                      checked={answers[key] === opt.value}
                      onChange={() => setAnswers((a) => ({ ...a, [key]: opt.value }))}
                      className="mt-1"
                    />
                    <span className="leading-relaxed">{opt.text}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          );
        })}
      </div>
      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">{error}</div>}
      <button
        onClick={submit}
        disabled={unanswered > 0 || sending}
        className="w-full py-3 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
      >
        回答を送信
      </button>
      {unanswered > 0 && (
        <p className="text-sm text-gray-500 mt-2 text-center">
          まだ答えていない問題が{unanswered}問あります。すべての問題に答えると、送信できます。
        </p>
      )}
    </div>
  );
}
