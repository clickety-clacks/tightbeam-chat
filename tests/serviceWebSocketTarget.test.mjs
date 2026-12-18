import { describe, expect, it } from 'vitest';
import { parseServiceWebSocketTarget } from '../server/chat-server.mjs';

const gatewayOrigin = 'https://gateway.example';
const sessionKey = 'agent:example:linked-chat';
const runtime = { gatewayOrigin };

describe('Chat service socket routes', () => {
  it('offers no human-send socket for any Gateway', () => {
    expect(parseServiceWebSocketTarget(`/__chat/ws?sessionKey=${encodeURIComponent(sessionKey)}`, runtime)).toBeUndefined();
    const otherGatewayPath = `/__chat/ws?gateway=${encodeURIComponent('https://other.example')}` +
      `&sessionKey=${encodeURIComponent(sessionKey)}`;
    expect(parseServiceWebSocketTarget(otherGatewayPath, runtime)).toBeUndefined();
  });

  it('keeps the versioned changes socket available', () => {
    expect(parseServiceWebSocketTarget(
      `/__chat/ws/changes?sessionKey=${encodeURIComponent(sessionKey)}&protocolVersion=2`, runtime,
    )).toEqual({ path: '/ws/changes?protocolVersion=2', kind: 'changes', gatewayOrigin, sessionKey });
  });
});
