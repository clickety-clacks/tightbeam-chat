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
