const basePath = process.env.NEXT_PUBLIC_SEJONG_BASE_PATH || "";

export function appPath(path: string): string {
  return basePath + path;
}

export function appStorageKey(key: string): string {
  return basePath ? `sejong-preview:${basePath}:${key}` : key;
}

export const APP_SESSION_CHANGE_KEY = appStorageKey("sejong-session-change");
export const PREVIEW_START_VERSION_HEADER = "x-sejong-start-version";
export const PREVIEW_START_VERSION = "3";
