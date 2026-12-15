// 生成された文章（前提知識文・平易化・要約・チャット）の Markdown の表の見た目。
// 4つの表示部品で同じものを使い、条件の間で表示の見やすさに差が出ないようにする（12-16）。
// 表は remark-gfm で組む。横に長い表は枠の中で横にスクロールする。
import type { Components } from 'react-markdown';

export const markdownTableComponents: Components = {
  table: ({ children }) => (
    <div className="overflow-x-auto mb-3 last:mb-0">
      <table className="border-collapse text-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-gray-100">{children}</thead>,
  th: ({ children }) => <th className="border border-gray-300 px-2 py-1 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="border border-gray-300 px-2 py-1 align-top">{children}</td>,
};
