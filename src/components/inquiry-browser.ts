import { actions, isInputError } from 'astro:actions';
import { getAttributionSnapshot } from './attribution';
import { saveDraft, saveDraftValues, restoreDraft, clearDraft } from './inquiry-draft';
import { inquiryLimits, isValidBuyerEmail } from '../lib/inquiry-limits';
import type { Locale } from '../site-routes';
import type { Messages } from '../site';

type Copy = Messages['inquiry']['form'];
type FieldName = 'fullName' | 'email' | 'message';
type VerificationState = 'loading' | 'pending' | 'ready' | 'expired' | 'unavailable';
type StatusOwner = 'none' | 'field-summary' | 'rate-limit' | 'other';
const fieldNames: readonly FieldName[] = ['fullName', 'email', 'message'];
const messageWarningThreshold = 1800;
function isFieldName(name: string): name is FieldName {
  return fieldNames.includes(name as FieldName);
}
interface Turnstile {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
  remove?(id: string): void;
}
const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TURNSTILE_LOAD_TIMEOUT_MS = 10_000;
const TURNSTILE_READY_TIMEOUT_MS = 10_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const globals = window as unknown as { turnstile?: Turnstile };
const form = document.querySelector<HTMLFormElement>('[data-inquiry-form]')!;
const copy: Copy = JSON.parse(form.dataset.copy!);
const locale = (form.dataset.locale || 'en') as Locale;
const numberFormat = new Intl.NumberFormat(locale);
const submit = form.querySelector<HTMLButtonElement>('[data-submit]')!;
const submitLabel = submit.querySelector<HTMLElement>('[data-submit-label]')!;
const submitHelper = form.querySelector<HTMLElement>('[data-submit-helper]')!;
const draftNotice = form.querySelector<HTMLElement>('[data-draft-notice]');
const draftError = form.querySelector<HTMLElement>('[data-draft-error]');
const discardDraftButton = form.querySelector<HTMLButtonElement>('[data-draft-discard]');
const messageCounter = form.querySelector<HTMLElement>('[data-message-counter]')!;
const status = form.querySelector<HTMLElement>('[data-form-status]')!;
const turnstileSlot = form.querySelector<HTMLElement>('[data-turnstile]')!;
const verification = form.querySelector<HTMLElement>('[data-verification-status]')!;
const recovery = form.querySelector<HTMLElement>('[data-turnstile-recovery]');
const retryButton = form.querySelector<HTMLButtonElement>('[data-turnstile-retry]');
const fallbackNote = form.querySelector<HTMLElement>('[data-turnstile-fallback]');
const siteKey = form.dataset.siteKey || '';
let token = '';
let widget: string | undefined;
let attemptId = 0;
let cycleId = 0;
let cycleSettled = false;
let loadTimer: ReturnType<typeof setTimeout> | undefined;
let readyTimer: ReturnType<typeof setTimeout> | undefined;
let activeScript: HTMLScriptElement | undefined;
let pending = false;
let cooldownActive = false;
let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
let statusOwner: StatusOwner = 'none';
let submitAttempted = false;
let verificationState: VerificationState = siteKey ? 'loading' : 'unavailable';
const interactedFields = new Set<FieldName>();
const rejectedValues: Partial<Record<FieldName, string>> = {};
const untouchedRestored: Partial<Record<FieldName, string>> = {};
function clearRejectedValues() {
  for (const name of fieldNames) delete rejectedValues[name];
}
function clearUntouchedRestored() {
  for (const name of fieldNames) delete untouchedRestored[name];
}
function fieldControl(name: FieldName): HTMLInputElement | HTMLTextAreaElement {
  return form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
}
function disabledReason(): string {
  if (pending) return '';
  if (cooldownActive) return copy.submitHelper.cooldown;
  if (!token) {
    if (verificationState === 'loading') return copy.submitHelper.verificationLoading;
    if (verificationState === 'unavailable') return copy.submitHelper.verificationUnavailable;
    if (verificationState === 'expired') return copy.submitHelper.verificationExpired;
    return copy.submitHelper.verificationRequired;
  }
  return '';
}
function clearDraftDiscardError() {
  if (draftNotice) delete draftNotice.dataset.state;
  if (draftError) draftError.replaceChildren();
  discardDraftButton?.removeAttribute('aria-describedby');
}
function showDraftDiscardError() {
  if (draftNotice) draftNotice.dataset.state = 'error';
  if (!draftError || !copy.draft) return;
  const prefix = document.createElement('strong');
  prefix.textContent = copy.statusPrefix.error;
  const detail = copy.draft.discardFailed ?? copy.draft.discard;
  draftError.replaceChildren(prefix, ` ${detail}`);
  discardDraftButton?.setAttribute('aria-describedby', draftError.id);
}
function setDraftNoticeVisible(visible: boolean) {
  if (!visible) clearDraftDiscardError();
  if (draftNotice) draftNotice.hidden = !visible;
}
function retireDraftNotice() {
  clearUntouchedRestored();
  setDraftNoticeVisible(false);
}
function canSubmitNow(): boolean {
  return !pending && !cooldownActive && Boolean(token);
}
function syncButton() {
  submit.disabled = !canSubmitNow();
  submitLabel.textContent = pending ? copy.submitting : copy.submit;
  const helper = submit.disabled ? disabledReason() : '';
  submitHelper.textContent = helper;
  if (helper) submit.setAttribute('aria-describedby', submitHelper.id);
  else submit.removeAttribute('aria-describedby');
  form.setAttribute('aria-busy', String(pending));
  if (retryButton) retryButton.disabled = pending;
  if (discardDraftButton) discardDraftButton.disabled = pending;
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
function verificationUnavailableMessage(): string {
  for (const candidate of [
    copy.errors.verificationUnavailable,
    copy.submitHelper.verificationUnavailable,
    copy.errors.securitySummary,
  ]) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return copy.errors.securitySummary;
}
function report(
  text: string,
  state: 'error' | 'warning' | 'success',
  owner: Exclude<StatusOwner, 'none'> = 'other',
) {
  const prefix = document.createElement('strong');
  prefix.textContent = copy.statusPrefix[state];
  status.replaceChildren(prefix, ` ${text}`);
  status.dataset.state = state;
  statusOwner = owner;
}
// The status box takes the reference site's four tones; the text prefix carries the
// outcome for success, warning and error without relying on colour.
function inform(text: string, owner: Exclude<StatusOwner, 'none'> = 'other') {
  status.textContent = text;
  status.dataset.state = 'info';
  statusOwner = owner;
}
function clearStatus() {
  status.replaceChildren();
  delete status.dataset.state;
  statusOwner = 'none';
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
function armReadyTimeout(currentAttempt: number, currentCycle: number) {
  readyTimer = setTimeout(() => {
    if (currentAttempt !== attemptId || currentCycle !== cycleId || cycleSettled) return;
    readyTimer = undefined;
    token = '';
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.unavailable, 'error');
    setRecoveryVisible(true);
    syncButton();
  }, TURNSTILE_READY_TIMEOUT_MS);
}
function resetVerification() {
  clearTurnstileTimers();
  token = '';
  if (!siteKey) {
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.unavailable, 'error');
    setRecoveryVisible(false, true);
    syncButton();
    return;
  }
  if (widget === undefined || !globals.turnstile) {
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.unavailable, 'error');
    setRecoveryVisible(true);
    syncButton();
    return;
  }
  const currentAttempt = attemptId;
  cycleId += 1;
  const currentCycle = cycleId;
  cycleSettled = false;
  verificationState = 'pending';
  setRecoveryVisible(false);
  verificationNote('');
  try {
    globals.turnstile.reset(widget);
    if (!cycleSettled) {
      syncButton();
      armReadyTimeout(currentAttempt, currentCycle);
    }
  } catch {
    clearTurnstileTimers();
    token = '';
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.unavailable, 'error');
    setRecoveryVisible(true);
    syncButton();
  }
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
const restoredDraft = restoreDraft(form);
for (const name of fieldNames) {
  if (restoredDraft[name] !== undefined) untouchedRestored[name] = restoredDraft[name];
}
setDraftNoticeVisible(fieldNames.some((name) => untouchedRestored[name] !== undefined));
updateMessageCounter();
discardDraftButton?.addEventListener('click', () => {
  if (pending) return;
  const fieldsToClear: FieldName[] = [];
  for (const name of fieldNames) {
    const restoredValue = untouchedRestored[name];
    if (restoredValue === undefined) continue;
    const control = fieldControl(name);
    if (control.value !== restoredValue) {
      delete untouchedRestored[name];
      continue;
    }
    fieldsToClear.push(name);
  }
  const nextValues = Object.fromEntries(
    fieldNames.map((name) => [name, fieldsToClear.includes(name) ? '' : fieldControl(name).value]),
  ) as Record<FieldName, string>;
  const hasRemaining = fieldNames.some((name) => nextValues[name].trim());
  const cleared = hasRemaining ? saveDraftValues(nextValues) : clearDraft();
  if (!cleared) {
    showDraftDiscardError();
    discardDraftButton.focus();
    return;
  }
  let firstCleared: HTMLInputElement | HTMLTextAreaElement | null = null;
  for (const name of fieldsToClear) {
    const control = fieldControl(name);
    control.value = '';
    clearFieldError(name);
    interactedFields.delete(name);
    delete rejectedValues[name];
    delete untouchedRestored[name];
    if (!firstCleared) firstCleared = control;
  }
  if (!hasRemaining && !form.querySelector('[aria-invalid="true"]')) submitAttempted = false;
  updateMessageCounter();
  if (statusOwner === 'field-summary' && !form.querySelector('[aria-invalid="true"]'))
    clearStatus();
  setDraftNoticeVisible(false);
  (firstCleared ?? fieldControl('fullName')).focus();
});
for (const name of fieldNames) {
  fieldControl(name).addEventListener('blur', (event) => {
    if (pending) return;
    if ((event as FocusEvent).relatedTarget === submit && !submit.disabled) return;
    const control = fieldControl(name);
    if (
      !interactedFields.has(name) &&
      !submitAttempted &&
      control.value.trim().length === 0 &&
      control.getAttribute('aria-invalid') !== 'true' &&
      rejectedValues[name] === undefined
    ) {
      return;
    }
    applyFieldValidation(name);
  });
}
function inquiryFieldFromEvent(
  target: EventTarget | null,
): HTMLInputElement | HTMLTextAreaElement | null {
  if (
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) ||
    !isFieldName(target.name) ||
    form.elements.namedItem(target.name) !== target
  ) {
    return null;
  }
  return target;
}
form.addEventListener('input', (event) => {
  const target = inquiryFieldFromEvent(event.target);
  if (target) {
    interactedFields.add(target.name as FieldName);
    delete untouchedRestored[target.name as FieldName];
    setDraftNoticeVisible(false);
  }
  saveDraft(form);
  if (!fieldNames.some((name) => fieldControl(name).value.trim())) {
    retireDraftNotice();
  }
  updateMessageCounter();
  if (!target || target.getAttribute('aria-invalid') !== 'true') {
    return;
  }
  if (
    applyFieldValidation(target.name as FieldName) &&
    statusOwner === 'field-summary' &&
    !form.querySelector('[aria-invalid="true"]')
  ) {
    clearStatus();
  }
});
form.addEventListener('change', (event) => {
  const target = inquiryFieldFromEvent(event.target);
  if (!target) return;
  interactedFields.add(target.name as FieldName);
  delete untouchedRestored[target.name as FieldName];
  setDraftNoticeVisible(false);
  updateMessageCounter();
});
form.addEventListener('reset', () => {
  interactedFields.clear();
  submitAttempted = false;
  clearRejectedValues();
  clearUntouchedRestored();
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
    verificationState = 'unavailable';
    verificationNote(copy.turnstile.loadFailed, 'error');
    setRecoveryVisible(true);
    syncButton();
    if (consumeFocusHandoff()) verification.focus();
    return;
  }
  cycleId += 1;
  const currentCycle = cycleId;
  cycleSettled = false;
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
        cycleSettled = true;
        clearTurnstileTimers();
        token = value;
        verificationState = 'ready';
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
        cycleSettled = true;
        clearTurnstileTimers();
        if (!token) verificationState = 'pending';
        const hadRecoveryFocus = setRecoveryVisible(false);
        syncButton();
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
        cycleSettled = true;
        clearTurnstileTimers();
        token = '';
        verificationState = 'expired';
        const hadRecoveryFocus = setRecoveryVisible(false);
        const hadFocus = consumeFocusHandoff(hadRecoveryFocus);
        verificationNote(copy.turnstile.expired, 'warning');
        syncButton();
        if (hadFocus) verification.focus();
      },
      'error-callback': () => {
        if (currentAttempt !== attemptId) return;
        cycleSettled = true;
        clearTurnstileTimers();
        token = '';
        verificationState = 'unavailable';
        verificationNote(copy.turnstile.unavailable, 'error');
        setRecoveryVisible(true);
        syncButton();
        if (consumeFocusHandoff()) verification.focus();
      },
      'timeout-callback': () => {
        if (currentAttempt !== attemptId) return;
        cycleSettled = true;
        clearTurnstileTimers();
        token = '';
        verificationState = 'expired';
        const hadRecoveryFocus = setRecoveryVisible(false);
        const hadFocus = consumeFocusHandoff(hadRecoveryFocus);
        verificationNote(copy.turnstile.expired, 'warning');
        syncButton();
        if (hadFocus) verification.focus();
      },
    });
    if (!cycleSettled) {
      if (!token) verificationState = 'pending';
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
      syncButton();
      armReadyTimeout(currentAttempt, currentCycle);
    }
  } catch {
    clearTurnstileTimers();
    token = '';
    verificationState = 'unavailable';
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
  verificationState = 'loading';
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
    verificationState = 'unavailable';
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
    verificationState = 'unavailable';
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
function focusCooldownRecoveryTarget() {
  if (!submit.disabled && tryFocusVisible(submit)) return;
  if (retryButton && !retryButton.disabled && tryFocusVisible(retryButton)) return;
  for (const name of fieldNames) {
    const field = fieldControl(name);
    if (!field.disabled && tryFocusVisible(field)) return;
  }
}
function startCooldown() {
  if (cooldownTimer !== undefined) clearTimeout(cooldownTimer);
  cooldownActive = true;
  cooldownTimer = setTimeout(() => {
    cooldownTimer = undefined;
    cooldownActive = false;
    if (!pending) {
      const shouldMoveFocus = statusOwner === 'rate-limit' && document.activeElement === status;
      if (statusOwner === 'rate-limit') clearStatus();
      syncButton();
      if (shouldMoveFocus) focusCooldownRecoveryTarget();
    }
  }, RATE_LIMIT_COOLDOWN_MS);
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pending || cooldownActive) return;
  submitAttempted = true;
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
    report(copy.errors.fieldSummary, 'error', 'field-summary');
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
        report(copy.errors.fieldSummary, 'error', 'field-summary');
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
            report(copy.errors.fieldSummary, 'error', 'field-summary');
            recognized = true;
          }
        } catch {
          /* Never render unrecognized server messages. */
        }
        if (!recognized) report(copy.unknown, 'warning');
      } else if (result.error.message === 'RATE_LIMIT_EXCEEDED') {
        startCooldown();
        report(copy.errors.rateLimitSummary, 'error', 'rate-limit');
      } else if (result.error.message === 'TURNSTILE_UNAVAILABLE')
        report(verificationUnavailableMessage(), 'error');
      else if (result.error.message.startsWith('TURNSTILE_'))
        report(copy.errors.securitySummary, 'error');
      else if (result.error.message === 'INQUIRY_VALIDATION_FAILED')
        report(copy.errors.fieldSummary, 'error', 'field-summary');
      else report(copy.unknown, 'warning');
    } else if (
      result.data?.success === true &&
      typeof result.data.referenceId === 'string' &&
      /^INQ-[A-Za-z0-9-]+$/.test(result.data.referenceId)
    ) {
      report(`${copy.success} ${copy.referenceLabel}: ${result.data.referenceId}`, 'success');
      form.reset();
      updateMessageCounter();
      clearDraft();
      retireDraftNotice();
      document.dispatchEvent(new Event('inquiry:accepted'));
    } else report(copy.unknown, 'warning');
  } catch {
    report(copy.unknown, 'warning');
  } finally {
    if (timer) clearTimeout(timer);
    pending = false;
    resetVerification();
    (form.querySelector<HTMLElement>('[aria-invalid=true]') || status).focus();
  }
});
syncButton();
