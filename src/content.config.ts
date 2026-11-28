import {defineCollection, z} from 'astro:content';
import {glob} from 'astro/loaders';
const base = {title: z.string(), date: z.coerce.date(), tags: z.array(z.string()).default([]), read: z.string().default('')};
export const collections = {
  makaleler: defineCollection({
    loader: glob({pattern: ['**/*.md', '!_*/**', '!**/_*/**'], base: './src/content/makaleler', generateId: ({entry}) => entry.replace(/\.md$/, '')}),
    schema: z.object({...base, sid: z.string().optional(), order: z.number().optional(), updated: z.coerce.date().optional(), excerpt: z.string().default(''), cover: z.string().optional()})
  }),
  notlar: defineCollection({
    loader: glob({pattern: '**/*.md', base: './src/content/notlar', generateId: ({data}) => String(data.sid)}),
    schema: z.object({...base, sid: z.string(), folder: z.string(), sub: z.string().default('')})
  })
};
