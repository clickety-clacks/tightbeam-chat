import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { untilText } from './workItemTime';
import { formatVisibleIds } from './activityPresentation';
import type { DecisionRequest } from './decisionRequests';
import './decisionRequest.css';

const statusLabels = {
  answered: 'Answered', ruled: 'Ruled', consumed: 'Ruled', withdrawn: 'Withdrawn',
  superseded: 'Superseded', returned: 'Returned',
};

export function shortQuestion(question: string) {
  const line = question.replace(/\s+/g, ' ').trim();
  const sentence = line.match(/^.{1,179}?[?](?=\s|$)/u)?.[0];
  const short = sentence ?? (line.length <= 180 ? line : line.slice(0, 177).replace(/\s+\S*$/, ''));
  return short === line ? line : short + ' …';
}

export function DecisionRequestCard({ request, agentName, submit, renderMarkdown, sheet = false }: {
  sheet?: boolean;
  request: DecisionRequest;
  agentName: string;
  submit: (id: string, mode: 'choice' | 'text', value: string) => Promise<void>;
  renderMarkdown: (value: string) => ReactNode;
}) {
  const id = useId();
  const [choice, setChoice] = useState<number | 'other'>();
  const [answer, setAnswer] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const open = request.status === 'open';
  const options = request.kind === 'statute' && !request.options.length ? ['allow', 'deny'] : request.options;
  const custom = choice === 'other' || options.length === 0;
  const value = custom ? answer.trim() : typeof choice === 'number' ? options[choice] : undefined;

  useEffect(() => {
    if (choice === 'other' && open) input.current?.focus({ preventScroll: true });
  }, [choice, open]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!open || !value || sending) return;
    setSending(true);
    setError('');
    try { await submit(request.id, custom ? 'text' : 'choice', value); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not send the answer.'); }
    finally { setSending(false); }
  }

  return <article className={sheet ? "tb-chat-decision" : "tb-chat-bubble tb-chat-bubble-agent tb-chat-decision"}
    aria-labelledby={id} data-decision-request-id={request.id}>
    {!sheet && <span className="tb-chat-bubble-sender">{agentName ? `${agentName} · ` : ''}Decision request</span>}
    <h2 id={id}>{formatVisibleIds(request.conciseAsk ?? shortQuestion(request.question))}</h2>
    {!open && <div role="status">{statusLabels[request.status as keyof typeof statusLabels]}
      {request.answer && <> · {formatVisibleIds(request.answer)}</>}</div>}
    {open && <form onSubmit={send}>
      {options.length > 0 && <fieldset aria-labelledby={id} disabled={sending}>
        {options.map((option, index) => <label className="tb-chat-decision-option" key={index}>
          <input type="radio" name={id} checked={choice === index} onChange={() => setChoice(index)} />
          <span>{formatVisibleIds(option)}</span>
        </label>)}
        {request.kind !== 'statute' && <label className="tb-chat-decision-option">
          <input type="radio" name={id} checked={choice === 'other'} onChange={() => setChoice('other')} />
          <span>Other</span>
        </label>}
      </fieldset>}
      {custom && <div className="tb-chat-decision-custom">
        {!sheet && <label htmlFor={id + '-answer'}>Your answer</label>}
        <textarea ref={input} id={id + '-answer'} value={answer} disabled={sending} required
          aria-label="Your answer" placeholder="Write your answer…" rows={2} onChange={event => setAnswer(event.target.value)} />
      </div>}
      <div className="tb-chat-decision-actions"><button type="submit" disabled={sending || !value}>
        {sending ? 'Sending…' : 'Send answer'}
      </button>
      {sheet && request.deadlineAt !== undefined && <span className="tb-chat-decision-due">Due {untilText(request.deadlineAt, Date.now())}</span>}
      </div>
      {error && <p role="alert">{error}</p>}
    </form>}
    <details>
      <summary>{sheet ? 'Request details' : 'Details'}</summary>
      {(!sheet || request.question !== (request.conciseAsk ?? shortQuestion(request.question))) && <p className="tb-chat-decision-question">{formatVisibleIds(request.question)}</p>}
      {request.note && renderMarkdown(request.note)}
      {request.artifacts.map((artifact, index) => <div key={index}>
        <a href={artifact.href} target="_blank" rel="noreferrer">{artifact.label}</a>
      </div>)}
      {!sheet && <p className="tb-chat-decision-meta">
        {[request.project, agentName, formatVisibleIds(request.id), request.workItemId && formatVisibleIds(request.workItemId),
          request.assignmentId && formatVisibleIds(request.assignmentId)].filter(Boolean).join(' · ')}
        {' · '}<time dateTime={new Date(request.raisedAt).toISOString()}>{new Date(request.raisedAt).toLocaleString()}</time>
        {request.deadlineAt !== undefined && <> · Due <time dateTime={new Date(request.deadlineAt).toISOString()}>
          {new Date(request.deadlineAt).toLocaleString()}</time></>}
      </p>}
    </details>
  </article>;
}
