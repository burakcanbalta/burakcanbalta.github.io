import {defineConfig} from 'astro/config';
import sitemap from '@astrojs/sitemap';
import slug from 'rehype-slug';
import autolink from 'rehype-autolink-headings';
import external from 'rehype-external-links';
export default defineConfig({
  site: process.env.SITE_URL || 'https://burakcanbalta.github.io',
  integrations: [sitemap()],
  build: {inlineStylesheets: 'never'},
  vite: {build: {assetsInlineLimit: 0}},
  markdown: {
    shikiConfig: {themes: {light: 'github-light', dark: 'github-dark'}, defaultColor: false},
    rehypePlugins: [slug, [autolink, {behavior: 'append', properties: {class: 'anc', 'aria-label': 'Bağlantı'}, content: {type: 'text', value: '#'}}], [external, {target: '_blank', rel: ['noopener', 'noreferrer']}]]
  }
});
