import { actions, isInputError } from 'astro:actions';
import { getAttributionSnapshot } from './attribution';
import { saveDraft, restoreDraft, clearDraft } from './inquiry-draft';
import { inquiryLimits, isValidBuyerEmail } from '../lib/inquiry-limits';
import type { Locale } from '../site-routes';
import type { Messages } from '../site';

type Copy = Messages['inquiry']['form'];
type FieldName = 'fullName' | 'email' | 'message';
type VerificationState = 'loading' | 'pending' | 'ready' | 'expired' | 'unavailable';
const fieldNames: readonly FieldName[] = ['fullName', 'email', 'message'];
const messageWarningThreshold = 1800;
function isFieldName(name: string): name is FieldName {
  return fieldNames.includes(name as FieldName);
}
interface Turnstile {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
}
const globals = window as unknown as { turnstile?: Turnstile };
const form = document.querySelector<HTMLFormElement>('[data-inquiry-form]')!;
const copy: Copy = JSON.parse(form.dataset.copy!);
const locale = (form.dataset.locale || 'en') as Locale;
const numberFormat = new Intl.NumberFormat(locale);
const submit = form.querySelector<HTMLButtonElement>('[data-submit]')!;
const submitLabel = submit.querySelector<HTMLElement>('[data-submit-label]')!;
const submitHelper = form.querySelector<HTMLElement>('[data-submit-helper]')!;
const messageCounter = form.querySelector<HTMLElement>('[data-message-counter]')!;
const status = form.querySelector<HTMLElement>('[data-form-status]')!;
const verification = form.querySelector<HTMLElement>('[data-verification-status]')!;
const siteKey = form.dataset.siteKey || '';
let token = '';
let widget: string | undefined;
let pending = false;
let cooldownUntil = 0;
let showingFieldSummary = false;
let verificationState: VerificationState = siteKey ? 'loading' : 'unavailable';
const rejectedValues: Partial<Record<FieldName, string>> = {};
function clearRejectedValues() {
  for (const name of fieldNames) delete rejectedValues[name];
}
function fieldControl(name: FieldName): HTMLInputElement | HTMLTextAreaElement {
  return form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
}
function disabledReason(): string {
  if (pending) return copy.submitHelper.submitting;
  if (Date.now() < cooldownUntil) return copy.submitHelper.cooldown;
  if (!token) {
    if (verificationState === 'loading') return copy.submitHelper.verificationLoading;
    if (verificationState === 'unavailable') return copy.submitHelper.verificationUnavailable;
    if (verificationState === 'expired') return copy.submitHelper.verificationExpired;
    return copy.submitHelper.verificationRequired;
  }
  return '';
}
function syncButton() {
  submit.disabled = pending || !token || Date.now() < cooldownUntil;
  submitLabel.textContent = pending ? copy.submitting : copy.submit;
  const helper = submit.disabled ? disabledReason() : '';
  submitHelper.textContent = helper;
  submitHelper.hidden = !helper;
  form.setAttribute('aria-busy', String(pending));
  for (const name of fieldNames) fieldControl(name).disabled = pending;
}
function updateMessageCounter() {
  const count = fieldControl('message').value.length;
  messageCounter.textContent = copy.messageCounter
    .replace('{count}', numberFormat.format(count))
    .replace('{max}', numberFormat.format(inquiryLimits.message));
  if (count >= inquiryLimits.message) messageCounter.dataset.tone = 'error';
  else if (count >= messageWarningThreshold) messageCounter.dataset.tone = 'warning';
  else delete messageCounter.dataset.tone;
}
function report(text: string, state: 'error' | 'success') {
  const prefix = document.createElement('strong');
  prefix.textContent = copy.statusPrefix[state];
  status.replaceChildren(prefix, ` ${text}`);
  status.dataset.state = state;
  showingFieldSummary = state === 'error' && text === copy.errors.fieldSummary;
}
// The status box takes the reference site's four tones; the text prefix carries the
// outcome for success and error without relying on colour.
function inform(text: string) {
  status.textContent = text;
  status.dataset.state = 'info';
  showingFieldSummary = false;
}
function clearStatus() {
  status.replaceChildren();
  delete status.dataset.state;
  showingFieldSummary = false;
}
// Failures read in the error colour, an expired check as a warning, progress stays grey.
function verificationNote(text: string, tone?: 'error' | 'warning') {
  verification.textContent = text;
  if (tone) verification.dataset.tone = tone;
  else delete verification.dataset.tone;
}
function resetVerification() {
  token = '';
  verificationState = siteKey ? 'pending' : 'unavailable';
  if (widget !== undefined) {
    try {
      globals.turnstile?.reset(widget);
    } catch {
      verificationState = 'unavailable';
      verificationNote(copy.turnstile.unavailable, 'error');
    }
  }
  syncButton();
}
function fieldError(name: FieldName, text: string) {
  const field = fieldControl(name);
  const errorId = `${name}-error`;
  const error = document.getElementById(errorId)!;
  const describedBy = new Set(
    (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean),
  );
  describedBy.add(errorId);
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', [...describedBy].join(' '));
  error.textContent = text;
  error.hidden = false;
}
function clearFieldError(name: FieldName) {
  const field = fieldControl(name);
  const errorId = `${name}-error`;
  const error = document.getElementById(errorId)!;
  field.removeAttribute('aria-invalid');
  const describedBy = (field.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (describedBy.length) field.setAttribute('aria-describedby', describedBy.join(' '));
  else field.removeAttribute('aria-describedby');
  error.textContent = '';
  error.hidden = true;
}
function clearErrors() {
  for (const name of fieldNames) clearFieldError(name);
}
function validateField(name: FieldName): string | null {
  const field = fieldControl(name);
  const value = field.value.trim();
  if (name === 'fullName') {
    if (!value) return copy.errors.fullName.required;
    if (value.length > inquiryLimits.fullName) return copy.errors.fullName.tooLong;
  } else if (name === 'email') {
    if (!value) return copy.errors.email.required;
    if (value.length > inquiryLimits.email) return copy.errors.email.tooLong;
    if (!field.validity.valid || !isValidBuyerEmail(value)) return copy.errors.email.invalid;
  } else if (value.length > inquiryLimits.message) {
    return copy.errors.message.tooLong;
  }
  if (rejectedValues[name] !== undefined && value === rejectedValues[name])
    return copy.errors[name].invalid;
  return null;
}
function applyFieldValidation(name: FieldName): boolean {
  const error = validateField(name);
  if (error) {
    fieldError(name, error);
    return false;
  }
  clearFieldError(name);
  return true;
}
restoreDraft(form);
updateMessageCounter();
for (const name of fieldNames) {
  fieldControl(name).addEventListener('blur', (event) => {
    if (pending) return;
    if ((event as FocusEvent).relatedTarget === submit && !submit.disabled) return;
    applyFieldValidation(name);
  });
}
form.addEventListener('input', (event) => {
  saveDraft(form);
  updateMessageCounter();
  const target = event.target;
  if (
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) ||
    !isFieldName(target.name) ||
    form.elements.namedItem(target.name) !== target ||
    target.getAttribute('aria-invalid') !== 'true'
  ) {
    return;
  }
  if (
    applyFieldValidation(target.name) &&
    showingFieldSummary &&
    !form.querySelector('[aria-invalid="true"]')
  ) {
    clearStatus();
  }
});
form.addEventListener('reset', () => {
  clearRejectedValues();
  queueMicrotask(updateMessageCounter);
});
for (const link of document.querySelectorAll<HTMLAnchorElement>('[data-locale-link]')) {
  link.addEventListener('click', (event) => {
    if (link.dataset.localeLink === form.dataset.locale) return;
    if (pending) {
      event.preventDefault();
      inform(copy.localePending);
      status.focus();
      return;
    }
    const data = new FormData(form);
    if (!Object.keys(inquiryLimits).some((name) => data.get(name))) return;
    if (!saveDraft(form)) {
      event.preventDefault();
      report(copy.localeStorageUnavailable, 'error');
      status.focus();
    }
  });
}
function renderWidget() {
  if (!globals.turnstile) {
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.loadFailed, 'error');
    syncButton();
    return;
  }
  try {
    const slot = form.querySelector<HTMLElement>('[data-turnstile]')!;
    widget = globals.turnstile.render(slot, {
      sitekey: siteKey,
      // The fixed 300px "normal" widget overflows narrow phones (WCAG 1.4.10).
      ...(slot.clientWidth < 300 ? { size: 'compact' } : {}),
      action: 'product_inquiry',
      language: form.dataset.locale,
      callback: (value: string) => {
        token = value;
        verificationState = 'ready';
        verificationNote('');
        syncButton();
      },
      'expired-callback': () => {
        token = '';
        verificationState = 'expired';
        verificationNote(copy.turnstile.expired, 'warning');
        syncButton();
      },
      'error-callback': () => {
        token = '';
        verificationState = 'unavailable';
        verificationNote(copy.turnstile.unavailable, 'error');
        syncButton();
      },
      'timeout-callback': () => {
        token = '';
        verificationState = 'expired';
        verificationNote(copy.turnstile.expired, 'warning');
        syncButton();
      },
    });
    if (!token) verificationState = 'pending';
    // The widget is on screen and prompts for itself; only failures need words here.
    if (verification.textContent === copy.turnstile.loading) verificationNote('');
    syncButton();
  } catch {
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.unavailable, 'error');
    syncButton();
  }
}
if (!siteKey) verificationNote(copy.turnstile.unavailable, 'error');
else {
  verificationNote(copy.turnstile.loading);
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.defer = true;
  script.addEventListener('load', renderWidget);
  script.addEventListener('error', () => {
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.loadFailed, 'error');
    syncButton();
  });
  document.head.append(script);
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pending || Date.now() < cooldownUntil) return;
  clearErrors();
  const data = new FormData(form);
  const fullName = String(data.get('fullName') || '').trim();
  const email = String(data.get('email') || '').trim();
  const message = String(data.get('message') || '').trim();
  const submittedValues: Record<FieldName, string> = { fullName, email, message };
  let invalid = false;
  for (const name of fieldNames) {
    if (!applyFieldValidation(name)) invalid = true;
  }
  if (invalid) {
    report(copy.errors.fieldSummary, 'error');
    form.querySelector<HTMLElement>('[aria-invalid=true]')?.focus();
    return;
  }
  if (!token) {
    report(copy.errors.securitySummary, 'error');
    return;
  }
  clearRejectedValues();
  pending = true;
  // Announce the wait and keep focus off <body> while the button and fields are disabled.
  inform(copy.submitting);
  if (form.contains(document.activeElement)) status.focus();
  syncButton();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      actions.inquiry({
        fullName,
        email,
        message,
        website: String(data.get('website') || ''),
        turnstileToken: token,
        locale: form.dataset.locale as Locale,
        ...getAttributionSnapshot(),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('RESPONSE_UNKNOWN')), 30_000);
      }),
    ]);
    if (result.error) {
      if (isInputError(result.error)) {
        for (const name of fieldNames) {
          if (result.error.fields[name]) {
            rejectedValues[name] = submittedValues[name];
            fieldError(name, copy.errors[name].invalid);
          }
        }
        report(copy.errors.fieldSummary, 'error');
      } else if (result.error.message.startsWith('{')) {
        let recognized = false;
        try {
          const details: unknown = JSON.parse(result.error.message);
          if (
            details &&
            typeof details === 'object' &&
            'code' in details &&
            details.code === 'INQUIRY_VALIDATION_FAILED' &&
            'fields' in details &&
            Array.isArray(details.fields)
          ) {
            for (const name of fieldNames) {
              if (details.fields.includes(name)) {
                rejectedValues[name] = submittedValues[name];
                fieldError(name, copy.errors[name].invalid);
              }
            }
            report(copy.errors.fieldSummary, 'error');
            recognized = true;
          }
        } catch {
          /* Never render unrecognized server messages. */
        }
        if (!recognized) report(copy.unknown, 'error');
      } else if (result.error.message === 'RATE_LIMIT_EXCEEDED') {
        cooldownUntil = Date.now() + 60_000;
        report(copy.errors.rateLimitSummary, 'error');
        setTimeout(() => {
          if (!pending && Date.now() >= cooldownUntil) {
            report(copy.errors.rateLimitReady, 'success');
            syncButton();
          }
        }, 60_000);
      } else if (result.error.message === 'TURNSTILE_UNAVAILABLE')
        report(copy.turnstile.unavailable, 'error');
      else if (result.error.message.startsWith('TURNSTILE_'))
        report(copy.errors.securitySummary, 'error');
      else if (result.error.message === 'INQUIRY_VALIDATION_FAILED')
        report(copy.errors.fieldSummary, 'error');
      else report(copy.unknown, 'error');
    } else if (
      result.data?.success === true &&
      typeof result.data.referenceId === 'string' &&
      /^INQ-[A-Za-z0-9-]+$/.test(result.data.referenceId)
    ) {
      report(`${copy.success} ${copy.referenceLabel}: ${result.data.referenceId}`, 'success');
      form.reset();
      updateMessageCounter();
      clearDraft();
      document.dispatchEvent(new Event('inquiry:accepted'));
    } else report(copy.unknown, 'error');
  } catch {
    report(copy.unknown, 'error');
  } finally {
    if (timer) clearTimeout(timer);
    pending = false;
    resetVerification();
    (form.querySelector<HTMLElement>('[aria-invalid=true]') || status).focus();
  }
});
syncButton();
