import {defineConfig} from 'astro/config';
import sitemap from '@astrojs/sitemap';
import slug from 'rehype-slug';
import autolink from 'rehype-autolink-headings';
export default defineConfig({
  site: process.env.SITE_URL || 'https://burakcanbalta.github.io',
  integrations: [sitemap()],
  markdown: {
    shikiConfig: {themes: {light: 'github-light', dark: 'github-dark'}, defaultColor: false},
    rehypePlugins: [slug, [autolink, {behavior: 'append', properties: {class: 'anc', 'aria-label': 'Bağlantı'}, content: {type: 'text', value: '#'}}]]
  }
});
