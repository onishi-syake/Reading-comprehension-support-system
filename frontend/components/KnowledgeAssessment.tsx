'use client';

import { useState, useEffect } from 'react';
import { getNextQuestion, answerConcept, ConceptQuestion } from '@/lib/api';

// 「はい」と答えてよい基準。実験の開始前の説明（ExperimentPage）でも同じ文を出す
export const KNOWLEDGE_CRITERION =
  'その概念が何であるか、何のために使われるかなどを、知らない人に1〜2文で説明できる場合に「はい」を選んでください。名前を聞いたことがあるだけの場合は「いいえ」を選んでください。';

interface KnowledgeAssessmentProps {
  sessionId: string;
  onComplete: () => void;
}

export default function KnowledgeAssessment({
  sessionId,
  onComplete,
}: KnowledgeAssessmentProps) {
  const [currentQuestion, setCurrentQuestion] = useState<ConceptQuestion | null>(null);
  const [loading, setLoading] = useState(false);
  const [answeredCount, setAnsweredCount] = useState(0);
  const [error, setError] = useState<string>('');

  // 初回質問取得
  useEffect(() => {
    fetchNextQuestion();
  }, []);

  const fetchNextQuestion = async () => {
    setLoading(true);
    setError('');

    try {
      const response = await getNextQuestion(sessionId);

      if (response.finished || !response.question) {
        // 質問終了、前提文生成へ
        onComplete();
      } else {
        setCurrentQuestion(response.question);
      }
    } catch (err: any) {
      // 失敗の詳しい内容は画面に出さず、開き直す案内だけを出す
      console.error('質問の取得に失敗', err);
      setError('質問の取得に失敗しました。ページを開き直してください。');
    } finally {
      setLoading(false);
    }
  };

  const handleAnswer = async (understands: boolean) => {
    if (!currentQuestion) return;

    setLoading(true);
    setError('');

    try {
      // 回答を送信
      await answerConcept(sessionId, currentQuestion.concept, understands);
      setAnsweredCount((prev) => prev + 1);

      // 次の質問を取得
      await fetchNextQuestion();
    } catch (err: any) {
      console.error('回答の送信に失敗', err);
      setError('回答の送信に失敗しました。ページを開き直してください。');
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-800 mb-2">知識確認</h2>
        <p className="text-gray-600">
          論文を理解するために必要な概念について、あなたの知識を確認します。
        </p>
        <div className="mt-2 text-sm text-gray-500">
          回答済み: {answeredCount} 件
        </div>
      </div>

      {loading && !currentQuestion ? (
        <div className="flex justify-center items-center py-12">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
        </div>
      ) : currentQuestion ? (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-6">
          <h3 className="text-xl font-semibold text-gray-800 mb-4">
            {currentQuestion.description}
          </h3>

          <div className="flex space-x-4">
            <button
              onClick={() => handleAnswer(true)}
              disabled={loading}
              className={`flex-1 py-3 px-6 rounded-lg font-semibold transition-colors ${
                loading
                  ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                  : 'bg-green-500 text-white hover:bg-green-600'
              }`}
            >
              はい、自分の言葉で説明できます
            </button>
            <button
              onClick={() => handleAnswer(false)}
              disabled={loading}
              className={`flex-1 py-3 px-6 rounded-lg font-semibold transition-colors ${
                loading
                  ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                  : 'bg-red-500 text-white hover:bg-red-600'
              }`}
            >
              いいえ、説明できません
            </button>
          </div>
        </div>
      ) : null}

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">
          {error}
        </div>
      )}

      <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 space-y-2">
        <p className="text-sm text-gray-700">
          <strong>「はい」の目安:</strong> {KNOWLEDGE_CRITERION}
        </p>
        <p className="text-sm text-gray-700">
          <strong>ヒント:</strong>{' '}
          正直に回答してください。理解していない概念については、適切な前提知識を提供します。
        </p>
      </div>
    </div>
  );
}
