import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReleaseNotesEntry } from './releaseNotes';
import { readBrowserRememberedSubmitterDisplayName, writeBrowserRememberedSubmitterDisplayName } from './submitterAttribution';
import { mintPersonLink, type PersonLinkTarget } from './personLink';

export type ChatOverlay =
  | { readonly kind: 'whats-new'; readonly entries: readonly ReleaseNotesEntry[] }
  | { readonly kind: 'settings'; readonly page: 'home' | 'release-notes' };

export function ReleaseNotesDialog({ overlay, entries, onClose, onOpenReleaseNotes, onBack, submitterAttributionEnabled,
  personLinkTarget }:
  { overlay: ChatOverlay; entries: readonly ReleaseNotesEntry[]; onClose: () => void;
    onOpenReleaseNotes: () => void; onBack: () => void; submitterAttributionEnabled?: boolean;
    personLinkTarget?: PersonLinkTarget }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const displayNameId = useId();
  const displayNameHelpId = useId();
  const personNameId = useId();
  const personUserId = useId();
  const personLinkId = useId();
  const [personName, setPersonName] = useState('');
  const [personLink, setPersonLink] = useState<string>();
  const [personLinkCopied, setPersonLinkCopied] = useState(false);
  const [personUser, setPersonUser] = useState('');
  const [users, setUsers] = useState<readonly string[]>();
  const [usersError, setUsersError] = useState<string>();
  const [sharing, setSharing] = useState(false);
  const [shareNote, setShareNote] = useState<string>();
  const [shareError, setShareError] = useState<string>();
  const shareAttempt = useRef(0);
  const [rememberedDisplayName, setRememberedDisplayName] = useState(
    () => submitterAttributionEnabled ? readBrowserRememberedSubmitterDisplayName() ?? '' : '');
  const title = overlay.kind === 'whats-new' ? "What's new"
    : overlay.page === 'home' ? 'Settings' : 'Release notes';
  const shownEntries = overlay.kind === 'whats-new' ? overlay.entries : entries;

  useLayoutEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
  }, [overlay.kind, overlay.kind === 'settings' ? overlay.page : undefined]);

  const showPersonLinks = overlay.kind === 'settings' && overlay.page === 'home' &&
    submitterAttributionEnabled === true && Boolean(personLinkTarget?.listUsers);
  useEffect(() => {
    // Links are for people who are already Tightbeam users; Chat lists them and never makes one.
    if (!showPersonLinks || !personLinkTarget?.listUsers) return;
    let current = true;
    setUsers(undefined);
    setUsersError(undefined);
    personLinkTarget.listUsers().then(
      listed => { if (current) setUsers(listed); },
      (failure: unknown) => { if (current) setUsersError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; };
  }, [showPersonLinks, personLinkTarget?.listUsers]);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  return <div className="tb-chat-overlay">
    <section className="tb-chat-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="tb-chat-modal-header">
        <h2 id={titleId}>{title}</h2>
        <button ref={closeButton} type="button" className="tb-chat-modal-close"
          aria-label={`Close ${title}`} onClick={onClose}>×</button>
      </header>
      {overlay.kind === 'settings' && overlay.page === 'home'
        ? <div className="tb-chat-modal-content">
          <button type="button" className="tb-chat-settings-item" onClick={onOpenReleaseNotes}>
            <span>Release notes</span><span aria-hidden="true">›</span>
          </button>
          {submitterAttributionEnabled && <div className="tb-chat-submit-name-setting">
            <label htmlFor={displayNameId}>Name shown on your prompts</label>
            <input id={displayNameId} type="text" autoComplete="name" value={rememberedDisplayName}
              aria-describedby={displayNameHelpId}
              onChange={event => {
                const value = event.currentTarget.value;
                setRememberedDisplayName(value);
                writeBrowserRememberedSubmitterDisplayName(value);
              }} />
            <p id={displayNameHelpId}>Saved on this device and used when the service does not provide a display name. It does not affect access.</p>
          </div>}
          {showPersonLinks && personLinkTarget && <form className="tb-chat-person-link-setting"
            onSubmit={event => {
              event.preventDefault();
              const link = mintPersonLink(personLinkTarget, personUser, personName);
              const user = personUser;
              const attempt = ++shareAttempt.current;
              setPersonLink(undefined);
              setPersonLinkCopied(false);
              setShareNote(undefined);
              setShareError(undefined);
              if (!link) return;
              if (!personLinkTarget.shareWith) { setPersonLink(link); return; }
              // The conversation is shared with the user in Tightbeam first, so an ordinary user can use the link.
              setSharing(true);
              personLinkTarget.shareWith(user).then(outcome => {
                if (attempt !== shareAttempt.current) return;
                setPersonLink(link);
                if (outcome === 'unsupported') {
                  setShareNote(`This Tightbeam can't share conversations yet, so the link works only if “${user}” is a Tightbeam admin.`);
                }
              }, (failure: unknown) => {
                if (attempt !== shareAttempt.current) return;
                setShareError(`${failure instanceof Error ? failure.message : String(failure)} No link was made.`);
              }).finally(() => { if (attempt === shareAttempt.current) setSharing(false); });
            }}>
            <label htmlFor={personUserId}>Share with a person</label>
            <p>Pick their Tightbeam user. Making the link shares this conversation with them in Tightbeam; the link opens it as that user, and what they post is shown with their name. People are added as users with the Tightbeam CLI.</p>
            {usersError && <p role="alert">{usersError}</p>}
            {!usersError && users === undefined && <p>Loading Tightbeam users…</p>}
            {users !== undefined && users.length === 0 && <p>There are no other Tightbeam users yet. Add one with the Tightbeam CLI, then reopen Settings.</p>}
            {users !== undefined && users.length > 0 && <>
              <div className="tb-chat-person-link-row">
                <select id={personUserId} value={personUser}
                  onChange={event => {
                    shareAttempt.current += 1;
                    setPersonUser(event.currentTarget.value); setPersonLink(undefined); setSharing(false);
                    setShareNote(undefined); setShareError(undefined);
                  }}>
                  <option value="">Choose a user</option>
                  {users.map(user => <option key={user} value={user}>{user}</option>)}
                </select>
              </div>
              <div className="tb-chat-person-link-row">
                <input id={personNameId} type="text" autoComplete="off" placeholder="Name to show (optional)" value={personName}
                  aria-label="Name to show"
                  onChange={event => { setPersonName(event.currentTarget.value); setPersonLink(undefined); }} />
                <button type="submit" disabled={!personUser || sharing}>Create link</button>
              </div>
            </>}
            {sharing && <p role="status">Sharing this conversation in Tightbeam…</p>}
            {shareError && <p role="alert">{shareError}</p>}
            {shareNote && <p role="note">{shareNote}</p>}
            {personLink && <div className="tb-chat-person-link-row">
              <input id={personLinkId} type="text" readOnly value={personLink} aria-label={`Link for ${personName.trim() || personUser}`}
                onFocus={event => event.currentTarget.select()} />
              <button type="button" onClick={() => {
                void navigator.clipboard?.writeText(personLink).then(() => setPersonLinkCopied(true), () => {});
              }}>{personLinkCopied ? 'Copied' : 'Copy'}</button>
            </div>}
          </form>}
        </div>
        : <div className="tb-chat-modal-content">
          {overlay.kind === 'settings' && <button type="button" className="tb-chat-settings-back"
            onClick={onBack}>‹ Settings</button>}
          {shownEntries.map((entry) => <section className="tb-chat-release-entry" key={entry.version}>
            <h3>{entry.version}</h3>
            <ul>
              {entry.items.map((item) => <li key={`${entry.version}-${item.title}`}>
                <strong>{item.title}</strong><p>{item.description}</p>
              </li>)}
            </ul>
          </section>)}
        </div>}
    </section>
  </div>;
}
