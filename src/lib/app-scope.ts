const basePath = process.env.NEXT_PUBLIC_SEJONG_BASE_PATH || "";

export function appPath(path: string): string {
  return basePath + path;
}

export function appStorageKey(key: string): string {
  return basePath ? `sejong-preview:${basePath}:${key}` : key;
}

export const APP_SESSION_CHANGE_KEY = appStorageKey("sejong-session-change");
