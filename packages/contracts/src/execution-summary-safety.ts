const sensitiveSummaryPatterns = [
  /-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----/i,
  /\b(?:postgres(?:ql)?|mysql|mongodb):\/\/\S+/i,
  /\b(?:ghp|github_pat)_[A-Za-z0-9_]+/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/i,
  /\b(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+/i,
  /(?:^|[^\d])(?:\+?86[\s-]?)?1[3-9]\d{9}(?!\d)/,
];

export function isSafeExecutionSummary(value: string): boolean {
  return !sensitiveSummaryPatterns.some((pattern) => pattern.test(value));
}
