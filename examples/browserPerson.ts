import { readPersonLink, writeChatPerson } from '../src/personLink';
import { writeBrowserRememberedSubmitterDisplayName } from '../src/submitterAttribution';

/**
 * Adopts a per-person link: remembers the person in this browser, so reopening
 * plain Chat keeps their name, and removes the person from the address bar.
 * A link whose person is malformed is left in place for the entry to report.
 */
export function adoptBrowserPersonLink(): void {
  try {
    const link = readPersonLink(window.location.search);
    if (!link.person) return;
    writeChatPerson(window.localStorage, link.person);
    writeBrowserRememberedSubmitterDisplayName(link.person.displayName);
    window.history.replaceState(window.history.state, '',
      `${window.location.pathname}${link.search}${window.location.hash}`);
  } catch { /* Storage or history unavailable: Chat opens as before. */ }
}
