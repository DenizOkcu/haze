// Derives a Markdown twin (<page>.md) from each built HTML page so that agents
// can request `Accept: text/markdown`. Only <main> is converted; navigation,
// sidebars, copy buttons, scripts and decorative mock UI are dropped.
import { readFile, writeFile, readdir } from 'node:fs/promises';

const site = process.env.PUBLIC_SITE_URL || 'https://denizokcu.github.io/haze/';
const out = new URL(`${process.env.PUBLIC_SITE_OUT_DIR || './dist'}/`, `file://${process.cwd()}/`);
const decode = text => text
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');

// Placeholders keep converted Markdown out of later text passes; each stash uses
// its own delimiters so inline code can nest inside converted blocks.
const stash = ([open, close]) => {
  const items = [];
  const pattern = new RegExp(`${open}(\\d+)${close}`, 'g');
  return {
    get: index => items[index],
    put: text => `${open}${items.push(text) - 1}${close}`,
    restore: text => items.length ? text.replace(pattern, (_, index) => items[index]) : text,
  };
};
// Private-use characters are not whitespace, so cleanup passes cannot swallow them.
const BLOCKS = ['\uE000', '\uE001'], CODE = ['\uE002', '\uE003'], MARKS = ['\uE004', '\uE005'];

// Splits text on a stash's placeholders; odd pieces are placeholder indices.
const splitAll = (text, [open, close]) => text.split(new RegExp(`${open}(\\d+)${close}`));

const fence = code => {
  const marker = '`'.repeat(Math.max(3, ...(code.match(/`+/g) || ['']).map(run => run.length + 1)));
  return `${marker}\n${code.trimEnd()}\n${marker}`;
};

// Converts inline HTML (text, code, strong, links, line breaks) to Markdown.
const inline = (html, page) => {
  const code = stash(CODE), marks = stash(MARKS);
  let text = html
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/g, (_, body) => {
      const value = decode(body.replace(/<[^>]+>/g, ''));
      const marker = '`'.repeat(Math.max(1, ...(value.match(/`+/g) || ['']).map(run => run.length + 1)));
      return code.put(`${marker}${value}${marker}`);
    })
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_, href, body) => marks.put(`[${body.trim()}](${new URL(decode(href), new URL(page, site)).href})`))
    .replace(/<\/?strong\b[^>]*>/g, () => marks.put('**'))
    .replace(/<br\s*\/?>/g, '  \n')
    .replace(/<[^>]+>/g, '');
  text = decode(text)
    .replace(/\s+\n/g, '\n')
    .replace(/([^\n\S]){2,}/g, '$1')
    .replace(/[\\`*_[\]<]/g, match => `\\${match}`)
    .trim();
  return marks.restore(code.restore(text));
};

const toMarkdown = (html, page) => {
  const blocks = stash(BLOCKS);
  const block = text => `\n\n${blocks.put(text)}\n\n`;
  const canonical = new URL(page === 'index.html' ? './' : page, site).href;
  let body = (html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/) || ['', ''])[1];
  // Drop whole subtrees: chrome, controls, and the decorative mock session.
  const subtrees = [...body.matchAll(/<(aside|nav|header|footer|button|script|style)\b[^>]*>|<div\b[^>]*class="[^"]*(?:\bcodeblock-head\b|\bsession\b)[^"]*"[^>]*>/g)];
  for (let i = subtrees.length - 1; i >= 0; i--) {
    const opening = subtrees[i];
    const tag = opening[1] || 'div';
    let depth = 1, end = opening.index + opening[0].length;
    const tags = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'g');
    tags.lastIndex = end;
    for (let match; depth && (match = tags.exec(body));) depth += match[1] ? -1 : 1;
    end = tags.lastIndex;
    body = body.slice(0, opening.index) + body.slice(end);
  }
  body = body
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g, (_, code) => block(fence(decode(code.replace(/<[^>]+>/g, '')))))
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/g, (_, table) => {
      const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map(([, row]) => [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/g)].map(([, cell]) => inline(cell, page).replaceAll('|', '\\|').replace(/\n/g, ' ')));
      const [head, ...rest] = rows;
      const line = cells => `| ${cells.join(' | ')} |`;
      return block([line(head), `| ${head.map(() => '---').join(' | ')} |`, ...rest.map(line)].join('\n'));
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g, (_, level, text) => block(`${'#'.repeat(level)} ${inline(text, page)}`))
    .replace(/<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>/g, (_, text) => block(`**${inline(text, page)}**`))
    .replace(/<hr\b[^>]*>/g, () => block('---'))
    .replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/g, (_, list) => block([...list.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map(([, item]) => {
      // List items may hold blocks (heading + paragraph): keep one bullet per item.
      const parts = [...splitAll(item, BLOCKS)].map((part, index) => (index % 2 ? blocks.get(part) : inline(part, page)));
      const [lead, ...rest] = parts.filter(Boolean);
      const tail = rest.map(part => part.startsWith('```') ? `\n\n${part.replace(/^/gm, '  ')}` : ` — ${part}`);
      return `- ${[lead, ...tail].join("").replace(/(^| )#+ /g, '$1')}`;
    }).join('\n')))
    .replace(/<p\b[^>]*>([\s\S]*?)<\/p>/g, (_, text) => block(inline(text, page)))
    .replace(/<\/?(?:div|section|article|ul|li|details|summary|span|figure|main|thead|tbody|small)\b[^>]*>/g, '\n');
  return `${blocks.restore(inline(body, page))}\n\n---\nSource: ${canonical}\n`;
};

const files = (await readdir(out)).filter(name => name.endsWith('.html'));
for (const name of files) {
  const html = await readFile(new URL(name, out), 'utf8');
  const markdown = toMarkdown(html, name).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '') + '\n';
  await writeFile(new URL(`${name.replace(/\.html$/, '')}.md`, out), markdown);
}
console.log(`Markdown twins written for ${files.length} page(s).`);
