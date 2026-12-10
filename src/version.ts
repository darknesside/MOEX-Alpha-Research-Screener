/** Build metadata injected by vite.config.ts for both dev and production builds. */
declare const __APP_VERSION__: string;
declare const __GIT_COMMIT__: string;
declare const __GIT_BRANCH__: string;
declare const __BUILD_TIME__: string;

export const APP_VERSION_INFO = {
  version: __APP_VERSION__,
  commit: __GIT_COMMIT__,
  branch: __GIT_BRANCH__,
  buildTime: __BUILD_TIME__,
} as const;
