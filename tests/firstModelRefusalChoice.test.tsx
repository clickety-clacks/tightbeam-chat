import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TightbeamChat } from '../src/TightbeamChat';
import { createTightbeamAdapter } from '../src/runtime';
import type {
  CanonicalMessage, ChangeCallbacks, ChangeNotice, ChatTransport, ConversationPage, ConversationRecord,
  HostIdentity, HumanSendResult, HumanSubmission, SessionControlRequest, SessionControlResult,
  SessionModelChoiceStatus, SessionModelChoiceTransport, SessionRecord, TargetCapabilities, TargetProfile,
} from '../src/types';

const capabilities: TargetCapabilities = {
  newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
  orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
  humanSendDedupe: true, authoritativeTurnProvenance: true,
};
const profile: TargetProfile = { identity: 'fixture:model-choice', label: 'TEST FIXTURE', capabilities };
const identity: HostIdentity = { principalKey: 'person', deviceId: 'device-1' };
const sessionKey = 'model-choice-session';
const refusal = 'Invalid model: gpt-6-lunna';
const originalPrompt = 'Synthetic first prompt';
const originalCorrelation = 'c_423e4567-e89b-42d3-a456-426614174003';

class FixtureTransport implements ChatTransport {
  readonly submissions: HumanSubmission[] = [];
  records: ConversationRecord[] = [];
  currentIdentity = () => identity;
  inspectTarget = async () => profile;
  openChanges = async (_sessionKey: string, _callbacks: ChangeCallbacks, _signal: AbortSignal) => ({ close: () => {} });
  readSession = async (key: string): Promise<SessionRecord> => ({ sessionKey: key, rowVersion: 1, displayName: 'Agent',
    model: 'gpt-6-lunna', harness: 'codex', raw: {} });
  readTail = async (key: string): Promise<ConversationPage> => ({ records: this.records, oldestCursor: this.records[0]?.id ?? null,
    hasOlder: false, coverage: key });
  readOlder = async (key: string): Promise<ConversationPage> => ({ records: [], oldestCursor: null, hasOlder: false, coverage: key });
  proveCoverage = (session: SessionRecord, page: ConversationPage, _buffered: readonly ChangeNotice[]) =>
    page.coverage === session.sessionKey;
  sendHuman = async (submission: HumanSubmission, _signal?: AbortSignal, onSubmitted?: () => void): Promise<HumanSendResult> => {
    this.submissions.push(submission);
    onSubmitted?.();
    return { outcome: 'accepted' };
  };
}

function humanPrompt(id: string, seq: number, content: string, extra: Partial<CanonicalMessage> = {}): CanonicalMessage {
  return { kind: 'message', id, sessionKey, seq, rowVersion: 1, role: 'user', sender: 'user:person', content, raw: {}, ...extra };
}

function turnFailure(promptId: string, seq: number, reason = refusal): CanonicalMessage {
  return { kind: 'message', id: `failure-${promptId}`, sessionKey, seq, rowVersion: 1, role: 'assistant',
    sender: 'process:tightbeam', messageType: 'substrate', replyToMessageId: promptId,
    content: `[turn failed]\n${reason}`, raw: {} };
}

function firstTurnRefused(transport: FixtureTransport) {
  transport.records = [
    humanPrompt('prompt-1', 1, originalPrompt, { clientMessageId: originalCorrelation, deviceId: identity.deviceId }),
    turnFailure('prompt-1', 2),
  ];
}

function fakeChoice(status: SessionModelChoiceStatus | Error, reply: SessionControlResult = { ok: true }, switchable = true) {
  const readSessionStatus = vi.fn(async (_key: string, _signal: AbortSignal) => {
    if (status instanceof Error) throw status;
    return status;
  });
  const readUserModelSwitch = vi.fn(async (_signal: AbortSignal) => switchable);
  const controlSession = vi.fn(async (_request: SessionControlRequest) => reply);
  const transport: SessionModelChoiceTransport = { readSessionStatus, readUserModelSwitch, controlSession };
  return { transport, readSessionStatus, readUserModelSwitch, controlSession };
}

function openChat(transport: FixtureTransport, sessionModelChoice?: SessionModelChoiceTransport) {
  const base = createTightbeamAdapter(transport, profile);
  return render(<TightbeamChat sessionKey={sessionKey}
    adapter={{ open: base.open, ...(sessionModelChoice ? { sessionModelChoice } : {}) }} />);
}

async function failedBubble(content = originalPrompt): Promise<HTMLElement> {
  const text = await screen.findByText(content);
  const bubble = text.closest('article') as HTMLElement;
  await waitFor(() => expect(bubble.getAttribute('data-message-state')).toBe('failed'));
  return bubble;
}

const listLabel = 'Other models listed by this role';

afterEach(() => cleanup());

describe('choosing another model after a refused first model', () => {
  it('keeps today’s failure card when the host does not offer the choice', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    openChat(transport);
    const bubble = await failedBubble();
    expect(within(bubble).getByText('Message failed.')).toBeTruthy();
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
    expect(within(bubble).queryByText(listLabel)).toBeNull();
    expect(within(bubble).queryByLabelText('Type a model name')).toBeNull();
  });

  it('shows nothing extra when the status carries no role choices, and sends nothing', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex' });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    await waitFor(() => expect(choice.readSessionStatus).toHaveBeenCalledTimes(1));
    expect(choice.readSessionStatus.mock.calls[0][0]).toBe(sessionKey);
    await act(async () => {});
    expect(within(bubble).queryByText(listLabel)).toBeNull();
    expect(bubble.querySelector('.tb-chat-model-choice')).toBeNull();
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
    expect(choice.readUserModelSwitch).not.toHaveBeenCalled();
    expect(choice.controlSession).not.toHaveBeenCalled();
    expect(transport.submissions).toEqual([]);
  });

  it('keeps today’s card when the status is unavailable, as on a Gateway that refuses the read', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice(new Error('Session status request failed with HTTP 401.'));
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    await waitFor(() => expect(choice.readSessionStatus).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(bubble.querySelector('.tb-chat-model-choice')).toBeNull();
    expect(within(bubble).getByText('Message failed.')).toBeTruthy();
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
    expect(choice.readUserModelSwitch).not.toHaveBeenCalled();
    expect(choice.controlSession).not.toHaveBeenCalled();
    expect(transport.submissions).toEqual([]);
  });

  it('shows the role’s models with a note and no active controls when the Gateway cannot switch models', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex', roleModelChoices: [
      { model: 'gpt-6-sol', harness: 'codex' }, { model: 'opus', harness: 'claude', context: '1m', effort: 'high' },
    ] }, { ok: true }, false);
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    await within(bubble).findByText('Model switching is not available on this Gateway yet.');
    const card = bubble.querySelector('.tb-chat-model-choice') as HTMLElement;
    expect(within(card).getByText(refusal, { selector: '.tb-chat-model-choice-refusal' })).toBeTruthy();
    const list = within(card).getByRole('list', { name: listLabel });
    const buttons = within(list).getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.map(button => button.textContent)).toEqual([
      'gpt-6-solharness codex', 'opusharness claude · context 1m · effort high']);
    expect(buttons.every(button => button.disabled)).toBe(true);
    expect(within(card).queryByLabelText('Type a model name')).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Use this model' })).toBeNull();
    fireEvent.click(buttons[0]);
    await act(async () => {});
    expect(choice.readSessionStatus).toHaveBeenCalledTimes(1);
    expect(choice.readUserModelSwitch).toHaveBeenCalledTimes(1);
    expect(choice.controlSession).not.toHaveBeenCalled();
    expect(transport.submissions).toEqual([]);
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
  });

  it('offers the typed name alone when the role lists no other models, and showing it sends nothing', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex', roleModelChoices: [] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    await within(bubble).findByText(listLabel);
    expect(within(bubble).getByText('This role lists no other models.')).toBeTruthy();
    expect(within(bubble).queryByRole('list', { name: listLabel })).toBeNull();
    const input = within(bubble).getByLabelText('Type a model name') as HTMLInputElement;
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(within(bubble).getByRole('button', { name: 'Use this model' })).toBeTruthy();
    expect(bubble.querySelector('.tb-chat-model-choice-status')?.getAttribute('aria-live')).toBe('polite');
    // The harness's refusal is shown exactly, and the existing actions stay.
    expect(within(bubble).getByText(refusal, { selector: '.tb-chat-model-choice-refusal' })).toBeTruthy();
    expect(within(bubble).getByText('Message failed.')).toBeTruthy();
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
    expect(choice.readSessionStatus).toHaveBeenCalledTimes(1);
    expect(choice.readUserModelSwitch).toHaveBeenCalledTimes(1);
    expect(choice.controlSession).not.toHaveBeenCalled();
    expect(transport.submissions).toEqual([]);
  });

  it('lists the role’s other models in order with their declared fields and no filtering', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex', roleModelChoices: [
      { model: 'gpt-6-sol', harness: 'codex' },
      { model: 'not-in-any-catalog', context: '1m', effort: 'high' },
    ] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    const list = await within(bubble).findByRole('list', { name: listLabel });
    const buttons = within(list).getAllByRole('button');
    expect(buttons.map(button => button.textContent)).toEqual([
      'gpt-6-solharness codex', 'not-in-any-catalogcontext 1m · effort high']);
    expect(choice.controlSession).not.toHaveBeenCalled();
    expect(transport.submissions).toEqual([]);
  });

  it('sends a typed name as set_model with only the model, then posts the original prompt once', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex',
      roleModelChoices: [{ model: 'gpt-6-sol', harness: 'codex', effort: 'high' }] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    const input = await within(bubble).findByLabelText('Type a model name');
    fireEvent.change(input, { target: { value: 'gpt-6-luna' } });
    fireEvent.click(within(bubble).getByRole('button', { name: 'Use this model' }));
    await waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(choice.controlSession.mock.calls).toEqual([[{ sessionKey, action: 'set_model', model: 'gpt-6-luna' }]]);
    const [sent] = transport.submissions;
    expect(sent.content).toBe(originalPrompt);
    expect(sent.sessionKey).toBe(sessionKey);
    expect(sent.clientMessageId).toMatch(/^c_/);
    expect(sent.clientMessageId).not.toBe(originalCorrelation);
    const card = bubble.querySelector('.tb-chat-model-choice') as HTMLElement;
    expect(within(card).getByRole('status').textContent).toBe('Model changed. Sending your message…');
    // The original turn stays failed, and the controls are spent.
    expect(bubble.isConnected).toBe(true);
    expect(bubble.getAttribute('data-message-state')).toBe('failed');
    expect((within(card).getByRole('button', { name: /gpt-6-sol/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(card).getByLabelText('Type a model name') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(card).getByRole('button', { name: /gpt-6-sol/ }));
    await act(async () => {});
    expect(choice.controlSession).toHaveBeenCalledTimes(1);
    expect(transport.submissions).toHaveLength(1);
  });

  it('sends a listed entry on the session’s harness as set_model with the entry’s fields', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex',
      roleModelChoices: [{ model: 'gpt-6-sol', harness: 'codex', context: '1m', effort: 'high' }] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: /gpt-6-sol/ }));
    await waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(choice.controlSession.mock.calls).toEqual([[{ sessionKey, action: 'set_model', model: 'gpt-6-sol',
      context: '1m', effort: 'high' }]]);
    expect(transport.submissions[0].content).toBe(originalPrompt);
  });

  it('sends a listed entry with no declared fields as set_model with only its model', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex', roleModelChoices: [{ model: 'gpt-6-sol' }] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: /gpt-6-sol/ }));
    await waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(choice.controlSession.mock.calls).toEqual([[{ sessionKey, action: 'set_model', model: 'gpt-6-sol' }]]);
  });

  it('changes harness for a listed entry that declares a different harness', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex',
      roleModelChoices: [{ model: 'opus', harness: 'claude', context: '1m' }] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: /opus/ }));
    await waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(choice.controlSession.mock.calls).toEqual([[{ sessionKey, action: 'set_harness', harness: 'claude',
      model: 'opus', context: '1m' }]]);
  });

  it('sends no prompt and shows the refusal when the change is not ok, offering only another explicit choice', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex', roleModelChoices: [{ model: 'gpt-6-sol' }] },
      { ok: false, code: 'model_refused', message: 'Invalid model: gpt-6-sol' });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: /gpt-6-sol/ }));
    const card = bubble.querySelector('.tb-chat-model-choice') as HTMLElement;
    await waitFor(() => expect(within(card).getByRole('status').textContent)
      .toBe('Model not changed (model_refused): Invalid model: gpt-6-sol'));
    await act(async () => {});
    expect(choice.controlSession).toHaveBeenCalledTimes(1);
    expect(transport.submissions).toEqual([]);
    expect((within(card).getByRole('button', { name: /gpt-6-sol/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps the retained prompt unsent and the choice pending until application is confirmed', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex',
      roleModelChoices: [{ model: 'gpt-6-sol' }] }, { ok: false, pending: true, code: 'tune_pending' });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: /gpt-6-sol/ }));
    const card = bubble.querySelector('.tb-chat-model-choice') as HTMLElement;
    await waitFor(() => expect(within(card).getByRole('status').textContent)
      .toBe('Model change is awaiting confirmation. Your message has not been sent.'));
    const button = within(card).getByRole('button', { name: /gpt-6-sol/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await act(async () => {});
    expect(choice.controlSession).toHaveBeenCalledTimes(1);
    expect(transport.submissions).toEqual([]);
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
  });

  it('sends no prompt when the change request itself fails', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex', roleModelChoices: [] });
    choice.controlSession.mockRejectedValueOnce(new Error('Network down'));
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.change(await within(bubble).findByLabelText('Type a model name'), { target: { value: 'gpt-6-luna' } });
    fireEvent.click(within(bubble).getByRole('button', { name: 'Use this model' }));
    const card = bubble.querySelector('.tb-chat-model-choice') as HTMLElement;
    await waitFor(() => expect(within(card).getByRole('status').textContent)
      .toBe('Model change could not be confirmed. Your message has not been sent.'));
    expect(transport.submissions).toEqual([]);
  });

  it.each([false, true])('retires an old chooser when a newer human turn arrives (in flight=%s)', async (inFlight) => {
    const transport = new FixtureTransport();
    let events: ChangeCallbacks | undefined;
    transport.openChanges = async (_key, callbacks) => { events = callbacks; return { close: () => {} }; };
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex',
      roleModelChoices: [{ model: 'gpt-6-sol' }] });
    let settle!: (value: SessionControlResult) => void;
    if (inFlight) choice.controlSession.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    const button = await within(bubble).findByRole('button', { name: /gpt-6-sol/ });
    if (inFlight) fireEvent.click(button);
    const newer = humanPrompt('newer-prompt', 3, 'Newer prompt');
    transport.records = [...transport.records, newer];
    await act(async () => { events!.onNotice({ operation: 'upsert', record: newer }); });
    await screen.findByText('Newer prompt');
    await waitFor(() => expect(within(bubble).queryByRole('button', { name: /gpt-6-sol/ })).toBeNull());
    if (inFlight) await act(async () => { settle({ ok: true }); });
    else fireEvent.click(button);
    expect(transport.submissions).toEqual([]);
    expect(choice.controlSession).toHaveBeenCalledTimes(inFlight ? 1 : 0);
    expect(bubble.getAttribute('data-message-state')).toBe('failed');
  });

  it.each([false, true])('keeps an accepted replacement as supersession evidence before tune settles (echo=%s)', async (echo) => {
    const transport = new FixtureTransport();
    let events: ChangeCallbacks | undefined;
    transport.openChanges = async (_key, callbacks) => { events = callbacks; return { close: () => {} }; };
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, harness: 'codex',
      roleModelChoices: [{ model: 'gpt-6-sol' }] });
    let settle!: (value: SessionControlResult) => void;
    choice.controlSession.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: /gpt-6-sol/ }));
    fireEvent.click(within(bubble).getByRole('button', { name: 'Edit and resend' }));
    const input = screen.getByRole('textbox', { name: /Message to/ });
    fireEvent.change(input, { target: { value: 'Corrected newer prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(transport.submissions).toHaveLength(1));
    await screen.findByText('Corrected newer prompt');
    await waitFor(() => expect(within(bubble).queryByRole('button', { name: /gpt-6-sol/ })).toBeNull());
    if (echo) {
      const sent = transport.submissions[0];
      const row = humanPrompt('replacement-echo', 3, sent.content,
        { clientMessageId: sent.clientMessageId, deviceId: sent.deviceId });
      transport.records = [...transport.records, row];
      await act(async () => { events!.onNotice({ operation: 'upsert', record: row }); });
    }
    await act(async () => { settle({ ok: true }); });
    expect(transport.submissions.map(send => send.content)).toEqual(['Corrected newer prompt']);
    expect(choice.controlSession).toHaveBeenCalledTimes(1);
    expect(bubble.getAttribute('data-message-state')).toBe('failed');
  });

  it('shows an unconfirmed model change separately from the unsent prompt', async () => {
    const transport = new FixtureTransport();
    firstTurnRefused(transport);
    const choice = fakeChoice({ lastTurnError: refusal, roleModelChoices: [{ model: 'm' }] },
      { ok: false, unconfirmed: true, code: 'gateway_unavailable' });
    openChat(transport, choice.transport);
    const bubble = await failedBubble();
    fireEvent.click(await within(bubble).findByRole('button', { name: 'm' }));
    await waitFor(() => expect(within(bubble).getByRole('status').textContent)
      .toBe('Model change could not be confirmed. Your message has not been sent.'));
    expect(transport.submissions).toEqual([]);
    expect(choice.controlSession).toHaveBeenCalledTimes(1);
  });

  it('offers nothing on a failed prompt that is not the session’s first', async () => {
    const transport = new FixtureTransport();
    transport.records = [
      humanPrompt('prompt-1', 1, 'Earlier prompt'),
      { kind: 'message', id: 'answer', sessionKey, seq: 2, rowVersion: 1, role: 'assistant', sender: 'assistant-service',
        messageType: 'assistant', replyToMessageId: 'prompt-1', content: 'Earlier answer', raw: {} },
      humanPrompt('prompt-2', 3, 'Later prompt'),
      turnFailure('prompt-2', 4),
    ];
    const choice = fakeChoice({ lastTurnError: refusal, roleModelChoices: [] });
    openChat(transport, choice.transport);
    const bubble = await failedBubble('Later prompt');
    expect(within(bubble).getByRole('button', { name: 'Edit and resend' })).toBeTruthy();
    await act(async () => {});
    expect(within(bubble).queryByText(listLabel)).toBeNull();
    expect(choice.readSessionStatus).not.toHaveBeenCalled();
  });
});
