export function GET() {
  const sitemap = new URL('sitemap.xml', import.meta.env.SITE).href;
  return new Response(`User-agent: *\nContent-Signal: search=yes, ai-input=yes, ai-train=no\nAllow: /\nSitemap: ${sitemap}\n`);
}
