'use client';

import { useState, useRef, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkCjkFriendly from 'remark-cjk-friendly';
import { sendGptMessage } from '@/lib/api';

interface GptChatProps {
  sessionId: string;
  onReset: () => void;
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

// GPT自由使用条件の対話画面（最初の挨拶は出さず、最初の発話を読者に任せる）
export default function GptChat({ sessionId, onReset }: GptChatProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || sending) return;

    setMessages((prev) => [...prev, { role: 'user', content: trimmed }]);
    setInput('');
    setSending(true);

    try {
      const response = await sendGptMessage(sessionId, trimmed);
      setMessages((prev) => [...prev, { role: 'assistant', content: response.reply }]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: err.response?.data?.detail || '申し訳ありません。回答の取得に失敗しました。',
        },
      ]);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  // Enter で送信、Shift+Enter で改行（日本語の変換中は送信しない）
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-800 mb-2">GPT</h2>
        <p className="text-gray-600">添付した論文について、GPTに自由に質問できます。</p>
      </div>

      <div className="bg-gray-50 border border-gray-200 rounded-lg flex flex-col h-[65vh]">
        {/* メッセージ一覧 */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {messages.map((msg, i) => (
            <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div
                className={`max-w-[85%] px-4 py-3 rounded-lg text-base leading-relaxed ${
                  msg.role === 'user' ? 'bg-blue-600 text-white' : 'bg-white border border-gray-200 text-gray-800'
                }`}
              >
                {msg.role === 'user' ? (
                  <p className="whitespace-pre-wrap">{msg.content}</p>
                ) : (
                  <ReactMarkdown
                    remarkPlugins={[remarkCjkFriendly]}
                    components={{
                      p: ({ children }) => <p className="mb-3 last:mb-0">{children}</p>,
                      ul: ({ children }) => <ul className="list-disc pl-5 mb-3 last:mb-0 space-y-1">{children}</ul>,
                      ol: ({ children }) => <ol className="list-decimal pl-5 mb-3 last:mb-0 space-y-1">{children}</ol>,
                      li: ({ children }) => <li>{children}</li>,
                      strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
                      em: ({ children }) => <em className="italic">{children}</em>,
                      h1: ({ children }) => <h1 className="font-bold text-lg mb-2 mt-3 first:mt-0">{children}</h1>,
                      h2: ({ children }) => <h2 className="font-bold text-base mb-2 mt-3 first:mt-0">{children}</h2>,
                      h3: ({ children }) => <h3 className="font-semibold text-sm mb-1 mt-2 first:mt-0">{children}</h3>,
                      code: ({ children }) => (
                        <code className="bg-gray-200 text-gray-900 px-1 py-0.5 rounded text-xs font-mono">{children}</code>
                      ),
                      a: ({ href, children }) => (
                        <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline">
                          {children}
                        </a>
                      ),
                    }}
                  >
                    {msg.content}
                  </ReactMarkdown>
                )}
              </div>
            </div>
          ))}
          {sending && (
            <div className="flex justify-start">
              <div className="bg-white border border-gray-200 text-gray-500 px-4 py-3 rounded-lg text-base">
                回答を生成中...
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* 入力欄 */}
        <div className="border-t border-gray-200 p-3 flex gap-2 items-end bg-white rounded-b-lg">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="メッセージを入力...（Enter で送信、Shift＋Enter で改行）"
            disabled={sending}
            rows={3}
            className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-base text-gray-900 resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-50"
          />
          <button
            onClick={handleSend}
            disabled={sending || !input.trim()}
            className="px-5 py-2 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
          >
            送信
          </button>
        </div>
      </div>

      <button
        onClick={onReset}
        className="w-full py-3 px-6 bg-gray-500 text-white rounded-lg font-semibold hover:bg-gray-600 transition-colors"
      >
        新しい論文を試す
      </button>

      <div className="bg-green-50 border border-green-200 rounded-lg p-4">
        <p className="text-sm text-gray-700">
          <strong>次のステップ:</strong>{' '}
          元の論文を読みながら、分からないことがあれば自由に質問してください。
        </p>
      </div>
    </div>
  );
}
