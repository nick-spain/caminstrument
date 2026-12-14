import { defineConfig } from 'astro/config';

// `base` is configurable so the same build can deploy under a GitHub Pages
// subpath (e.g. BASE=caminstrument-portfolio) or run at the site root.
export default defineConfig({
  base: process.env.BASE ? `/${process.env.BASE.replace(/^\/+|\/+$/g, '')}` : '/',
  trailingSlash: 'ignore',
});
