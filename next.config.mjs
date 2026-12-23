import { createNextSecurityHeaders } from '@digitalcanopy/security/next';
import { createSunshadeCspDirectives } from '@digitalcanopy/security';

const cspDirectives = createSunshadeCspDirectives({
  environment: 'production',
  additionalConnectSrc: ['https://*.sunshade.icu', 'wss://*.sunshade.icu'],
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  outputFileTracingIncludes: {
    '/api/health': ['./package.json', './package-lock.json'],
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  transpilePackages: ['@digitalcanopy/ui', '@digitalcanopy/supabase'],
  async headers() {
    return createNextSecurityHeaders({
      environment: 'production',
      csp: cspDirectives,
      // Keep Report-Only until per-request nonce middleware authorizes Next.js inline bootstrap scripts (TASK-SEC-CSP-ROLLOUT).
      cspReportOnly: true,
      hsts: true,
    });
  },
  async redirects() {
    return [
      {
        source: '/docs',
        destination: 'https://docs.sunshade.icu/docs/apps/sunshade-tracker',
        permanent: true,
      },
      {
        source: '/docs/:path*',
        destination: 'https://docs.sunshade.icu/docs/apps/sunshade-tracker',
        permanent: true,
      },
    ];
  },
  webpack: (config) => {
    config.resolve = config.resolve || {};
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      'react-native$': 'react-native-web',
    };
    return config;
  },
};

export default nextConfig;
