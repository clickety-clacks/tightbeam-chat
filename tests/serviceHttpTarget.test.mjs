import { describe, expect, it } from 'vitest';
import { parseServiceHttpTarget } from '../server/chat-server.mjs';

const runtime = { gatewayOrigin: 'https://gateway.example', principalKey: 'example-user' };
const sessionKey = 'agent:example:linked-chat';
const messagesPath = `/__chat/api/sessions/${encodeURIComponent(sessionKey)}/messages`;
const turnEventsPath = `/__chat/api/sessions/${encodeURIComponent(sessionKey)}/turn-events`;

describe('Chat service message cursor forwarding', () => {
  it('rejects empty or ambiguous cursor queries', () => {
    expect(parseServiceHttpTarget(`${messagesPath}?limit=50&after=`, runtime)).toBeUndefined();
    expect(parseServiceHttpTarget(`${messagesPath}?limit=50&after=cursor&before=cursor`, runtime)).toBeUndefined();
    expect(parseServiceHttpTarget(`${messagesPath}?limit=50&after=cursor&after=cursor`, runtime)).toBeUndefined();
  });
});

it('forwards attest detail under the selected principal without widening other routes', () => {
  expect(parseServiceHttpTarget('/__chat/api/attests/att_example', runtime)).toEqual({
    kind: 'detail', gatewayOrigin: runtime.gatewayOrigin, path: '/api/attests/att_example?asUser=example-user',
  });
  expect(parseServiceHttpTarget('/__chat/api/attests', runtime)).toBeUndefined();
  expect(parseServiceHttpTarget('/__chat/api/attests/att_example?asUser=someone-else', runtime)).toBeUndefined();
});

it('forwards selected-session record-event history and its opaque older cursor through existing authorization', () => {
  const path = `/__chat/api/sessions/${encodeURIComponent(sessionKey)}/record-events`;
  for (const before of [undefined, 'opaque + / older']) {
    const query = new URLSearchParams({ limit: '50' });
    if (before) query.set('before', before);
    const target = parseServiceHttpTarget(`${path}?${query}`, runtime);
    expect(target.kind).toBe('detail');
    const url = new URL(target.path, runtime.gatewayOrigin);
    expect(url.pathname).toBe(`/api/sessions/${encodeURIComponent(sessionKey)}/record-events`);
    expect(url.searchParams.get('asUser')).toBe(runtime.principalKey);
    expect(url.searchParams.get('before')).toBe(before ?? null);
  }
});

it('rejects malformed, duplicated, or unlisted turn-event query parameters', () => {
  for (const query of [
    'limit=500',
    'turnSeq=7',
    'limit=501&turnSeq=7',
    'limit=500&turnSeq=0',
    'limit=500&turnSeq=7&before=',
    'limit=500&turnSeq=7&turnSeq=8',
    'limit=500&turnSeq=7&unexpected=value',
  ]) {
    expect(parseServiceHttpTarget(`${turnEventsPath}?${query}`, runtime)).toBeUndefined();
  }
});

it('forwards a full selected session on numeric turn detail while retaining unscoped compatibility', () => {
  const fullKey = 'agent:example:shared/chat s_123?tab=one&part=two+three';
  const target = parseServiceHttpTarget(`/__chat/api/turns/12?sessionKey=${encodeURIComponent(fullKey)}`, runtime);
  expect(target).toEqual({ kind: 'detail', gatewayOrigin: runtime.gatewayOrigin, sessionKey: fullKey,
    path: `/api/turns/12?asUser=example-user&sessionKey=${encodeURIComponent(fullKey)}` });
  expect(parseServiceHttpTarget('/__chat/api/turns/12', runtime)).toEqual({
    kind: 'detail', gatewayOrigin: runtime.gatewayOrigin, path: '/api/turns/12?asUser=example-user',
  });
});
