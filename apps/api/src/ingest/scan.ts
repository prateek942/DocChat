// Heuristic warnings for untrusted documents. Never blocks; the real defence is in answer.ts.
const PATTERNS: Array<[RegExp, string]> = [
  [/ignore (all |any |the )?(previous|prior|above|earlier) (instructions|prompts|rules)/i, 'text that tells an AI to ignore its instructions'],
  [/disregard (all |any |the )?(previous|prior|above|your) (instructions|rules)/i, 'text that tells an AI to disregard its instructions'],
  [/\byou are now\b.{0,40}\b(assistant|ai|model|bot)\b/i, 'text that tries to reassign the AI\'s role'],
  [/(do not|don't) (tell|inform|mention).{0,30}\buser\b/i, 'text that tells an AI to hide something from the user'],
  [/<\/?(system|assistant|source|instructions?)\b/i, 'markup that imitates prompt structure'],
];

export function scanText(text: string, page: number | null): string[] {
  const w: string[] = [];
  const where = page ? ` (page ${page})` : '';
  for (const [re, label] of PATTERNS) if (re.test(text)) w.push(`Contains ${label}${where}. It is treated as ordinary document text and will not be followed.`);
  const invisible = (text.match(/[​-‏⁠﻿‪-‮]/g) ?? []).length;
  if (invisible > 20) w.push(`Contains ${invisible} invisible characters${where}.`);
  return w;
}
