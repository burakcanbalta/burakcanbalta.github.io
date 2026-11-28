import rss from '@astrojs/rss';
import {getCollection} from 'astro:content';
export async function GET(c) {
  const a = (await getCollection('makaleler')).sort((x, y) => +y.data.date - +x.data.date);
  return rss({title: 'burakcanbalta', description: 'Web güvenliği, Active Directory ve pentest yazıları', site: c.site,
    items: a.map(e => ({title: e.data.title, pubDate: e.data.date, description: e.data.excerpt, link: `/makale/${e.id}/`})), customData: '<language>tr</language>'});
}
