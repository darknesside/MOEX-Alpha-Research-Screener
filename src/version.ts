/** Build metadata injected by vite.config.ts for both dev and production builds. */
export const APP_VERSION_INFO = {
  version: __APP_VERSION__,
  commit: __GIT_COMMIT__,
  branch: __GIT_BRANCH__,
  buildTime: __BUILD_TIME__,
} as const;
