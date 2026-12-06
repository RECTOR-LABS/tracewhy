// @ts-check
import node from '@astrojs/node';
import react from '@astrojs/react';
import vercel from '@astrojs/vercel';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';

// The five directives Astro merges into every CSP response header. The
// generated script-src/style-src hash segments are Astro's own — they are
// rejected by astro's config schema if listed here, and the middleware owns
// the per-register style policy on top (SPEC-FE §3, §9.7 rule 5).
const cspDirectives = [
  "default-src 'none'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'none'",
  "frame-ancestors 'none'",
];

export default defineConfig({
  output: 'server',
  // Standalone Node server for the offline test harness; Vercel otherwise.
  adapter: process.env.ASTRO_TEST === '1' ? node({ mode: 'standalone' }) : vercel({}),
  // External stylesheets only — inlined component styles would break
  // `style-src 'self'` on the permalink register (SPEC-FE §9.7 rule 5).
  build: { inlineStylesheets: 'never' },
  security: {
    csp: {
      algorithm: 'SHA-256',
      directives: cspDirectives,
    },
  },
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
  },
});
