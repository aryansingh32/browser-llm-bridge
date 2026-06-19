import { config } from '../src/config.js';
import { getBrowserProtocolInstructions } from '../src/instructions.js';
import { isChromeCdpAvailable } from '../src/chrome.js';
import { getDefaultDedicatedChromeUserDataDir } from '../src/chrome-profile.js';
import { getActiveBrowserService, listBrowserServiceDefinitions } from '../src/services/index.js';

const browserService = await getActiveBrowserService();
const supportedServices = await listBrowserServiceDefinitions();
const browserProtocol = await getBrowserProtocolInstructions();

console.log('Configuration OK');
console.log({
  host: config.HOST,
  port: config.PORT,
  localModelId: browserService.localModelId,
  browserService: browserService.id,
  browserServiceName: browserService.displayName,
  supportedServices: supportedServices.map((service) => service.id),
  backend: browserService.backend,
  serviceBaseUrl: browserService.baseUrl,
  serviceSupportsAnonymous: browserService.supportsAnonymous,
  browserConversationMode: 'per_request',
  responseStoreDir: config.responseStoreDir,
  chromeDebugUrl: config.chromeDebugUrl,
  chromeAutoLaunch: config.CHROME_AUTO_LAUNCH,
  chromePath: config.CHROME_PATH ?? null,
  chromeProfileMode: 'dedicated',
  chromeUserDataDir: config.CHROME_USER_DATA_DIR ?? getDefaultDedicatedChromeUserDataDir(),
  chromeProfileDirectory: config.CHROME_PROFILE_DIRECTORY ?? null,
  localAuthEnabled: Boolean(config.LOCAL_API_KEY),
  browserProtocolPath: config.systemPromptPath,
  browserCloseTabAfterResponse: config.BROWSER_CLOSE_TAB_AFTER_RESPONSE,
  browserMaxConcurrency: config.BROWSER_MAX_CONCURRENCY,
  browserProtocolChars: browserProtocol.length,
  chromeCdpAvailable: await isChromeCdpAvailable()
});
