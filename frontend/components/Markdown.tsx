'use client';

// GPT の出力（Markdown）の表示。4つの表示部品（前提知識文、平易化・要約、提案手法のチャット、GPT自由使用）で共通に使う。
// 見た目は Tailwind Typography（prose）で、見出し・リスト・表・引用・コード・数式などにまとめてかける（12-16 本人）。
// 読み取りの設定（数式・HTML のタグ・脚注）は lib/markdownConfig.ts
import ReactMarkdown from 'react-markdown';
import { markdownOptions, normalizeMath } from '@/lib/markdownConfig';

// base：本文（前提知識文、平易化・要約、GPT自由使用）。sm：提案手法の質問チャット（狭い枠）
const SIZE_CLASSES = {
  base: 'prose-base prose-h1:text-lg prose-h2:text-base prose-h3:text-base prose-h4:text-sm prose-p:my-3',
  sm: 'prose-sm prose-h1:text-base prose-h2:text-sm prose-h3:text-sm prose-h4:text-sm prose-p:my-2',
};

const COMMON_CLASSES = [
  // 枠の幅いっぱいに出す（初期設定の1行あたり約65文字の制限を外す）。文字の色はこれまでと同じ
  'prose prose-gray max-w-none text-gray-800 prose-headings:text-gray-900',
  'prose-headings:font-bold prose-headings:mt-4 prose-headings:mb-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0',
  'prose-strong:font-semibold prose-a:text-blue-600',
  // 文中のコード：前後の ` を出さず、背景を付ける。コードブロックの中では背景を付けない
  'prose-code:before:content-none prose-code:after:content-none prose-code:font-normal',
  'prose-code:bg-gray-200 prose-code:text-gray-900 prose-code:px-1 prose-code:py-0.5 prose-code:rounded',
  'prose-pre:bg-gray-100 prose-pre:text-gray-900 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
  // 表：罫線を引き、見出しの行に色を付ける（幅が狭いときは横に動かせる）
  'prose-table:my-3 prose-thead:bg-gray-100',
  'prose-th:border prose-th:border-gray-300 prose-th:px-2 prose-th:py-1',
  'prose-td:border prose-td:border-gray-300 prose-td:px-2 prose-td:py-1 prose-td:align-top',
  // 独立した行の数式が長いときは、横に動かせる
  '[&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1',
].join(' ');

export default function Markdown({ text, size = 'base' }: { text: string; size?: 'base' | 'sm' }) {
  return (
    <div className={`${COMMON_CLASSES} ${SIZE_CLASSES[size]}`}>
      <ReactMarkdown
        {...markdownOptions}
        components={{
          table: ({ children }) => (
            <div className="overflow-x-auto">
              <table>{children}</table>
            </div>
          ),
          // 外へのリンクは別のタブで開く。脚注の番号（# で始まる）は同じ画面の中で動く
          a: ({ href, children }) =>
            href?.startsWith('#') ? (
              <a href={href}>{children}</a>
            ) : (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ),
        }}
      >
        {normalizeMath(text)}
      </ReactMarkdown>
    </div>
  );
}
