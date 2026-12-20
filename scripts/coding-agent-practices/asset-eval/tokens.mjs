import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

// Static token estimate shared by the asset budget checks and the context bill.
// It is an estimate, not a tokenizer count.
//
// Latin text averages about four characters per token, which is the figure OpenAI
// publishes. Other languages tokenize differently. A published measurement of
// Chinese prose puts it near 1.1 tokens per character for a 100k vocabulary and
// near 0.6 for 200k and Chinese-optimized vocabularies, so a quarter of a token
// per character understates it several times over. This takes the conservative
// end of that range without having measured it here. Scripts other than Latin,
// Han, kana, and Hangul keep the Latin ratio and are undercounted.
// See https://help.openai.com/en/articles/4936856-what-are-tokens-and-how-to-count-them
// and https://tokened.uk/zh/blog/chinese-token-cost
export const TOKEN_ESTIMATOR = Object.freeze({
  latinCharactersPerToken: 4,
  cjkTokensPerCharacter: 1,
});

const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function estimateTokens(text) {
  const value = String(text ?? "");
  let cjk = 0;
  for (const character of value) {
    if (CJK_CHARACTER.test(character)) cjk += 1;
  }
  return Math.ceil(
    (value.length - cjk) / TOKEN_ESTIMATOR.latinCharactersPerToken
    + cjk * TOKEN_ESTIMATOR.cjkTokensPerCharacter,
  );
}

// A bounded read: an oversized file contributes its first two megabytes only.
export async function readBoundedText(filePath, maxBytes = 2_000_000) {
  try {
    const content = await readFile(filePath);
    return content.subarray(0, maxBytes).toString("utf8");
  } catch {
    return "";
  }
}

// Tokens of the Markdown files under a directory, or of one Markdown file. The
// visit bound keeps a large reference tree from dominating the run.
export async function markdownTokens(root, limit = 100) {
  const metadata = await stat(root).catch(() => null);
  if (!metadata) return 0;
  if (metadata.isFile()) {
    return root.toLowerCase().endsWith(".md") ? estimateTokens(await readBoundedText(root)) : 0;
  }
  if (!metadata.isDirectory()) return 0;
  let total = 0;
  let visited = 0;
  const queue = [root];
  while (queue.length > 0 && visited < limit) {
    const directory = queue.shift();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (visited >= limit) break;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        queue.push(target);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        total += estimateTokens(await readBoundedText(target));
        visited += 1;
      }
    }
  }
  return total;
}
