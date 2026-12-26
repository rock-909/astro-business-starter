import { actions, isInputError } from 'astro:actions';
import { getAttributionSnapshot } from './attribution';
import { saveDraft, restoreDraft, clearDraft } from './inquiry-draft';
import { inquiryLimits } from '../lib/inquiry-limits';
import type { Locale } from '../site-routes';
import type { Messages } from '../site';

type Copy = Messages['inquiry']['form'];
interface Turnstile {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
  remove?(id: string): void;
}
const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TURNSTILE_LOAD_TIMEOUT_MS = 10_000;
const TURNSTILE_READY_TIMEOUT_MS = 10_000;
const globals = window as unknown as { turnstile?: Turnstile };
const form = document.querySelector<HTMLFormElement>('[data-inquiry-form]')!;
const copy: Copy = JSON.parse(form.dataset.copy!);
const submit = form.querySelector<HTMLButtonElement>('[data-submit]')!;
const submitLabel = submit.querySelector<HTMLElement>('[data-submit-label]')!;
const status = form.querySelector<HTMLElement>('[data-form-status]')!;
const turnstileSlot = form.querySelector<HTMLElement>('[data-turnstile]')!;
const verification = form.querySelector<HTMLElement>('[data-verification-status]')!;
const recovery = form.querySelector<HTMLElement>('[data-turnstile-recovery]');
const retryButton = form.querySelector<HTMLButtonElement>('[data-turnstile-retry]');
const fallbackNote = form.querySelector<HTMLElement>('[data-turnstile-fallback]');
const siteKey = form.dataset.siteKey || '';
const hasFallbackEmail = form.dataset.hasFallbackEmail === 'true';
const unknownMessage = hasFallbackEmail
  ? `${copy.unknown} ${copy.unknownEmailSuffix}`
  : copy.unknown;
let token = '';
let widget: string | undefined;
let attemptId = 0;
let loadTimer: ReturnType<typeof setTimeout> | undefined;
let readyTimer: ReturnType<typeof setTimeout> | undefined;
let activeScript: HTMLScriptElement | undefined;
let pending = false;
let cooldownUntil = 0;
function syncButton() {
  submit.disabled = pending || !token || Date.now() < cooldownUntil;
  submitLabel.textContent = pending ? copy.submitting : copy.submit;
  form.setAttribute('aria-busy', String(pending));
  if (retryButton) retryButton.disabled = pending;
  for (const name of ['fullName', 'email', 'message'])
    (form.elements.namedItem(name) as HTMLInputElement).disabled = pending;
}
function report(text: string, state: 'error' | 'success') {
  const prefix = document.createElement('strong');
  prefix.textContent = copy.statusPrefix[state];
  status.replaceChildren(prefix, ` ${text}`);
  status.dataset.state = state;
}
// The status box takes the reference site's four tones; the text prefix carries the
// outcome for success and error without relying on colour.
function inform(text: string) {
  status.textContent = text;
  status.dataset.state = 'info';
}
// Failures read in the error colour, an expired check as a warning, progress stays grey.
function verificationNote(text: string, tone?: 'error' | 'warning') {
  verification.textContent = text;
  if (tone) verification.dataset.tone = tone;
  else delete verification.dataset.tone;
}
function clearTurnstileTimers() {
  if (loadTimer !== undefined) {
    clearTimeout(loadTimer);
    loadTimer = undefined;
  }
  if (readyTimer !== undefined) {
    clearTimeout(readyTimer);
    readyTimer = undefined;
  }
}
function setRecoveryVisible(showRetry: boolean, showFallback = showRetry): boolean {
  const hideRetry = !showRetry;
  const hideFallback = !showFallback;
  const hideContainer = !(showRetry || (showFallback && Boolean(fallbackNote)));
  const active = document.activeElement;
  const hadFocus =
    active instanceof Node &&
    ((hideRetry && Boolean(retryButton?.contains(active))) ||
      (hideFallback && Boolean(fallbackNote?.contains(active))) ||
      (hideContainer && Boolean(recovery?.contains(active))));
  if (retryButton) retryButton.hidden = hideRetry;
  if (fallbackNote) fallbackNote.hidden = hideFallback;
  if (recovery) recovery.hidden = hideContainer;
  return hadFocus;
}
function tryFocusVisible(element: HTMLElement | null | undefined): boolean {
  if (!element || !element.isConnected) return false;
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const style = getComputedStyle(element);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse'
  ) {
    return false;
  }
  if (element.getClientRects().length === 0) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  element.focus();
  return document.activeElement === element;
}
function focusVerificationRecoveryTarget() {
  if (!submit.disabled && tryFocusVisible(submit)) return;
  const widgetControls = turnstileSlot.querySelectorAll<HTMLElement>(
    'iframe, button:not(:disabled), [href], input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  );
  for (const control of widgetControls) {
    if (tryFocusVisible(control)) return;
  }
  if (retryButton && !retryButton.disabled && tryFocusVisible(retryButton)) return;
  const lastField = form.elements.namedItem('message') as HTMLTextAreaElement | null;
  if (lastField && !lastField.disabled) tryFocusVisible(lastField);
}
function removeWidget() {
  if (widget !== undefined) {
    try {
      globals.turnstile?.remove?.(widget);
    } catch {
      /* Best-effort cleanup before re-rendering. */
    }
    widget = undefined;
  }
  turnstileSlot.replaceChildren();
}
function resetVerification() {
  token = '';
  if (widget !== undefined) {
    try {
      globals.turnstile?.reset(widget);
    } catch {
      verificationNote(copy.turnstile.unavailable, 'error');
      setRecoveryVisible(true);
    }
  }
  syncButton();
}
function fieldError(name: 'fullName' | 'email' | 'message', text: string) {
  const field = form.elements.namedItem(name) as HTMLInputElement;
  const error = document.getElementById(`${name}-error`)!;
  field.setAttribute('aria-invalid', 'true');
  error.textContent = text;
  error.hidden = false;
}
function clearErrors() {
  for (const name of ['fullName', 'email', 'message']) {
    (form.elements.namedItem(name) as HTMLInputElement).removeAttribute('aria-invalid');
    document.getElementById(`${name}-error`)!.hidden = true;
  }
}
restoreDraft(form);
form.addEventListener('input', () => saveDraft(form));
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
function renderWidget(currentAttempt: number, handoffFocus = false) {
  if (currentAttempt !== attemptId) return;
  clearTurnstileTimers();
  let pendingFocusHandoff = handoffFocus;
  const consumeFocusHandoff = (hadLocalFocus = false) => {
    const shouldMove = pendingFocusHandoff || hadLocalFocus;
    pendingFocusHandoff = false;
    return shouldMove;
  };
  if (!globals.turnstile) {
    token = '';
    verificationNote(copy.turnstile.loadFailed, 'error');
    setRecoveryVisible(true);
    syncButton();
    if (consumeFocusHandoff()) verification.focus();
    return;
  }
  let lifecycleReceived = false;
  try {
    removeWidget();
    widget = globals.turnstile.render(turnstileSlot, {
      sitekey: siteKey,
      // The fixed 300px "normal" widget overflows narrow phones (WCAG 1.4.10).
      ...(turnstileSlot.clientWidth < 300 ? { size: 'compact' } : {}),
      action: 'product_inquiry',
      language: form.dataset.locale,
      callback: (value: string) => {
        if (currentAttempt !== attemptId) return;
        lifecycleReceived = true;
        clearTurnstileTimers();
        token = value;
        const hadRecoveryFocus = setRecoveryVisible(false);
        const hadFocus = consumeFocusHandoff(
          hadRecoveryFocus || document.activeElement === verification,
        );
        verificationNote('');
        syncButton();
        if (hadFocus) focusVerificationRecoveryTarget();
      },
      'before-interactive-callback': () => {
        if (currentAttempt !== attemptId) return;
        lifecycleReceived = true;
        clearTurnstileTimers();
        const hadRecoveryFocus = setRecoveryVisible(false);
        if (
          verification.dataset.tone === 'error' ||
          verification.textContent === copy.turnstile.loading
        ) {
          const hadFocus = consumeFocusHandoff(
            hadRecoveryFocus || document.activeElement === verification,
          );
          verificationNote('');
          if (hadFocus) focusVerificationRecoveryTarget();
        } else if (consumeFocusHandoff(hadRecoveryFocus)) {
          if (verification.textContent) verification.focus();
          else focusVerificationRecoveryTarget();
        }
      },
      'expired-callback': () => {
        if (currentAttempt !== attemptId) return;
        lifecycleReceived = true;
        clearTurnstileTimers();
        token = '';
        const hadRecoveryFocus = setRecoveryVisible(false);
        const hadFocus = consumeFocusHandoff(hadRecoveryFocus);
        verificationNote(copy.turnstile.expired, 'warning');
        syncButton();
        if (hadFocus) verification.focus();
      },
      'error-callback': () => {
        if (currentAttempt !== attemptId) return;
        lifecycleReceived = true;
        clearTurnstileTimers();
        token = '';
        verificationNote(copy.turnstile.unavailable, 'error');
        setRecoveryVisible(true);
        syncButton();
        if (consumeFocusHandoff()) verification.focus();
      },
      'timeout-callback': () => {
        if (currentAttempt !== attemptId) return;
        lifecycleReceived = true;
        clearTurnstileTimers();
        token = '';
        const hadRecoveryFocus = setRecoveryVisible(false);
        const hadFocus = consumeFocusHandoff(hadRecoveryFocus);
        verificationNote(copy.turnstile.expired, 'warning');
        syncButton();
        if (hadFocus) verification.focus();
      },
    });
    if (!lifecycleReceived) {
      // The widget is on screen and prompts for itself; only failures need words here.
      if (
        verification.textContent === copy.turnstile.loading ||
        verification.dataset.tone === 'error'
      ) {
        const hadFocus = consumeFocusHandoff(document.activeElement === verification);
        verificationNote('');
        if (hadFocus) focusVerificationRecoveryTarget();
      } else if (consumeFocusHandoff()) {
        if (verification.textContent) verification.focus();
        else focusVerificationRecoveryTarget();
      }
      readyTimer = setTimeout(() => {
        if (currentAttempt !== attemptId || lifecycleReceived) return;
        readyTimer = undefined;
        token = '';
        verificationNote(copy.turnstile.unavailable, 'error');
        setRecoveryVisible(true);
        syncButton();
      }, TURNSTILE_READY_TIMEOUT_MS);
    }
  } catch {
    clearTurnstileTimers();
    token = '';
    verificationNote(copy.turnstile.unavailable, 'error');
    setRecoveryVisible(true);
    syncButton();
    if (consumeFocusHandoff()) verification.focus();
  }
}
function startVerificationAttempt() {
  attemptId += 1;
  const currentAttempt = attemptId;
  clearTurnstileTimers();
  token = '';
  removeWidget();
  setRecoveryVisible(false);
  verificationNote(copy.turnstile.loading);
  syncButton();
  if (globals.turnstile) {
    renderWidget(currentAttempt);
    return;
  }
  activeScript?.remove();
  activeScript = undefined;
  const script = document.createElement('script');
  script.src =
    currentAttempt === 1
      ? TURNSTILE_SCRIPT_SRC
      : `${TURNSTILE_SCRIPT_SRC}&retry=${currentAttempt - 1}`;
  script.async = true;
  script.defer = true;
  activeScript = script;
  loadTimer = setTimeout(() => {
    if (currentAttempt !== attemptId) return;
    loadTimer = undefined;
    token = '';
    verificationNote(copy.turnstile.loadFailed, 'error');
    setRecoveryVisible(true);
    syncButton();
  }, TURNSTILE_LOAD_TIMEOUT_MS);
  script.addEventListener('load', () => {
    if (currentAttempt !== attemptId) return;
    clearTurnstileTimers();
    const hadRecoveryFocus = setRecoveryVisible(false);
    renderWidget(currentAttempt, hadRecoveryFocus);
  });
  script.addEventListener('error', () => {
    if (currentAttempt !== attemptId) return;
    clearTurnstileTimers();
    token = '';
    verificationNote(copy.turnstile.loadFailed, 'error');
    setRecoveryVisible(true);
    syncButton();
  });
  document.head.append(script);
}
retryButton?.addEventListener('click', () => {
  if (pending || !siteKey) return;
  const returnFocus = document.activeElement === retryButton;
  startVerificationAttempt();
  if (!returnFocus) return;
  if (verification.textContent) verification.focus();
  else focusVerificationRecoveryTarget();
});
if (!siteKey) {
  verificationNote(copy.turnstile.unavailable, 'error');
  setRecoveryVisible(false, true);
} else startVerificationAttempt();
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pending || Date.now() < cooldownUntil) return;
  clearErrors();
  const data = new FormData(form);
  const fullName = String(data.get('fullName') || '').trim();
  const email = String(data.get('email') || '').trim();
  const message = String(data.get('message') || '').trim();
  let invalid = false;
  if (!fullName) {
    fieldError('fullName', copy.errors.fullName.required);
    invalid = true;
  } else if (fullName.length > inquiryLimits.fullName) {
    fieldError('fullName', copy.errors.fullName.tooLong);
    invalid = true;
  }
  if (!email) {
    fieldError('email', copy.errors.email.required);
    invalid = true;
  } else if (email.length > inquiryLimits.email) {
    fieldError('email', copy.errors.email.tooLong);
    invalid = true;
  } else if (!(form.elements.namedItem('email') as HTMLInputElement).validity.valid) {
    fieldError('email', copy.errors.email.invalid);
    invalid = true;
  }
  if (message.length > inquiryLimits.message) {
    fieldError('message', copy.errors.message.tooLong);
    invalid = true;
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
        for (const name of ['fullName', 'email', 'message'] as const)
          if (result.error.fields[name]) fieldError(name, copy.errors[name].invalid);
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
            for (const name of ['fullName', 'email', 'message'] as const)
              if (details.fields.includes(name)) fieldError(name, copy.errors[name].invalid);
            report(copy.errors.fieldSummary, 'error');
            recognized = true;
          }
        } catch {
          /* Never render unrecognized server messages. */
        }
        if (!recognized) report(unknownMessage, 'error');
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
      else report(unknownMessage, 'error');
    } else if (
      result.data?.success === true &&
      typeof result.data.referenceId === 'string' &&
      /^INQ-[A-Za-z0-9-]+$/.test(result.data.referenceId)
    ) {
      report(`${copy.success} ${copy.referenceLabel}: ${result.data.referenceId}`, 'success');
      form.reset();
      clearDraft();
      document.dispatchEvent(new Event('inquiry:accepted'));
    } else report(unknownMessage, 'error');
  } catch {
    report(unknownMessage, 'error');
  } finally {
    if (timer) clearTimeout(timer);
    pending = false;
    resetVerification();
    (form.querySelector<HTMLElement>('[aria-invalid=true]') || status).focus();
  }
});
syncButton();
