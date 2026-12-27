/** Same-tab inquiry recovery, adapted from the source form. Never stores tokens. */
import { inquiryLimits } from '../lib/inquiry-limits';

const key = 'inquiry-draft';
export type DraftFieldName = keyof typeof inquiryLimits;
export function saveDraftValues(values: Record<DraftFieldName, string>): boolean {
  const draft = Object.fromEntries(
    (Object.entries(inquiryLimits) as [DraftFieldName, number][]).map(([name, limit]) => [
      name,
      values[name].slice(0, limit),
    ]),
  );
  try {
    if (Object.values(draft).some(Boolean)) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
export function saveDraft(form: HTMLFormElement): boolean {
  const values = Object.fromEntries(
    (Object.keys(inquiryLimits) as DraftFieldName[]).map((name) => [
      name,
      (form.elements.namedItem(name) as HTMLInputElement).value,
    ]),
  ) as Record<DraftFieldName, string>;
  return saveDraftValues(values);
}
export function restoreDraft(form: HTMLFormElement): Partial<Record<DraftFieldName, string>> {
  const restored: Partial<Record<DraftFieldName, string>> = {};
  try {
    const draft: unknown = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return restored;
    for (const [name, limit] of Object.entries(inquiryLimits) as [DraftFieldName, number][]) {
      const value = (draft as Record<string, unknown>)[name];
      if (typeof value === 'string') {
        const clamped = value.slice(0, limit);
        if (!clamped.trim()) continue;
        const control = form.elements.namedItem(name) as
          HTMLInputElement | HTMLTextAreaElement | null;
        if (!control || control.value !== '') continue;
        control.value = clamped;
        if (!control.value.trim()) {
          control.value = '';
          continue;
        }
        restored[name] = control.value;
      }
    }
    return restored;
  } catch {
    /* Storage denial cannot disable the form. */
    return restored;
  }
}
export function clearDraft(): boolean {
  try {
    sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
