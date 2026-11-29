'use client';

import { useState } from 'react';
import PDFUpload from '@/components/PDFUpload';
import GptChat from '@/components/GptChat';
import { StepIndicator } from '@/components/ComparisonPage';

type Step = 'upload' | 'chat';

// GPT自由使用条件のページ。題名・説明は提案手法のページとそろえる
export default function GptPage() {
  const [step, setStep] = useState<Step>('upload');
  const [sessionId, setSessionId] = useState<string>('');
  const [ocrNotice, setOcrNotice] = useState<string>('');

  const handleUploadComplete = (newSessionId: string) => {
    setSessionId(newSessionId);
    setStep('chat');
  };

  const handleReset = () => {
    setSessionId('');
    setOcrNotice('');
    setStep('upload');
  };

  return (
    <main className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-8">
      <div className="max-w-4xl mx-auto">
        <header className="text-center mb-12">
          <h1 className="text-4xl font-bold text-gray-800 mb-2">
            読解支援システム
          </h1>
          <p className="text-gray-600">
            情報科学論文の理解を支援します
          </p>
        </header>

        {/* ステップインジケーター */}
        <div className="flex justify-center mb-8">
          <div className="flex items-center space-x-4">
            <StepIndicator number={1} label="PDF入力" active={step === 'upload'} completed={step === 'chat'} />
            <div className="w-12 h-1 bg-gray-300" />
            <StepIndicator number={2} label="GPT" active={step === 'chat'} completed={false} />
          </div>
        </div>

        {/* メインコンテンツ */}
        <div className="bg-white rounded-lg shadow-xl p-8">
          {ocrNotice && (
            <div className="bg-yellow-50 border border-yellow-200 text-yellow-800 px-4 py-3 rounded mb-4">
              {ocrNotice}
            </div>
          )}

          {step === 'upload' && (
            <PDFUpload
              onUploadComplete={handleUploadComplete}
              onOcrNotice={setOcrNotice}
              extractConceptsAfterUpload={false}
            />
          )}

          {step === 'chat' && sessionId && (
            <GptChat sessionId={sessionId} onReset={handleReset} />
          )}
        </div>
      </div>
    </main>
  );
}
