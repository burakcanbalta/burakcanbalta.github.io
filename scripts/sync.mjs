// Pentest deposunu çekip src/content/notlar altına Astro içeriği olarak yazar.
import {execSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const REPO = process.env.PENTEST_REPO || 'https://github.com/burakcanbalta/Pentest.git';
let SRC = process.env.PENTEST_DIR || '.cache/pentest';
if (!process.env.PENTEST_DIR) {
  if (fs.existsSync(SRC + '/.git')) execSync(`git -C ${SRC} pull -q`, {stdio: 'inherit'});
  else execSync(`git clone -q --filter=blob:none ${REPO} ${SRC}`, {stdio: 'inherit'});
}
const OUT = 'src/content/notlar';
let OVR = {};
try { OVR = JSON.parse(fs.readFileSync('scripts/basliklar.json', 'utf8')); } catch {}
fs.rmSync(OUT, {recursive: true, force: true});
const dates = {};
let cur = '';
for (const l of execSync(`git -C ${SRC} -c core.quotepath=off log --name-only --pretty=format:@%cs`, {maxBuffer: 1 << 28}).toString().split('\n')) {
  if (l[0] === '@') cur = l.slice(1); else if (l && !dates[l]) dates[l] = cur;
}
const slug = s => s.replace(/[çÇ]/g, 'c').replace(/[ğĞ]/g, 'g').replace(/[ıİ]/g, 'i').replace(/[öÖ]/g, 'o').replace(/[şŞ]/g, 's').replace(/[üÜ]/g, 'u').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'not';
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d, {withFileTypes: true})) {
    if (f.name === '.git') continue;
    const p = path.join(d, f.name);
    if (f.isDirectory()) walk(p); else if (/\.(md|txt)$/i.test(f.name)) files.push(p);
  }
})(SRC);
const used = new Set(), names = {}, notes = [];
for (const fp of files.sort()) {
  const parts = path.relative(SRC, fp).split(path.sep);
  if (parts.length < 2) continue;
  let body = fs.readFileSync(fp, 'utf8');
  if (body.trim().length < 20) continue;
  const file = parts.at(-1), stem = file.replace(/\.(md|txt)$/i, '');
  if (/\.txt$/i.test(file)) body = '```\n' + body.replace(/```/g, '` ``') + '\n```';
  const ls0 = body.split('\n'), first = ls0.findIndex(l => l.trim() !== '');
  let title = '', fromFile = false;
  if (first > -1 && /^# \S/.test(ls0[first])) { title = ls0[first].slice(2).trim(); ls0.splice(first, 1); body = ls0.join('\n'); }
  if (!title) {
    fromFile = true;
    title = stem.replace(/[-_]+/g, ' ').trim();
    title = title.charAt(0).toUpperCase() + title.slice(1);
    if (title.length <= 8 && parts.length > 2) title = `${parts[parts.length - 2]} — ${title}`;
  }
  const key = [...parts.slice(0, -1), stem].join('/').toLowerCase();
  if (OVR[key]) title = OVR[key];
  let sid = [...parts.slice(0, -1), stem].map(slug).join('/'), k = 2;
  while (used.has(sid)) sid = sid.replace(/(-\d+)?$/, '-' + k++);
  used.add(sid);
  if (!names[slug(stem)]) names[slug(stem)] = sid;
  notes.push({parts, sid, title, body, stem, date: dates[parts.join('/')] || new Date().toISOString().slice(0, 10)});
}
for (const n of notes) {
  n.body = n.body.replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (m, a, alias) => {
    const t = names[slug(a)];
    return t ? `[${alias || a.trim()}](/notlar/${t}/)` : (alias || a.trim());
  });
  const folder = n.parts[0], sub = n.parts.slice(1, -1).join(' / ');
  const read = Math.max(1, Math.round(n.body.split(/\s+/).length / 200)) + ' dk';
  const fm = {sid: n.sid, title: n.title, date: n.date, folder, sub, tags: [folder, ...n.parts.slice(1, -1)], read};
  const out = path.join(OUT, n.sid + '.md');
  fs.mkdirSync(path.dirname(out), {recursive: true});
  fs.writeFileSync(out, '---\n' + Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n') + '\n---\n\n' + n.body);
}
console.log(`sync: ${notes.length} not yazıldı`);
