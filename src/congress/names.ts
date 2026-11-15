// Whether two company names can be the same company: a filing's asset name against the asset table's name.

/** Words that say what kind of security or company it is, not which company. */
const NOISE = new Set([
  // company forms
  'inc', 'incorporated', 'corp', 'corporation', 'co', 'cos', 'company', 'companies', 'ltd', 'limited', 'plc', 'llc', 'lp', 'llp',
  'sa', 'nv', 'ag', 'se', 'spa', 'ab', 'asa', 'bv', 'oyj', 'sab', 'cv', 'pte', 'de',
  'holdings', 'holding', 'group', 'the', 'of', 'and',
  // kinds of security
  'class', 'cl', 'common', 'stock', 'shares', 'share', 'shs', 'ordinary', 'ord', 'com', 'new', 'trust', 'etf', 'fund', 'adr', 'ads',
  'depositary', 'receipt', 'receipts', 'sponsored', 'series', 'preferred', 'pfd', 'units', 'unit', 'par', 'value', 'usd',
  'cap', 'ex', 'wi',
]);

/** The significant words of a name: lower case, the parenthesized tail ("(AAPL)"), punctuation, "&" and noise words dropped. */
function significantWords(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/\([^()]*\)/g, ' ')
    .replace(/[&'’.,]/g, '') // AT&T becomes att, J.P. becomes jp
    .replace(/[^a-z0-9]+/g, ' ') // Coca-Cola becomes two words
    .split(' ')
    .filter((word) => word.length > 1 && !NOISE.has(word)); // single letters are share classes (Class A) or initials
}

/**
 * True when the two names can belong to one company: they share a significant word, or one name written without
 * spaces starts with the other's first significant word (so "JPMorgan" fits "JP Morgan Chase" and "Coca Cola" fits
 * "Coca-Cola Co"). True as well when either name has no significant word left, since there is nothing to compare.
 */
export function namesMatch(a: string, b: string): boolean {
  const wordsA = significantWords(a);
  const wordsB = significantWords(b);
  if (wordsA.length === 0 || wordsB.length === 0) return true;
  if (wordsA.some((word) => wordsB.includes(word))) return true;
  const joinedA = wordsA.join('');
  const joinedB = wordsB.join('');
  return joinedA.startsWith(wordsB[0]) || joinedB.startsWith(wordsA[0]);
}
