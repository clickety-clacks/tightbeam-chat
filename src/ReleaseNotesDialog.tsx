import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReleaseNotesEntry } from './releaseNotes';
import { readBrowserRememberedSubmitterDisplayName, writeBrowserRememberedSubmitterDisplayName } from './submitterAttribution';
import { mintPersonLink, personLinkUserId, type PersonLinkTarget } from './personLink';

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
  const personLinkId = useId();
  const [personName, setPersonName] = useState('');
  const [personLink, setPersonLink] = useState<string>();
  const [personLinkCopied, setPersonLinkCopied] = useState(false);
  const [personLinkCreating, setPersonLinkCreating] = useState(false);
  const [personLinkError, setPersonLinkError] = useState<string>();
  const [rememberedDisplayName, setRememberedDisplayName] = useState(
    () => submitterAttributionEnabled ? readBrowserRememberedSubmitterDisplayName() ?? '' : '');
  const title = overlay.kind === 'whats-new' ? "What's new"
    : overlay.page === 'home' ? 'Settings' : 'Release notes';
  const shownEntries = overlay.kind === 'whats-new' ? overlay.entries : entries;

  useLayoutEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
  }, [overlay.kind, overlay.kind === 'settings' ? overlay.page : undefined]);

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
          {submitterAttributionEnabled && personLinkTarget && <form className="tb-chat-person-link-setting"
            onSubmit={event => {
              event.preventDefault();
              const link = mintPersonLink(personLinkTarget, personName);
              const userId = link && personLinkUserId(link);
              setPersonLink(undefined);
              setPersonLinkCopied(false);
              setPersonLinkError(undefined);
              if (!link || !userId) return;
              // The link names a Tightbeam user; it is shown only once that user exists.
              setPersonLinkCreating(true);
              void (personLinkTarget.createUser?.(userId) ?? Promise.resolve()).then(
                () => setPersonLink(link),
                (failure: unknown) => setPersonLinkError(failure instanceof Error ? failure.message : String(failure)),
              ).finally(() => setPersonLinkCreating(false));
            }}>
            <label htmlFor={personNameId}>Share with a person</label>
            <p>The link opens this conversation for them, and what they post is shown with their name. It works for anyone who can already open this Chat.</p>
            <div className="tb-chat-person-link-row">
              <input id={personNameId} type="text" autoComplete="off" placeholder="Their name" value={personName}
                onChange={event => { setPersonName(event.currentTarget.value); setPersonLink(undefined); setPersonLinkError(undefined); }} />
              <button type="submit" disabled={!personName.trim() || personLinkCreating}>Create link</button>
            </div>
            {personLinkError && <p role="alert">{personLinkError} No link was made.</p>}
            {personLink && <div className="tb-chat-person-link-row">
              <input id={personLinkId} type="text" readOnly value={personLink} aria-label={`Link for ${personName.trim()}`}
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
