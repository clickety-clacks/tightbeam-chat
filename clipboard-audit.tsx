import { createRoot } from 'react-dom/client';
import { TightbeamChat } from './src/TightbeamChat';
import { prepareAttachmentInputs } from './src/attachmentPreparation';

const sessionKey = 'fixture';
const state = {
  sessionKey, principalKey: 'fixture', generation: 1, status: 'ready', records: [],
  provenance: [], hasOlder: false, loadingOlder: false, sends: [], targetLabel: 'Fixture',
  agentDisplayName: 'Fixture', targetGateway: 'http://127.0.0.1',
};
const runtime = {
  subscribe: () => () => {}, getSnapshot: () => state,
  prepareAttachmentInputs,
  sendAttachments(content, inputs) {
    Promise.all(inputs.map(async input => ({
      name: input.filename, type: input.bytes.type,
      text: input.bytes.type === 'text/plain' ? await input.bytes.text() : null,
    }))).then(files => {
      window.fixtureSubmission = { content, files };
    });
    return 'fixture-send';
  },
  dispose() {},
};
createRoot(document.getElementById('root')!).render(
  <TightbeamChat sessionKey={sessionKey} adapter={{ open: () => runtime }} />,
);
