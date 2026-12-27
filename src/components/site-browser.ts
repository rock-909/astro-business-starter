import { applyAttributionConsent } from './attribution';
import { storedConsent } from './consent-record.js';

type Consent = { necessary: true; analytics: boolean; advertising: boolean };
const denied: Consent = { necessary: true, analytics: false, advertising: false };
let choice = { ...denied };
const banner = document.querySelector<HTMLElement>('[data-cookie-banner]')!;
const mainContent = document.querySelector<HTMLElement>('#main-content');
const siteHeader = document.querySelector<HTMLElement>('[data-site-header]');
const choices = document.querySelector<HTMLElement>('#cookie-category-choices')!;
const customize = document.querySelector<HTMLButtonElement>('[data-consent-customize]')!;
const analytics = document.querySelector<HTMLInputElement>('[data-consent-analytics]')!;
const advertising = document.querySelector<HTMLInputElement>('[data-consent-advertising]')!;
const gaId = document.body.dataset.gaId || '';
// Language suggestion bars above the header (see syncLanguageSuggestion below).
const suggestions = [...document.querySelectorAll<HTMLElement>('[data-language-suggestion]')];
const pageLocale = document.body.dataset.locale!;
// The page's hreflang alternates are the languages it really exists in (404 pages have none).
const pageLocales = [
  ...document.head.querySelectorAll<HTMLLinkElement>('link[rel="alternate"][hreflang]'),
]
  .map((link) => link.hreflang)
  .filter((tag) => tag !== 'x-default');
let gaInitialized = false;
const globals = window as unknown as Record<string, unknown>;
let gtag: ((...args: unknown[]) => void) | undefined;
// The control that reopened the card, so a choice can hand keyboard focus back to it.
let opener: HTMLElement | null = null;
let chosenLocale: string | null = null;

function signals(consent: Consent) {
  return {
    analytics_storage: consent.analytics ? 'granted' : 'denied',
    ad_storage: consent.advertising ? 'granted' : 'denied',
    ad_user_data: consent.advertising ? 'granted' : 'denied',
    ad_personalization: consent.advertising ? 'granted' : 'denied',
  };
}
function applyConsent(consent: Consent) {
  choice = consent;
  applyAttributionConsent(consent);
  if (!gaId || document.body.dataset.production !== 'true') return;
  globals[`ga-disable-${gaId}`] = !consent.analytics;
  if (!consent.analytics) {
    const labels = location.hostname.split('.');
    const domains = ['', ...labels.map((_, index) => `; domain=${labels.slice(index).join('.')}`)];
    for (const name of ['_ga', `_ga_${gaId.replace(/^G-/, '')}`])
      for (const domain of domains)
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domain}`;
  }
  if (gaInitialized) gtag?.('consent', 'update', signals(consent));
  if ((!consent.analytics && !consent.advertising) || gaInitialized) return;
  const dataLayer: unknown[] = Array.isArray(globals.dataLayer) ? globals.dataLayer : [];
  globals.dataLayer = dataLayer;
  gtag = function (..._args: unknown[]) {
    // eslint-disable-next-line prefer-rest-params -- gtag.js reads only the Arguments object
    dataLayer.push(arguments);
  };
  globals.gtag = gtag;
  gtag('consent', 'default', signals(denied));
  gtag('consent', 'update', signals(consent));
  gtag('js', new Date());
  const referrer = document.referrer ? new URL(document.referrer) : null;
  gtag('config', gaId, {
    page_path: location.pathname,
    page_location: `${location.origin}${location.pathname}`,
    page_referrer: referrer ? `${referrer.origin}${referrer.pathname}` : '',
    send_page_view: consent.analytics,
  });
  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`;
  script.dataset.analytics = 'true';
  document.head.append(script);
  gaInitialized = true;
}
function loadConsent(): Consent | null {
  try {
    const stored: Consent | null = storedConsent(localStorage.getItem('cookie-consent'));
    if (stored) return stored;
    localStorage.removeItem('cookie-consent');
  } catch {
    /* Optional storage remains fail-closed. */
  }
  return null;
}
function focusWithoutScroll(element: HTMLElement | null) {
  if (!element?.isConnected) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}
function firstVisibleHeaderControl(): HTMLElement | null {
  if (!siteHeader) return null;
  for (const control of siteHeader.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), summary, [tabindex]',
  )) {
    if (control.tabIndex < 0) continue;
    if (control.closest('[hidden], [inert], dialog:not([open])')) continue;
    if (control.getClientRects().length === 0) continue;
    if (getComputedStyle(control).visibility === 'hidden') continue;
    return control;
  }
  return null;
}
function focusContinuation(preferred?: HTMLElement | null) {
  if (focusWithoutScroll(preferred ?? null)) return;
  focusWithoutScroll(mainContent);
}
function syncConsent() {
  const stored = loadConsent();
  applyConsent(stored || { ...denied });
  const willHide = !!stored;
  const hadFocus = willHide && banner.contains(document.activeElement);
  banner.hidden = willHide;
  // pre-paint.js settled the card by the same rule; from here the hidden attribute decides.
  delete document.documentElement.dataset.consentPending;
  analytics.checked = stored?.analytics || false;
  advertising.checked = stored?.advertising || false;
  if (hadFocus) {
    if (opener?.isConnected) opener.focus();
    else focusContinuation();
  }
  if (willHide) opener = null;
}
function choose(consent: Consent) {
  try {
    localStorage.setItem(
      'cookie-consent',
      JSON.stringify({ consent, updatedAt: new Date().toISOString(), version: 3 }),
    );
  } catch {
    /* The choice still applies to this document. */
  }
  applyConsent(consent);
  const hadFocus = banner.contains(document.activeElement);
  banner.hidden = true;
  if (hadFocus) {
    if (opener?.isConnected) opener.focus();
    else focusContinuation();
  }
  opener = null;
}
function reopen(trigger?: HTMLElement) {
  if (trigger) opener = trigger;
  else if (
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
  )
    opener = document.activeElement;
  try {
    localStorage.removeItem('cookie-consent');
  } catch {
    /* Withdrawal still applies in this tab. */
  }
  applyConsent({ ...denied });
  analytics.checked = false;
  advertising.checked = false;
  choices.hidden = true;
  customize.setAttribute('aria-expanded', 'false');
  banner.hidden = false;
  customize.focus();
}
document
  .querySelector('[data-consent-accept]')
  ?.addEventListener('click', () =>
    choose({ necessary: true, analytics: true, advertising: true }),
  );
document
  .querySelector('[data-consent-reject]')
  ?.addEventListener('click', () => choose({ ...denied }));
document
  .querySelector('[data-consent-save]')
  ?.addEventListener('click', () =>
    choose({ necessary: true, analytics: analytics.checked, advertising: advertising.checked }),
  );
customize.addEventListener('click', () => {
  choices.hidden = !choices.hidden;
  customize.setAttribute('aria-expanded', String(!choices.hidden));
});
document.querySelectorAll<HTMLElement>('[data-open-consent]').forEach((button) => {
  button.addEventListener('click', () => reopen(button));
});
window.addEventListener('cookie-consent:open', () => reopen());
window.addEventListener('storage', (event) => {
  if (event.key === null || event.key === 'cookie-consent') syncConsent();
});
syncConsent();
// Publish the card's footprint so CSS can keep focused controls scrolled above it.
function syncBannerSpace() {
  const sticky = getComputedStyle(banner).position === 'sticky';
  document.documentElement.style.setProperty(
    '--cookie-banner-space',
    sticky ? `${banner.offsetHeight + 24}px` : '0px',
  );
}
const bannerFlowQueries = [
  '(max-height: 480px)',
  '(max-width: 359.98px) and (max-height: 600px)',
].map((query) => window.matchMedia(query));
syncBannerSpace();
new ResizeObserver(syncBannerSpace).observe(banner);
for (const query of bannerFlowQueries) query.addEventListener('change', syncBannerSpace);
window.addEventListener('resize', syncBannerSpace);

const themeSwitcher = document.querySelector<HTMLElement>('[data-theme-switcher]')!;
const themeButtons = [...themeSwitcher.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')];
// A first visit follows the system theme; visitors can still choose light or dark.
function applyTheme(theme: string) {
  // Swap every colour at once instead of letting links and buttons fade through their transition.
  const root = document.documentElement;
  root.classList.add('theme-switching');
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
  for (const button of themeButtons)
    button.setAttribute('aria-pressed', String(button.dataset.themeChoice === theme));
  void getComputedStyle(root).color;
  requestAnimationFrame(() => root.classList.remove('theme-switching'));
}
function syncTheme() {
  let theme = 'system';
  try {
    theme = localStorage.getItem('theme') || 'system';
  } catch {
    /* System is the default. */
  }
  if (!['light', 'dark', 'system'].includes(theme)) theme = 'system';
  applyTheme(theme);
}
for (const button of themeButtons)
  button.addEventListener('click', () => {
    const theme = button.dataset.themeChoice!;
    try {
      localStorage.setItem('theme', theme);
    } catch {
      /* Preference still applies in this document. */
    }
    applyTheme(theme);
  });
window.addEventListener('storage', (event) => {
  if (event.key === null || event.key === 'theme') syncTheme();
});
syncTheme();

// Language suggestion: when the browser prefers another registered language that this page
// also exists in, a bar above the header offers it. pre-paint.js makes the same choice before
// first paint; from here the hidden attribute decides.
function rememberLocale(locale: string) {
  chosenLocale = locale;
  try {
    localStorage.setItem('preferred-locale', locale);
  } catch {
    /* Without storage the choice is only not remembered. */
  }
}
function matchLocale(tag: string) {
  const browserTag = tag.toLowerCase();
  // Exact (en), then a browser region of a site language (es-MX → es), then a bare browser
  // language for a site region (pt → pt-BR). Regions are never swapped for one another.
  return (
    pageLocales.find((locale) => locale.toLowerCase() === browserTag) ??
    pageLocales.find((locale) => browserTag.startsWith(`${locale.toLowerCase()}-`)) ??
    pageLocales.find(
      (locale) => !browserTag.includes('-') && locale.toLowerCase().split('-')[0] === browserTag,
    )
  );
}
function preferredLocale() {
  if (chosenLocale) return chosenLocale;
  try {
    const remembered = localStorage.getItem('preferred-locale');
    if (remembered && pageLocales.includes(remembered)) return remembered;
  } catch {
    /* Fall back to the browser languages. */
  }
  const { languages, language } = navigator;
  for (const tag of languages?.length ? languages : [language]) {
    const locale = matchLocale(tag);
    if (locale) return locale;
  }
  return null;
}
function syncLanguageSuggestion() {
  const preferred = preferredLocale();
  let hadFocus = false;
  for (const suggestion of suggestions) {
    const shouldHide =
      preferred === pageLocale || suggestion.dataset.languageSuggestion !== preferred;
    if (shouldHide && suggestion.contains(document.activeElement)) hadFocus = true;
    suggestion.hidden = shouldHide;
  }
  delete document.documentElement.dataset.languageSuggest;
  if (hadFocus) focusContinuation(firstVisibleHeaderControl());
}
for (const button of document.querySelectorAll('[data-language-dismiss]'))
  button.addEventListener('click', () => {
    rememberLocale(pageLocale);
    syncLanguageSuggestion();
  });
// Choosing a language anywhere (header or bar) remembers it, so the bar does not offer the
// language just left. Listening on the document runs after the links' own handlers, which
// cancel the switch while an inquiry is pending.
document.addEventListener('click', (event) => {
  const link =
    event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>('[data-locale-link]')
      : null;
  if (link && !event.defaultPrevented) rememberLocale(link.dataset.localeLink!);
});
window.addEventListener('storage', (event) => {
  if (event.key !== null && event.key !== 'preferred-locale') return;
  chosenLocale = null;
  syncLanguageSuggestion();
});
syncLanguageSuggestion();

// Only preserve query/hash on real pages that exist across locales; 404 links go to a clean home URL.
if (pageLocales.length > 0) {
  for (const link of document.querySelectorAll<HTMLAnchorElement>('[data-locale-link]')) {
    const updateTarget = () => {
      const target = new URL(link.href);
      target.search = location.search;
      target.hash = location.hash;
      link.href = target.href;
    };
    updateTarget();
    // Read the current location for keyboard, primary, middle and context-menu activation.
    for (const event of ['click', 'auxclick', 'contextmenu'])
      link.addEventListener(event, updateTarget);
  }
}
document.addEventListener('inquiry:accepted', () => {
  if (choice.analytics) gtag?.('event', 'generate_lead', { event_category: 'lead' });
});
document.addEventListener('click', (event) => {
  if (!choice.analytics || !(event.target instanceof Element)) return;
  const href = event.target.closest('a')?.getAttribute('href') || '';
  const channel = /^mailto:/i.test(href)
    ? 'email'
    : /^tel:/i.test(href)
      ? 'phone'
      : /^https:\/\/wa\.me\//i.test(href)
        ? 'whatsapp'
        : null;
  if (channel) gtag?.('event', 'contact_click', { event_category: 'lead', channel });
});
