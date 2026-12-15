'use client';

import { useState, useRef, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import { markdownTableComponents } from '@/lib/markdownTable';
import { streamChatMessage } from '@/lib/api';

interface ChatBotProps {
  sessionId: string;
  // true：画面の右下に浮かべず、置かれた枠いっぱいに表示する（実験のページで前提知識文と並べる）
  embedded?: boolean;
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

export default function ChatBot({ sessionId, embedded = false }: ChatBotProps) {
  const [isOpen, setIsOpen] = useState(true);
  const [messages, setMessages] = useState<Message[]>([
    { role: 'assistant', content: '前提知識文について、ご質問があればお気軽にどうぞ。' },
  ]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  // 生成の途中の回答（届いた分から少しずつ表示する）
  const [streamingText, setStreamingText] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // メッセージ追加時に自動スクロール
  useEffect(() => {
    // チャットの枠の中だけをスクロールする（ページ全体は動かさない）
    const list = listRef.current;
    if (list) list.scrollTo({ top: list.scrollHeight });
  }, [messages, streamingText]);

  // チャットを開いたとき入力欄にフォーカス
  useEffect(() => {
    if (isOpen) {
      // 実験のページでチャットを並べたとき、カーソルを入れる際に画面が動かないようにする
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen]);

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || sending) return;

    const userMessage: Message = { role: 'user', content: trimmed };
    setMessages((prev) => [...prev, userMessage]);
    setInput('');
    setSending(true);

    try {
      const reply = await streamChatMessage(sessionId, trimmed, setStreamingText);
      setMessages((prev) => [...prev, { role: 'assistant', content: reply }]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: err.message || '申し訳ありません。回答の取得に失敗しました。',
        },
      ]);
    } finally {
      setStreamingText('');
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className={embedded ? 'h-full' : 'fixed bottom-6 right-6 z-50'}>
      {/* チャットウィンドウ */}
      {(isOpen || embedded) && (
        <div
          className={
            embedded
              ? 'h-full w-full bg-white rounded-xl shadow border border-gray-200 flex flex-col overflow-hidden'
              : 'mb-3 w-80 h-[28rem] bg-white rounded-xl shadow-2xl border border-gray-200 flex flex-col overflow-hidden'
          }
        >
          {/* ヘッダー */}
          <div className="bg-blue-600 text-white px-4 py-3 flex items-center justify-between">
            <span className="font-semibold text-sm">質問チャット</span>
            {!embedded && (
            <button
              onClick={() => setIsOpen(false)}
              className="text-white hover:text-gray-200 transition-colors text-lg leading-none"
            >
              &times;
            </button>
            )}
          </div>

          {/* メッセージ一覧 */}
          <div ref={listRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
            {(streamingText ? [...messages, { role: 'assistant' as const, content: streamingText }] : messages).map((msg, i) => (
              <div
                key={i}
                className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[85%] px-3 py-2 rounded-lg text-sm leading-relaxed ${
                    msg.role === 'user'
                      ? 'bg-blue-600 text-white'
                      : 'bg-gray-100 text-gray-800'
                  }`}
                >
                  {msg.role === 'user' ? (
                    msg.content.split('\n').map((line, j) => (
                      <p key={j} className={j > 0 ? 'mt-1' : ''}>
                        {line}
                      </p>
                    ))
                  ) : (
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm, remarkCjkFriendly]}
                      components={{
                        ...markdownTableComponents,
                        p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
                        ul: ({ children }) => <ul className="list-disc pl-4 mb-2 last:mb-0 space-y-1">{children}</ul>,
                        ol: ({ children }) => <ol className="list-decimal pl-4 mb-2 last:mb-0 space-y-1">{children}</ol>,
                        li: ({ children }) => <li>{children}</li>,
                        strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
                        em: ({ children }) => <em className="italic">{children}</em>,
                        h1: ({ children }) => <h1 className="font-bold text-base mb-2">{children}</h1>,
                        h2: ({ children }) => <h2 className="font-bold text-sm mb-2">{children}</h2>,
                        h3: ({ children }) => <h3 className="font-semibold text-sm mb-1">{children}</h3>,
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
            {sending && !streamingText && (
              <div className="flex justify-start">
                <div className="bg-gray-100 text-gray-500 px-3 py-2 rounded-lg text-sm">
                  回答を生成中...
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* 入力欄 */}
          {embedded && (
            <p className="px-3 pt-2 text-xs text-gray-500">氏名など、個人を特定できる情報は書かないでください。</p>
          )}
          <div className="border-t border-gray-200 px-3 py-2 flex gap-2">
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="質問を入力..."
              disabled={sending}
              className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-50"
            />
            <button
              onClick={handleSend}
              disabled={sending || !input.trim()}
              className="px-3 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
            >
              送信
            </button>
          </div>
        </div>
      )}

      {/* フローティングボタン（閉じている時のみ表示） */}
      {!isOpen && !embedded && (
        <button
          onClick={() => setIsOpen(true)}
          className="w-14 h-14 bg-blue-600 text-white rounded-full shadow-lg hover:bg-blue-700 transition-colors flex items-center justify-center"
        >
          <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
          </svg>
        </button>
      )}
    </div>
  );
}
