import cfg from '../data/kategoriler.json';
const C = cfg as Record<string, {title: string; desc?: string}>;
export const pretty = (s: string) => s.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
export const catTitle = (p: string) => C[p]?.title || pretty(p.split('/').pop()!);
export const catDesc = (p: string) => C[p]?.desc || '';
export const catOrder = (p: string) => { const i = Object.keys(C).indexOf(p); return i < 0 ? 999 : i; };
export const short = (t: string) => t.replace(/^(Hack ?The ?Box|TryHackMe|Hackviser) — /, '').replace(/ Writeup$/, '');
export type Item = {segs: string[]; id: string; title: string; href: string; order?: number};
export type Node = {name: string; path: string; kids: Node[]; items: Item[]};
export function build(items: Item[], label: (p: string) => string, ord: (p: string) => number = () => 0): Node {
  const root: Node = {name: '', path: '', kids: [], items: []};
  for (const it of items) {
    let n = root;
    it.segs.forEach((_, i) => {
      const p = it.segs.slice(0, i + 1).join('/');
      let k = n.kids.find(x => x.path === p);
      if (!k) { k = {name: label(p), path: p, kids: [], items: []}; n.kids.push(k); }
      n = k;
    });
    n.items.push(it);
  }
  const sort = (n: Node) => {
    n.kids.sort((a, b) => ord(a.path) - ord(b.path) || a.name.localeCompare(b.name, 'tr'));
    n.items.sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.title.localeCompare(b.title, 'tr'));
    n.kids.forEach(sort);
  };
  sort(root);
  return root;
}
export const count = (n: Node): number => n.items.length + n.kids.reduce((a, k) => a + count(k), 0);
export const has = (n: Node, id: string): boolean => n.items.some(i => i.id === id) || n.kids.some(k => has(k, id));
export const all = (n: Node): Node[] => n.kids.flatMap(k => [k, ...all(k)]);
export const find = (n: Node, p: string): Node | undefined => (p ? all(n).find(k => k.path === p) : n);
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]!));
export function html(n: Node, cur: string, cat: string, base: string): string {
  return n.kids.map(k => {
    const open = has(k, cur) || cat === k.path || cat.startsWith(k.path + '/');
    const name = base ? `<a href="${base}${k.path}/">${esc(k.name)}</a>` : esc(k.name);
    return `<details${open ? ' open' : ''}><summary>${name} <small>${count(k)}</small></summary>${html(k, cur, cat, base)}</details>`;
  }).join('') + n.items.map(i => `<a href="${i.href}"${i.id === cur ? ' class="on"' : ''}>${esc(i.title)}</a>`).join('');
}
import {getCollection} from 'astro:content';
export async function articlesTree() {
  const a = await getCollection('makaleler');
  return {a, tree: build(a.map(e => ({segs: e.id.split('/').slice(0, -1), id: e.id, title: e.data.title, href: '', order: e.data.order})), catTitle, catOrder)};
}
