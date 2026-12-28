import { useEffect, useRef, type ComponentProps } from 'react';
import { DecisionRequestCard, shortQuestion } from './DecisionRequestCard';

export function DecisionRequestSheet({ onClose, ...props }: ComponentProps<typeof DecisionRequestCard> & { onClose: () => void }) {
  const sheet = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus({ preventScroll: true });
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      if (event.key !== 'Tab' || !sheet.current) return;
      const stops = [...sheet.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, a[href]')].filter(element => {
        const details = element.closest('details');
        return !details || details.open || element.tagName === 'SUMMARY';
      });
      const first = stops[0], last = stops.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);
  return <div className="tb-chat-work-items tb-chat-work-layer tb-chat-decision-layer">
    <button className="tb-chat-work-scrim" tabIndex={-1} aria-label="Close request" onClick={onClose} />
    <section ref={sheet} className="tb-chat-work-sheet tb-chat-decision-sheet" role="dialog" aria-modal="true"
      aria-label={props.request.conciseAsk ?? shortQuestion(props.request.question)}>
      <button ref={close} className="tb-chat-modal-close" aria-label="Close request" onClick={onClose}>×</button>
      <div className="tb-chat-work-sheet-scroll">
        <header><small>{[props.request.project, props.agentName].filter(Boolean).join(' · ')}</small></header>
        <DecisionRequestCard {...props} sheet />
      </div>
    </section>
  </div>;
}
