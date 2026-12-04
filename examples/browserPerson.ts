import { holdTabChatPerson, readPersonLink, writeChatPerson } from '../src/personLink';
import { writeBrowserRememberedSubmitterDisplayName } from '../src/submitterAttribution';

/**
 * Adopts a per-person link: holds the person for this tab, remembers them in
 * this browser so reopening Chat keeps their name, and removes the person from
 * the address bar. If the browser cannot save the person, the link stays in the
 * address, so a reload adopts it again rather than posting as the owner.
 * A link whose person is malformed is left in place for the entry to report.
 */
export function adoptBrowserPersonLink(): void {
  const link = readPersonLink(window.location.search);
  if (!link.person) return;
  holdTabChatPerson(link.person);
  let saved = false;
  try { saved = writeChatPerson(window.localStorage, link.person); } catch { saved = false; }
  if (!saved) return;
  writeBrowserRememberedSubmitterDisplayName(link.person.displayName);
  try {
    window.history.replaceState(window.history.state, '',
      `${window.location.pathname}${link.search}${window.location.hash}`);
  } catch { /* The link stays in the address; adoption already holds the person. */ }
}
