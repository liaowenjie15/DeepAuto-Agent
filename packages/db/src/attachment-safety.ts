import { containsUnsafeAnalysisContent } from './repository-analysis-safety';
// Shared across inbound text/OCR, model output, and trusted Runner output.
export function unsafeAttachmentText(text: string): boolean {
  const value = text.normalize('NFKC');
  return (
    containsUnsafeAnalysisContent(value) ||
    /(?:身份证|护照号|银行卡号|家庭住址|手机号码|个人档案|病历|社会保障号)|\b(?:ssn|social security|passport number|credit card number)\b|\b\d{17}[\dXx]\b|\b(?:\d[ -]?){15,19}\b/iu.test(
      value,
    )
  );
}
