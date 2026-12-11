import type { NextConfig } from "next";

// No cacheComponents/partialPrefetching: every screen is a live client dashboard fed by SSE + polling,
// there is nothing useful to prerender and it would force Suspense around every Date.now()/useSearchParams.
const nextConfig: NextConfig = {
  devIndicators: false, // keep the stage screen clean
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
