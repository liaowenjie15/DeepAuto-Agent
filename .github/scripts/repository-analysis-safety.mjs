// Keep this policy aligned with packages/db/src/repository-analysis-safety.ts.
export function containsUnsafeAnalysisContent(value) {
  const declaration = /\b(?:password|passwd|secret|token|refresh[_-]?token|access[_-]?token|auth[_-]?token|client[_-]?secret|api[_-]?key|private[_-]?key|secretAccessKey|accessKeyId|[A-Za-z_][A-Za-z0-9_]*(?:Token|Password|Secret))\b["']?\s*(?:(?:\/\*[^]*?\*\/\s*)|(?:\?\s*))?(?::\s*[^=;\r\n]{1,100})?\s*(?:=|:)\s*[^\s]/i;
  if (declaration.test(value) || /\b(?:password|passwd|secret|token|refresh[_-]?token|access[_-]?token|auth[_-]?token|client[_-]?secret|api[_-]?key|private[_-]?key)["']?\s*[=:]\s*(?:["'][^"'\r\n]+["']|(?!process\.|env\.|\$|<)[A-Za-z0-9_+/.=-]{8,})|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b|\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/\S+|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:^|[^\d])(?:\+?86[\s-]?)?1[3-9]\d{9}(?!\d)/i.test(value)) return true;
  const inspect = (item, depth = 0) => {
    if (depth > 20) return true;
    if (typeof item === 'string') return declaration.test(item) || sensitiveLiteral.test(item);
    if (Array.isArray(item)) return item.some(child => inspect(child, depth + 1));
    if (item && typeof item === 'object') return Object.entries(item).some(([key, child]) =>
      declaration.test(`${key}: value`) || inspect(child, depth + 1));
    return false;
  };
  const sensitiveLiteral = /\b(?:password|passwd|secret|token|refresh[_-]?token|access[_-]?token|auth[_-]?token|client[_-]?secret|api[_-]?key|private[_-]?key)["']?\s*[=:]\s*(?:["'][^"'\r\n]+["']|(?!process\.|env\.|\$|<)[A-Za-z0-9_+/.=-]{8,})|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b|\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/\S+|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:^|[^\d])(?:\+?86[\s-]?)?1[3-9]\d{9}(?!\d)/i;
  try { return inspect(JSON.parse(value)); } catch { return false; }
}
