import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  basePath: process.env.NEXT_PUBLIC_SEJONG_BASE_PATH || undefined,
  // Only the team URL forwards this one WebSocket path. Timing reads go through the session-bound route.
  async rewrites() {
    const voiceOrigin = process.env.TEAM_VOICE_INTERNAL_ORIGIN || "http://sejong-team-voice:3001";
    return ["/sejong-review", "/sejong-latency"].includes(process.env.NEXT_PUBLIC_SEJONG_BASE_PATH || "")
      ? [{ source: "/voice-ws", destination: new URL("/ws", voiceOrigin).href }]
      : [];
  },
  // Keep the 2GB PoC server's build worker count bounded.
  experimental: { cpus: 1 },
  // `next dev` only. Without an entry the dev server answers /_next/hmr with a bare
  // "Unauthorized" and the page never becomes interactive (buttons do nothing).
  // - *.trycloudflare.com: Cloudflare Quick Tunnel for phone tests. Pattern only; never hardcode the temporary URL.
  // - 127.0.0.1: same machine as localhost, which is allowed by default.
  allowedDevOrigins: process.env.NODE_ENV === "development" ? ["*.trycloudflare.com", "127.0.0.1"] : undefined,
};

export default nextConfig;
