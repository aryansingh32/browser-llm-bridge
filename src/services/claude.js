import { createBrowserUiServiceAdapter } from '../browser-ui-service.js';

export const service = {
  id: 'claude',
  displayName: 'Claude Web',
  family: 'claude-browser',
  backend: 'claude-browser-cdp',
  ownedBy: 'local-claude-browser',
  defaultBaseUrl: 'https://claude.ai/new',
  defaultModelId: 'browser-llm-bridge',
  supportsAnonymous: false,
  profileRootName: 'browser-llm-bridge',
  notes: 'Browser service adapter for Claude Web. Login is not forced by the bridge, but Claude may require a manual login in the dedicated browser profile.'
};

const adapter = createBrowserUiServiceAdapter({
  service,
  selectors: {
    assistant: [
      '[data-is-streaming] .font-claude-response-body',
      '[data-is-streaming] .font-claude-response',
      '[data-is-streaming] .standard-markdown',
      '.font-claude-response-body',
      '.font-claude-response',
      '[data-testid="assistant-message"]',
      'main [data-testid*="assistant"]'
    ],
    prompt: [
      'div[contenteditable="true"][data-testid="chat-input"]',
      'div[contenteditable="true"][aria-label*="Message"]',
      'div[contenteditable="true"][aria-label*="Claude"]',
      'div[contenteditable="true"].ProseMirror',
      '.ProseMirror[contenteditable="true"]',
      'textarea[placeholder*="Message"]',
      'div[contenteditable="true"]'
    ],
    send: [
      'button[aria-label*="Send"]',
      'button[data-testid*="send"]',
      'button:has-text("Send")'
    ],
    stop: [
      'button[aria-label*="Stop"]',
      'button:has-text("Stop")',
      'button:has-text("Stop generating")'
    ]
  },
  inputNotFoundMessage: 'Could not find Claude prompt input. The site may have changed, or the dedicated profile may need a manual Claude login.',
  responseTimeoutMessage: 'Timed out waiting for Claude assistant response.'
});

export const health = adapter.health;
export const resetSession = adapter.resetSession;
export const sendPrompt = adapter.sendPrompt;
