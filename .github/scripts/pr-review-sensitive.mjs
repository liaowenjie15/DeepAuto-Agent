const sensitive = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b|\b(?:password|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*['"]?[^\s'";,]{8,}|\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/\S+|\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]+=*|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:^|[^\d])(?:\+?86[\s-]?)?1[3-9]\d{9}(?!\d)/i;

export function containsSensitiveReviewContent(value) {
  return sensitive.test(value);
}
