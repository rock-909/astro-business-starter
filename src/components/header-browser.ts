export {};
// Header interactions, rebuilt on native elements after the reference site's React menus.
// Without this script the language menu and phone menu still open as plain <details>,
// and a submenu panel shows while its button is hovered or focused.
const header = document.querySelector<HTMLElement>('[data-site-header]')!;
const desktop = matchMedia('(min-width: 52.5em)');
const breakpointListeners: Array<(matches: boolean) => void> = [];
const headerResizeListeners: Array<() => void> = [];
let isDesktop = desktop.matches;
const syncHeaderOffset = () => {
  const height = Math.ceil(header.getBoundingClientRect().height);
  if (height > 0) document.documentElement.style.setProperty('--header-offset', `${height}px`);
};
const syncBreakpoint = () => {
  if (desktop.matches === isDesktop) return;
  isDesktop = desktop.matches;
  for (const listener of breakpointListeners) listener(isDesktop);
};
const syncHeaderMetrics = () => {
  syncHeaderOffset();
  syncBreakpoint();
  for (const listener of headerResizeListeners) listener();
};
syncHeaderOffset();
desktop.addEventListener('change', syncHeaderMetrics);
if (typeof ResizeObserver === 'function') new ResizeObserver(syncHeaderMetrics).observe(header);
const isTouch = (event: PointerEvent) => event.pointerType === 'touch';
const focusMobileOpener = () => {
  const mobileOpener = header.querySelector<HTMLElement>('[data-mobile-open]');
  if (mobileOpener && !mobileOpener.hidden) mobileOpener.focus();
  else header.querySelector<HTMLElement>('[data-mobile-fallback] > summary')?.focus();
};
const focusDesktopControl = () => {
  const target = header.querySelector<HTMLElement>(
    '.header-nav a, .header-nav button, .header-cta',
  );
  if (target?.checkVisibility()) target.focus();
};

/* Desktop submenus: the WAI-ARIA disclosure pattern, timed like the reference site. */
const HOVER_OPEN_DELAY_MS = 100;
const HOVER_CLOSE_DELAY_MS = 150;
const list = header.querySelector<HTMLUListElement>('[data-header-nav]');
if (list) {
  const triggers = [...list.querySelectorAll<HTMLButtonElement>('[data-nav-trigger]')];
  const panel = (key: string) => document.getElementById(`header-nav-panel-${key}`)!;
  let openKey: string | null = null;
  let openedByPointer = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => clearTimeout(timer);
  const focusInPanel = () => Boolean(document.activeElement?.closest('[data-nav-panel]'));
  const syncPanelOffset = () => {
    if (openKey === null) {
      header.style.removeProperty('--nav-panel-offset');
      return;
    }
    const top = Math.max(0, Math.ceil(panel(openKey).getBoundingClientRect().top));
    header.style.setProperty('--nav-panel-offset', `${top}px`);
  };
  const render = () => {
    for (const trigger of triggers) {
      const open = trigger.dataset.navTrigger === openKey;
      trigger.setAttribute('aria-expanded', String(open));
      panel(trigger.dataset.navTrigger!).hidden = !open;
    }
    syncPanelOffset();
  };
  const open = (key: string, byPointer: boolean) => {
    openKey = key;
    openedByPointer = byPointer;
    render();
  };
  const close = () => {
    clearTimer();
    openKey = null;
    render();
  };
  const openAndFocusFirstLink = (key: string) => {
    clearTimer();
    open(key, false);
    panel(key).querySelector('a')?.focus();
  };
  render();
  header.dataset.navEnhanced = '';

  for (const item of list.querySelectorAll<HTMLElement>('[data-nav-menu]')) {
    const key = item.dataset.navMenu!;
    item.addEventListener('pointerenter', (event) => {
      if (isTouch(event)) return;
      clearTimer();
      if (openKey === key || focusInPanel()) return;
      // With another panel already open, switch at once instead of waiting.
      if (openKey !== null) open(key, true);
      else timer = setTimeout(() => open(key, true), HOVER_OPEN_DELAY_MS);
    });
    item.addEventListener('pointerleave', (event) => {
      if (isTouch(event)) return;
      clearTimer();
      if (openKey !== null)
        timer = setTimeout(() => {
          if (!focusInPanel()) close();
        }, HOVER_CLOSE_DELAY_MS);
    });
  }
  for (const trigger of triggers) {
    const key = trigger.dataset.navTrigger!;
    trigger.addEventListener('click', (event) => {
      clearTimer();
      // detail 0 is a keyboard Enter or Space: open and move focus to the first link.
      if (event.detail === 0) {
        if (openKey === key) close();
        else openAndFocusFirstLink(key);
        return;
      }
      // A click just after a hover opened the panel keeps it open; the next one closes it.
      if (openKey === key && openedByPointer) openedByPointer = false;
      else if (openKey === key) close();
      else open(key, false);
    });
  }
  const moveFocus = (items: HTMLElement[], current: HTMLElement, key: string) => {
    const index = items.indexOf(current);
    const last = items.length - 1;
    const next = (
      {
        ArrowDown: Math.min(index + 1, last),
        ArrowRight: Math.min(index + 1, last),
        ArrowUp: Math.max(index - 1, 0),
        ArrowLeft: Math.max(index - 1, 0),
        Home: 0,
        End: last,
      } as Record<string, number>
    )[key];
    if (index < 0 || next === undefined) return false;
    items[next]?.focus();
    return true;
  };
  list.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement;
    if (
      event.key === 'Escape' &&
      !event.defaultPrevented &&
      openKey !== null &&
      list.querySelector(`[data-nav-menu="${openKey}"]`)?.contains(target)
    ) {
      event.preventDefault();
      const key = openKey;
      close();
      list.querySelector<HTMLElement>(`[data-nav-trigger="${key}"]`)?.focus();
      return;
    }
    if (event.key === 'ArrowDown' && target.dataset.navTrigger) {
      event.preventDefault();
      openAndFocusFirstLink(target.dataset.navTrigger);
      return;
    }
    // Inside a panel Up/Down/Home/End walk its links; on the top row Left/Right walk the items.
    const inPanel = target.closest<HTMLElement>('[data-nav-panel]');
    const sideways = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const items = inPanel
      ? sideways
        ? []
        : [...inPanel.querySelectorAll<HTMLElement>('a')]
      : sideways
        ? [...list.querySelectorAll<HTMLElement>(':scope > li > :is(a, button)')]
        : [];
    if (moveFocus(items, target, event.key)) event.preventDefault();
  });
  list.addEventListener('focusin', (event) => {
    if ((event.target as Element).closest('[data-nav-trigger], [data-nav-panel]')) clearTimer();
  });
  // Focus leaving the navigation closes the panel so it never covers what comes next.
  list.addEventListener('focusout', (event) => {
    const next = event.relatedTarget as Node | null;
    if (next && !list.contains(next)) close();
  });
  list.addEventListener('click', (event) => {
    if ((event.target as Element).closest('[data-nav-panel] a')) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || openKey === null) return;
    event.preventDefault();
    close();
  });
  document.addEventListener('pointerdown', (event) => {
    if (openKey !== null && !list.contains(event.target as Node)) close();
  });
  breakpointListeners.push((matches) => {
    if (matches) return;
    const shouldFocusMobile = openKey !== null && !openedByPointer;
    close();
    if (shouldFocusMobile) focusMobileOpener();
  });
  headerResizeListeners.push(syncPanelOffset);
  addEventListener('resize', syncPanelOffset, { passive: true });
  addEventListener('scroll', syncPanelOffset, { passive: true });
}

/* Language menu: a <details> that also opens on hover and closes on Escape or outside. */
const LANGUAGE_CLOSE_DELAY_MS = 80;
for (const menu of header.querySelectorAll<HTMLDetailsElement>('[data-language-menu]')) {
  const summary = menu.querySelector('summary')!;
  const options = () => [...menu.querySelectorAll<HTMLElement>('a')];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let openedByPointer = false;
  const takeOverByKeyboard = () => {
    clearTimeout(timer);
    openedByPointer = false;
  };
  menu.addEventListener('pointerenter', (event) => {
    if (isTouch(event)) return;
    clearTimeout(timer);
    if (!menu.open) {
      openedByPointer = true;
      menu.open = true;
    }
  });
  menu.addEventListener('pointerleave', (event) => {
    if (isTouch(event)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!menu.contains(document.activeElement) || openedByPointer) menu.open = false;
    }, LANGUAGE_CLOSE_DELAY_MS);
  });
  summary.addEventListener('click', (event) => {
    clearTimeout(timer);
    // The click that follows a hover-open keeps the menu open instead of toggling it shut.
    if (menu.open && openedByPointer && event.detail !== 0) {
      event.preventDefault();
      openedByPointer = false;
      return;
    }
    openedByPointer = false;
  });
  menu.addEventListener('keydown', (event) => {
    takeOverByKeyboard();
    if (event.key === 'Escape' && !event.defaultPrevented && menu.open) {
      event.preventDefault();
      menu.open = false;
      summary.focus();
      return;
    }
    const items = options();
    if (!items.length) return;
    if (event.key === 'ArrowDown' && event.target === summary) {
      event.preventDefault();
      menu.open = true;
      items[0]!.focus();
      return;
    }
    const index = items.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    const next = (
      {
        ArrowDown: Math.min(index + 1, items.length - 1),
        ArrowUp: Math.max(index - 1, 0),
        Home: 0,
        End: items.length - 1,
      } as Record<string, number>
    )[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]!.focus();
  });
  menu.addEventListener('focusin', (event) => {
    if ((event.target as Element).closest('a')) takeOverByKeyboard();
  });
  menu.addEventListener('focusout', (event) => {
    const next = event.relatedTarget as Node | null;
    if (next && !menu.contains(next)) menu.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !menu.open) return;
    event.preventDefault();
    takeOverByKeyboard();
    menu.open = false;
  });
  document.addEventListener('pointerdown', (event) => {
    if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
  });
  breakpointListeners.push((matches) => {
    if (matches || !menu.open) return;
    clearTimeout(timer);
    const shouldFocusMobile = !openedByPointer;
    openedByPointer = false;
    menu.open = false;
    if (shouldFocusMobile) focusMobileOpener();
  });
  // A page restored from the back/forward cache comes back with the menu closed.
  addEventListener('pageshow', () => (menu.open = false));
}

/* Phone menu: the fallback <details> becomes a button that opens a modal side drawer. */
const fallback = header.querySelector<HTMLDetailsElement>('[data-mobile-fallback]');
const drawer = header.querySelector<HTMLDialogElement>('[data-mobile-drawer]');
const opener = header.querySelector<HTMLButtonElement>('[data-mobile-open]');
const body = header.querySelector<HTMLElement>('[data-mobile-drawer-body]');
const navigation = header.querySelector<HTMLElement>('#mobile-navigation');
if (fallback && drawer && body && opener && navigation && typeof drawer.showModal === 'function') {
  body.append(navigation);
  fallback.hidden = true;
  opener.hidden = false;
  const root = document.documentElement;
  let closing: ReturnType<typeof setTimeout> | undefined;
  const finishClose = () => {
    clearTimeout(closing);
    closing = undefined;
    drawer.removeEventListener('transitionend', onTransitionEnd);
    delete drawer.dataset.closing;
    if (drawer.open) drawer.close();
  };
  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target === drawer && event.propertyName === 'translate') finishClose();
  };
  // Slide out first, then close: browsers without discrete transitions (Firefox) would
  // otherwise drop the drawer at once instead of animating it away.
  const closeDrawer = () => {
    if (!drawer.open || closing !== undefined) return;
    delete drawer.dataset.instant;
    drawer.dataset.closing = '';
    drawer.addEventListener('transitionend', onTransitionEnd);
    const duration = parseFloat(getComputedStyle(drawer).transitionDuration) || 0;
    closing = setTimeout(finishClose, duration * 1000 + 50);
  };
  // Keyboard actions skip the slide: Enter on a button (a click with detail 0) and Escape
  // open and close the drawer at once.
  const closeAtOnce = () => {
    drawer.dataset.instant = '';
    finishClose();
  };
  opener.addEventListener('click', (event) => {
    if (closing !== undefined) finishClose();
    if (event.detail === 0) drawer.dataset.instant = '';
    else delete drawer.dataset.instant;
    drawer.showModal();
    opener.setAttribute('aria-expanded', 'true');
    root.classList.add('drawer-open');
  });
  drawer.addEventListener('close', () => {
    opener.setAttribute('aria-expanded', 'false');
    root.classList.remove('drawer-open');
  });
  header
    .querySelector('[data-mobile-close]')
    ?.addEventListener('click', (event) =>
      (event as MouseEvent).detail === 0 ? closeAtOnce() : closeDrawer(),
    );
  // Escape closes at once. Other close requests (a phone's back gesture) are cancelled so
  // the drawer slides out. Tab wraps around inside the drawer instead of leaving for the
  // browser's own controls.
  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeAtOnce();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...drawer.querySelectorAll<HTMLElement>('a[href], button, summary')].filter(
      (element) => element.checkVisibility(),
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  });
  drawer.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeDrawer();
  });
  // A press on the dimmed page outside the panel lands on the dialog itself.
  drawer.addEventListener('click', (event) => {
    if (event.target === drawer) closeDrawer();
  });
  // Close before the link's own handlers run, so one that keeps the visitor on this page
  // (a language switch waiting on an inquiry) can move focus out of the drawer.
  drawer.addEventListener(
    'click',
    (event) => {
      if ((event.target as Element).closest('a')) finishClose();
    },
    true,
  );
  breakpointListeners.push((matches) => {
    if (!matches || !drawer.open) return;
    finishClose();
    focusDesktopControl();
  });
  addEventListener('pageshow', finishClose);
}
