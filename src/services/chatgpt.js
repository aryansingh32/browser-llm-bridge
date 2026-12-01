import { createBrowserUiServiceAdapter } from '../browser-ui-service.js';

export const service = {
  id: 'chatgpt',
  displayName: 'ChatGPT Web',
  family: 'chatgpt-browser',
  backend: 'chatgpt-browser-cdp',
  ownedBy: 'local-chatgpt-browser',
  defaultBaseUrl: 'https://chatgpt.com',
  defaultModelId: 'browser-llm-bridge',
  supportsAnonymous: true,
  profileRootName: 'browser-llm-bridge',
  notes: 'Browser service adapter for ChatGPT Web. Supports logged-in and anonymous sessions when ChatGPT offers anonymous prompting.'
};

const adapter = createBrowserUiServiceAdapter({
  service,
  emptyWidgetSelector: '[data-dil-response]',
  promptAttachment: {
    fileInput: 'input[type="file"]:not([accept]), input[type="file"][accept=""]',
    send: 'button[data-testid="send-button"]:enabled, button[aria-label="Send"]:enabled, button[aria-label="Send prompt"]:enabled'
  },
  selectors: {
    user: '[data-message-author-role="user"]',
    assistant: [
      '[data-chatgpt-assistant-response] [data-response-body]',
      '[data-chatgpt-assistant-response] .markdown',
      '[data-chatgpt-assistant-response]',
      '[data-message-author-role="assistant"] .markdown',
      '[data-message-author-role="assistant"]',
      'article:has([data-message-author-role="assistant"])',
      '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"])'
    ],
    prompt: [
      '[contenteditable="true"][role="textbox"][aria-label="Ask ChatGPT"]',
      'textarea[data-testid="prompt-textarea"]',
      'div[contenteditable="true"][data-testid="prompt-textarea"]',
      'textarea[placeholder*="Message"]',
      'div[contenteditable="true"][aria-label*="Message"]',
      'div[contenteditable="true"]'
    ],
    send: [
      '[data-testid="send-button"]',
      'button[aria-label*="Send"]',
      'button:has-text("Send")'
    ],
    stop: [
      '[data-testid="stop-button"]',
      'button[aria-label*="Stop"]',
      'button:has-text("Stop")'
    ]
  },
  inputNotFoundMessage: 'Could not find ChatGPT prompt input. The site may have changed, anonymous access may be unavailable, or the dedicated profile may need a manual login.',
  responseTimeoutMessage: 'Timed out waiting for ChatGPT assistant response.'
});

export const health = adapter.health;
export const resetSession = adapter.resetSession;
export const sendPrompt = adapter.sendPrompt;
