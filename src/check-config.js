import { config } from './config.js';
import { getBrowserProtocolInstructions } from './instructions.js';
import { isChromeCdpAvailable } from './chrome.js';
import { getDefaultDedicatedChromeUserDataDir } from './chrome-profile.js';
import { getActiveBrowserService, listBrowserServiceDefinitions } from './services/index.js';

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
  serviceAuthMode: browserService.authMode,
  serviceSupportsAnonymous: browserService.supportsAnonymous,
  chromeDebugUrl: config.chromeDebugUrl,
  chromeAutoLaunch: config.CHROME_AUTO_LAUNCH,
  chromePath: config.CHROME_PATH ?? null,
  chromeProfileMode: 'dedicated',
  chromeUserDataDir: config.CHROME_USER_DATA_DIR ?? getDefaultDedicatedChromeUserDataDir(),
  chromeProfileDirectory: config.CHROME_PROFILE_DIRECTORY ?? null,
  localAuthEnabled: Boolean(config.LOCAL_API_KEY),
  browserProtocolPath: config.systemPromptPath,
  browserProtocolChars: browserProtocol.length,
  chromeCdpAvailable: await isChromeCdpAvailable()
});
