import { sitePages } from '../site-pages.js';

export function GET() {
  const root = new URL(import.meta.env.SITE);
  const links = sitePages.map(([page, title, description]) => {
    const url = new URL(page, root).href;
    return `- [${title}](${url}): ${description}`;
  });
  return new Response(`# haze\n\n> haze is an open-source coding agent for your terminal: it reads, edits, runs commands, delegates work, and verifies the result with any OpenAI-compatible model.\n\n## Documentation\n\n${links.join('\n')}\n\n## Source\n\n- [GitHub repository](https://github.com/DenizOkcu/haze): MIT licensed source code and issues.\n- [npm package](https://www.npmjs.com/package/@denizokcu/haze): install with \`npm i -g @denizokcu/haze\`.\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
