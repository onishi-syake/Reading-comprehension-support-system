'use client';

import { useState, useEffect } from 'react';
import Markdown from '@/components/Markdown';
import { streamPrerequisiteText } from '@/lib/api';
import ChatBot from './ChatBot';

interface PrerequisiteTextProps {
  sessionId: string;
  onReset: () => void;
  // 実験のページでは、ダウンロードと「新しい論文を試す」を出さない
  experimentMode?: boolean;
  // 前提知識文が表示されたときに呼ぶ（実験で、論文を見せ始める合図にする）
  onLoaded?: () => void;
}

export default function PrerequisiteText({
  sessionId,
  onReset,
  experimentMode = false,
  onLoaded,
}: PrerequisiteTextProps) {
  const [prerequisiteText, setPrerequisiteText] = useState<string>('');
  const [loading, setLoading] = useState(true);
  // 生成の途中（届いた分から少しずつ表示している間）
  const [generating, setGenerating] = useState(true);
  const [error, setError] = useState<string>('');

  useEffect(() => {
    fetchPrerequisiteText();
  }, []);

  const fetchPrerequisiteText = async () => {
    setLoading(true);
    setError('');

    try {
      // 生成した分から少しずつ表示する。全文ができたら onLoaded を呼ぶ（実験では、ここで論文を開けるようになる）
      const text = await streamPrerequisiteText(sessionId, (soFar) => {
        setPrerequisiteText(soFar);
        setLoading(false);
      });
      setPrerequisiteText(text);
      setGenerating(false);
      onLoaded?.();
    } catch (err: any) {
      // 失敗の詳しい内容は画面に出さず、開き直す案内だけを出す
      console.error('前提知識文の生成に失敗', err);
      setError('前提知識文の生成に失敗しました。ページを開き直してください。');
    } finally {
      setLoading(false);
    }
  };

  const handleDownload = () => {
    const blob = new Blob([prerequisiteText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '前提知識文.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-800 mb-2">前提知識文</h2>
        <p className="text-gray-600">
          あなたの知識レベルに合わせた前提知識の説明を生成しました。
        </p>
      </div>

      {loading ? (
        <div className="flex flex-col justify-center items-center py-12">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mb-4"></div>
          <p className="text-gray-600">前提知識文を生成中...</p>
        </div>
      ) : error ? (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">
          {error}
        </div>
      ) : (
        <>
          <div className={`bg-gray-50 border border-gray-200 rounded-lg p-6 ${experimentMode ? '' : 'max-h-96 overflow-y-auto'}`}>
            <div className="text-gray-800 leading-relaxed text-base">
              <Markdown text={prerequisiteText} />
            </div>
          </div>

          {generating && (
            <div className="flex items-center gap-2 text-sm text-gray-500">
              <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-blue-600"></div>
              生成中です。続きが表示されるまでお待ちください。
            </div>
          )}

          {!experimentMode && !generating && (
          <div className="flex space-x-4">
            <button
              onClick={handleDownload}
              className="flex-1 py-3 px-6 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700 transition-colors"
            >
              テキストとしてダウンロード
            </button>
            <button
              onClick={onReset}
              className="flex-1 py-3 px-6 bg-gray-500 text-white rounded-lg font-semibold hover:bg-gray-600 transition-colors"
            >
              新しい論文を試す
            </button>
          </div>
          )}

          {/* 実験のページでは出さない */}
          {!experimentMode && !generating && (
            <div className="bg-green-50 border border-green-200 rounded-lg p-4">
              <p className="text-sm text-gray-700">
                <strong>次のステップ:</strong>{' '}
                この前提知識を読んだ後、元の論文を読むことで、より深く内容を理解できます。
                右下のチャットから質問もできます。
              </p>
            </div>
          )}

          {/* 実験のページでは、チャットは前提知識文と並べて別に置く */}
          {!experimentMode && !generating && <ChatBot sessionId={sessionId} />}
        </>
      )}
    </div>
  );
}
