'use client';

import { useEffect, useState } from 'react';
import {
  ConsentItems,
  QuestionnaireItem,
  getConsentItems,
  getQuestionnaire,
  registerParticipant,
  sendConsent,
  submitQuestionnaire,
} from '@/lib/api';

// 実験の最初に1回だけ通る画面（同意、事前アンケート）

// 説明文書の行を段落にまとめる。箇条書き（・）や見出し（［］）、「研究実施代表者：」、結びの「以上の内容を」などは改行して始める
const BREAK_BEFORE = /^(・|［|※|研究実施代表者：|研究責任者：|E-mail：|研究計画の内容に関する|以上の内容を)/;
function toParagraph(lines: string[]): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    const prev = i > 0 ? lines[i - 1] : '';
    if (out.length === 0 || BREAK_BEFORE.test(line) || /^(・|［)/.test(prev)) out.push(line);
    else out[out.length - 1] += line;
  });
  return out;
}

// pid が空のとき（共通の URL から来た人）は、同意した時点でサーバーが ID を割り振る（onDone の2つ目の引数）。
// 同意しなかったときはサーバーに何も送らない（ID を割り振らず、記録も残さない）
export function ConsentScreen({
  pid,
  test = false,
  onDone,
  onClosed,
}: {
  pid: string;
  test?: boolean;
  onDone: (consented: boolean, assignedPid?: string) => void;
  // 同意を押した時点で締め切っていたとき（サーバーが 409 を返す）。message は出す文面
  onClosed?: (message: string) => void;
}) {
  const [consent, setConsent] = useState<ConsentItems | null>(null);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    getConsentItems(pid)
      .then(setConsent)
      .catch((err) => setError(err.response?.data?.detail || '読み込みに失敗しました。ページを開き直してください。'));
  }, [pid]);

  const total = consent?.sections.filter((s) => s.check).length ?? 0;
  const allChecked = total > 0 && checked.size === total;

  const toggle = (n: number) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });

  const answer = async (agree: boolean) => {
    if (!agree && !window.confirm('同意しない場合、実験はここで終わります。よろしいですか？')) return;
    if (!pid && !agree) {
      onDone(false);
      return;
    }
    setSending(true);
    setError('');
    try {
      const items = Array.from(checked).sort((a, b) => a - b);
      if (!pid) {
        const res = await registerParticipant(items, test);
        onDone(res.consented, res.pid);
        return;
      }
      const res = await sendConsent(pid, agree, items);
      onDone(res.consented);
    } catch (err: any) {
      if (err.response?.status === 409 && onClosed) {
        onClosed(err.response.data?.detail || '');
        return;
      }
      setError(err.response?.data?.detail || '送信に失敗しました。もう一度押してください。');
      setSending(false);
    }
  };

  if (!consent) {
    return error ? <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div> : null;
  }

  const today = new Date();
  const todayLabel = `${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日`;

  return (
    <div>
      <h2 className="text-xl font-bold text-gray-800 text-center mb-6">{consent.title}</h2>
      <p className="text-gray-800 mb-1">{consent.addressee}</p>
      {/* 宛先（研究責任者）の直後に、研究実施代表者の名前を出す（12-16 本人） */}
      <p className="text-gray-800 mb-1">{consent.lead_researcher}</p>
      <p className="text-gray-800 mb-6 leading-relaxed">{consent.lead}</p>

      {/* 説明文書の各項目。説明の横に□を置く */}
      <div className="space-y-4">
        {consent.sections.map((s) => {
            const n = s.check;
            // 項目1（研究計画名）は□を置かずに、番号をそろえるため一覧の先頭に出す
            if (n === null) {
              return (
                <div key={s.title} className="border border-gray-200 rounded-lg p-4">
                  <h3 className="font-semibold text-gray-800 mb-2">{s.title}</h3>
                  {toParagraph(s.lines).map((p, i) => (
                    <p key={i} className="text-gray-800 text-sm leading-relaxed mb-1">
                      {p}
                    </p>
                  ))}
                </div>
              );
            }
            const on = checked.has(n);
            return (
              <label
                key={s.title}
                className={`flex gap-4 border rounded-lg p-4 cursor-pointer ${
                  on ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'
                }`}
              >
                <div className="flex-1 min-w-0">
                  <h3 className="font-semibold text-gray-800 mb-2">{s.title}</h3>
                  {toParagraph(s.lines).map((p, i) => (
                    <p key={i} className="text-gray-800 text-sm leading-relaxed mb-1">
                      {p}
                    </p>
                  ))}
                </div>
                <div className="flex flex-col items-center gap-1 pt-1 shrink-0 w-16">
                  <input type="checkbox" checked={on} onChange={() => toggle(n)} className="w-5 h-5" />
                  <span className="text-xs text-gray-600">理解した</span>
                </div>
              </label>
            );
          })}
      </div>

      <p className="text-gray-800 font-semibold mt-8 mb-1">{consent.statement}</p>
      <p className="text-gray-800 text-right mb-6">{todayLabel}</p>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">{error}</div>}
      <div className="flex gap-4">
        <button
          onClick={() => answer(true)}
          disabled={!allChecked || sending}
          className="flex-1 py-3 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
        >
          同意する
        </button>
        <button
          onClick={() => answer(false)}
          disabled={sending}
          className="flex-1 py-3 px-6 rounded-lg font-semibold text-gray-700 bg-gray-100 border border-gray-300 hover:bg-gray-200 transition-colors disabled:text-gray-400 disabled:cursor-not-allowed"
        >
          同意しない
        </button>
      </div>
      {!allChecked && (
        <p className="text-sm text-gray-500 mt-2 text-center">
          すべての項目に印を付けると、「同意する」を押せます（あと{total - checked.size}項目）。
        </p>
      )}
    </div>
  );
}

export function QuestionnaireScreen({ pid, onDone }: { pid: string; onDone: () => void }) {
  const [items, setItems] = useState<QuestionnaireItem[] | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    getQuestionnaire(pid)
      .then(setItems)
      .catch((err) => setError(err.response?.data?.detail || '読み込みに失敗しました。ページを開き直してください。'));
  }, [pid]);

  const missing = (items ?? []).filter((it) => it.required && !(answers[it.id] ?? '').trim());

  const submit = async () => {
    setSending(true);
    setError('');
    try {
      await submitQuestionnaire(pid, answers);
      onDone();
    } catch (err: any) {
      setError(err.response?.data?.detail || '送信に失敗しました。もう一度押してください。');
      setSending(false);
    }
  };

  if (!items) {
    return error ? <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div> : null;
  }

  return (
    <div>
      <h2 className="text-2xl font-bold text-gray-800 mb-6">事前アンケート</h2>
      <div className="space-y-8 mb-8">
        {items.map((it, i) => (
          <fieldset key={it.id}>
            <legend className="font-semibold text-gray-800 mb-3">
              {i + 1}. {it.label}
              {it.required && <span className="text-red-600 text-sm ml-1">（必須）</span>}
            </legend>
            {it.type === 'choice' ? (
              <div className="space-y-2">
                {(it.options ?? []).map((opt) => (
                  <label key={opt} className="flex items-center gap-3 text-gray-800 cursor-pointer">
                    <input
                      type="radio"
                      name={it.id}
                      value={opt}
                      checked={answers[it.id] === opt}
                      onChange={() => setAnswers((a) => ({ ...a, [it.id]: opt }))}
                    />
                    {opt}
                  </label>
                ))}
              </div>
            ) : (
              <textarea
                value={answers[it.id] ?? ''}
                onChange={(e) => setAnswers((a) => ({ ...a, [it.id]: e.target.value }))}
                rows={3}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            )}
          </fieldset>
        ))}
      </div>
      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">{error}</div>}
      <button
        onClick={submit}
        disabled={missing.length > 0 || sending}
        className="w-full py-3 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
      >
        回答を送信して次へ
      </button>
      {missing.length > 0 && (
        <p className="text-sm text-gray-500 mt-2 text-center">必須の項目にすべて答えると、送信できます。</p>
      )}
    </div>
  );
}

// 共通の URL から来た人に、同意の前に参加の条件を確かめる画面。回答はどこにも送らず、記録もしない
// 参加の条件の確認（同意の前）。各問の最初の選択肢が条件に当てはまる側。答えは記録しない
export const ELIGIBILITY_QUESTIONS = [
  {
    id: 'university',
    label: '大学に在学中ですか、または大学を卒業していますか。',
    options: ['在学中、または卒業している', 'どちらでもない'],
  },
  { id: 'age', label: '年齢は29歳以下ですか。', options: ['29歳以下', '30歳以上'] },
  {
    id: 'cs_papers',
    label: 'これまでに、情報科学の論文を何本読んだことがありますか。',
    options: ['5本未満（読んだことがない場合を含む）', '5本以上'],
  },
] as const;

export function EligibilityScreen({ onDone }: { onDone: (eligible: boolean) => void }) {
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const allAnswered = ELIGIBILITY_QUESTIONS.every((q) => answers[q.id] !== undefined);
  return (
    <div>
      <h2 className="text-2xl font-bold text-gray-800 mb-6">参加の条件の確認</h2>
      {ELIGIBILITY_QUESTIONS.map((q) => (
        <fieldset key={q.id} className="mb-6">
          <legend className="font-semibold text-gray-800 mb-3">{q.label}</legend>
          <div className="space-y-2">
            {q.options.map((opt, i) => (
              <label key={opt} className="flex items-center gap-3 text-gray-800 cursor-pointer">
                <input
                  type="radio"
                  name={`eligibility-${q.id}`}
                  checked={answers[q.id] === i}
                  onChange={() => setAnswers((prev) => ({ ...prev, [q.id]: i }))}
                />
                {opt}
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      <button
        onClick={() => allAnswered && onDone(ELIGIBILITY_QUESTIONS.every((q) => answers[q.id] === 0))}
        disabled={!allAnswered}
        className="w-full py-3 px-6 mt-2 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
      >
        次へ
      </button>
    </div>
  );
}
