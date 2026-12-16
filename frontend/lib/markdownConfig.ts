// GPT の出力（Markdown）を表示するための共通の設定。4つの表示部品（前提知識文、平易化・要約、提案手法のチャット、GPT自由使用）で使う。
// GitHub と同じ作りにしている（12-16 本人）：
//   読み取り：GFM（表・取り消し線・チェックリスト・脚注）
//   HTML のタグ：安全なタグだけを表示し、ほかは取り除く（<br>、<sup>、<sub> など）
//   数式：KaTeX で表示する
//   見た目：表示部分全体に Tailwind Typography（prose）をかける（components/Markdown.tsx）
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import type { Options } from 'react-markdown';

// GPT は数式を \( … \)（文中）と \[ … \]（独立した行）で書くことが多い。
// 数式の読み取り（remark-math）は $ … $ と $$ … $$ しか読まないので、表示の前に置き換える。
// 閉じていないもの（生成の途中）は置き換えず、閉じた時点で数式になる。コード（` や ```）の中は置き換えない
export function normalizeMath(text: string): string {
  // コードの部分を避けて、それ以外だけを置き換える
  const parts = text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part; // コード
      return part
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => `\n$$\n${body.trim()}\n$$\n`)
        .replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => `$${body.trim()}$`)
        .replace(/\$\$([\s\S]+?)\$\$/g, (_, body: string) => `$$${fixTags(body)}$$`);
    })
    .join('');
}

// KaTeX は式番号（\tag）を1つの数式に1つまでしか扱えず、複数あると数式全体が表示されない。
// GPT は複数行の数式の各行に \tag{1}、\tag{2} … と付けることがあるので、2つ以上あるときは「(1)」のような文字にする
function fixTags(body: string): string {
  const tags = body.match(/\\tag\*?\{/g) || [];
  if (tags.length < 2) return body;
  return body.replace(/\\tag(\*?)\{([^{}]*)\}/g, (_, star: string, label: string) =>
    star ? `\\qquad\\text{${label}}` : `\\qquad\\text{(${label})}`);
}

// 数式の読み取りが付けた印（math-inline、math-display）は、HTML の整理で消さずに残す（KaTeX が数式を見つけるのに使う）
// 脚注の名前（id）には、Markdown から HTML にする段階ですでに「user-content-」が付いている。
// 整理の段階でもう一度付けると、本文の番号から注へ飛べなくなるので、ここでは付けない
const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: '',
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code || []), ['className', /^language-./, 'math-inline', 'math-display']],
  },
};

export const markdownOptions: Pick<Options, 'remarkPlugins' | 'rehypePlugins' | 'remarkRehypeOptions'> = {
  remarkPlugins: [remarkGfm, remarkMath, remarkCjkFriendly],
  // 順番：HTML のタグを読む → 安全でないものを取り除く → 数式を KaTeX にする（KaTeX の出力は整理の対象にしない）
  rehypePlugins: [rehypeRaw, [rehypeSanitize, sanitizeSchema], [rehypeKatex, { throwOnError: false, strict: false }]],
  remarkRehypeOptions: { footnoteLabel: '脚注', footnoteBackLabel: '本文に戻る' },
};
