import { PLATFORM_NAME, PLUGIN_NAME, TasmotaPlatform } from './lib/platform.js';

export default (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, TasmotaPlatform);
};
