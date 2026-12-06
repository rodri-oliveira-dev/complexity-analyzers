import { access, readdir, readFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../dist', import.meta.url)));
const site = 'https://rodrioliveira.com';
const base = '/complexity-analyzers/';
const htmlFiles = [];

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.name.endsWith('.html')) htmlFiles.push(path);
  }
}
await walk(root);

const attr = (html, name, value) => html.match(new RegExp(`<meta[^>]+${name}=["']${value}["'][^>]+content=["']([^"']+)["']`, 'i'))?.[1]
  ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${name}=["']${value}["']`, 'i'))?.[1];
const link = (html, rel, language) => {
  const tags = [...html.matchAll(/<link\b[^>]*>/gi)].map((match) => match[0]);
  const tag = tags.find((candidate) => new RegExp(`rel=["']${rel}["']`, 'i').test(candidate) && (!language || new RegExp(`hreflang=["']${language}["']`, 'i').test(candidate)));
  return tag?.match(/href=["']([^"']+)["']/i)?.[1];
};

const failures = [];
const indexable = new Set();

function expectedUrl(path, language) {
  const route = path === 'index.html' ? '' : path.replace(/index\.html$/, '');
  const localizedRoute = language === 'pt-BR'
    ? (route.startsWith('pt-br/') ? route : `pt-br/${route}`)
    : route.replace(/^pt-br\//, '');
  return `${site}${base}${localizedRoute}`;
}

for (const file of htmlFiles) {
  const path = relative(root, file).split(sep).join('/');
  const html = await readFile(file, 'utf8');
  const is404 = path === '404.html' || path === 'pt-br/404/index.html';
  const title = html.match(/<title>([^<]+)<\/title>/i)?.[1]?.trim();
  const description = attr(html, 'name', 'description');
  const robots = attr(html, 'name', 'robots');
  const canonical = link(html, 'canonical');
  if (!title) failures.push(`${path}: missing title`);
  if (!description) failures.push(`${path}: missing meta description`);
  if (is404) {
    if (!robots?.includes('noindex')) failures.push(`${path}: 404 must be noindex`);
    continue;
  }
  const currentLanguage = path.startsWith('pt-br/') ? 'pt-BR' : 'en';
  const expectedCanonical = expectedUrl(path, currentLanguage);
  if (canonical !== expectedCanonical) failures.push(`${path}: invalid canonical ${canonical ?? '(missing)'}; expected ${expectedCanonical}`);
  else indexable.add(canonical);
  for (const language of ['en', 'pt-BR']) {
    const alternate = link(html, 'alternate', language);
    const expectedAlternate = expectedUrl(path, language);
    if (alternate !== expectedAlternate) failures.push(`${path}: invalid hreflang ${language} ${alternate ?? '(missing)'}; expected ${expectedAlternate}`);
    if (language === currentLanguage && alternate !== canonical) failures.push(`${path}: current-language alternate must equal canonical`);
  }
  if (attr(html, 'property', 'og:image') !== `${site}${base}social-preview.png`) failures.push(`${path}: invalid Open Graph image`);
  if (attr(html, 'property', 'og:url') !== expectedCanonical) failures.push(`${path}: invalid Open Graph URL`);
  if (attr(html, 'name', 'twitter:image') !== `${site}${base}social-preview.png`) failures.push(`${path}: invalid Twitter image`);
  if (attr(html, 'name', 'twitter:card') !== 'summary_large_image') failures.push(`${path}: invalid Twitter card`);
  const jsonLd = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i)?.[1];
  if (!jsonLd) failures.push(`${path}: missing JSON-LD`);
  else {
    try {
      const graph = JSON.parse(jsonLd)['@graph'];
      const node = (type) => graph.find((item) => [].concat(item['@type']).includes(type));
      const portal = `${site}${base}`;
      for (const [type, id] of [['WebSite', 'website'], ['SoftwareSourceCode', 'software']]) {
        const item = node(type);
        if (item?.url !== portal || item?.['@id'] !== `${portal}#${id}`) failures.push(`${path}: invalid JSON-LD ${type} URL or ID`);
      }
      const home = currentLanguage === 'pt-BR' ? `${portal}pt-br/` : portal;
      if (expectedCanonical !== home) {
        const article = node('TechArticle');
        const breadcrumb = node('BreadcrumbList');
        const items = breadcrumb?.itemListElement;
        const section = expectedCanonical.slice(home.length).split('/')[0];
        if (article?.url !== expectedCanonical || article?.['@id'] !== `${expectedCanonical}#article` ||
            article?.image !== `${portal}social-preview.png` || article?.about?.['@id'] !== `${portal}#software` ||
            article?.isPartOf?.['@id'] !== `${portal}#website`) failures.push(`${path}: invalid JSON-LD article URLs`);
        if (breadcrumb?.['@id'] !== `${expectedCanonical}#breadcrumb` || !Array.isArray(items) ||
            ![2, 3].includes(items.length) || items[0]?.item !== home || items.at(-1)?.item !== expectedCanonical ||
            (items.length === 3 && items[1]?.item !== `${home}${section}/`)) failures.push(`${path}: invalid localized breadcrumb URLs`);
      }
    } catch { failures.push(`${path}: invalid JSON-LD`); }
  }
}

try {
  await access(resolve(root, 'social-preview.png'));
} catch {
  failures.push('missing social-preview.png');
}

const sitemapIndex = await readFile(resolve(root, 'sitemap-index.xml'), 'utf8');
const sitemapFiles = [...sitemapIndex.matchAll(/<loc>[^<]*\/(sitemap-[^<]+\.xml)<\/loc>/g)].map((match) => match[1]);
if (!sitemapFiles.length) failures.push('sitemap-index.xml contains no child sitemap');
const sitemapUrls = new Set();
for (const sitemapFile of sitemapFiles) {
  const xml = await readFile(resolve(root, sitemapFile), 'utf8');
  for (const block of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const location = block[1].match(/<loc>([^<]+)<\/loc>/)?.[1];
    if (!location) continue;
    sitemapUrls.add(location);
    if (!location.startsWith(`${site}${base}`)) failures.push(`${sitemapFile}: URL outside base: ${location}`);
    const alternates = [...block[1].matchAll(/<xhtml:link\b/g)].length;
    if (alternates !== 2) failures.push(`${sitemapFile}: ${location} has ${alternates} alternates; expected 2`);
  }
}
for (const url of indexable) if (!sitemapUrls.has(url)) failures.push(`sitemap missing ${url}`);
for (const url of sitemapUrls) if (!indexable.has(url)) failures.push(`sitemap contains non-indexable ${url}`);

if (failures.length) throw new Error(`SEO validation failed (${failures.length}):\n${failures.join('\n')}`);
console.log(`Validated metadata, JSON-LD, hreflang, and sitemap for ${indexable.size} pages.`);
