import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Шапка, подвал и стили берутся из готовой страницы сайта (public/address/index.html),
// чтобы портал выглядел как сайт и сам обновлялся при правках дизайна.
export function buildLayout(siteDir, sourcePage = 'address/index.html') {
  let html = readFileSync(join(siteDir, sourcePage), 'utf8');
  const absolute = s => s.replace(/(href|src)="(?:\.\.\/)+/g, '$1="/').replace(/url\((['"]?)(?:\.\.\/)+/g, 'url($1/');
  const css = absolute([...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n'));
  const links = [...html.matchAll(/<link rel="stylesheet"[^>]*>/g)].map(m => absolute(m[0]).replace(/ crossorigin/g, '')).join('');
  const htmlAttrs = (html.match(/<html([^>]*)>/) ?? ['', ''])[1];
  const start = html.indexOf('<div class="public-main">');
  const end = html.indexOf('<div class="public-footer">');
  const bodyStart = html.indexOf('<body');
  if (start < 0 || end < 0 || bodyStart < 0) throw new Error('Не найдена разметка страницы сайта');
  const body = html.slice(html.indexOf('>', bodyStart) + 1, html.lastIndexOf('</body>'));
  const relStart = body.indexOf('<div class="public-main">'), relEnd = body.indexOf('<div class="public-footer">');
  const scrub = s => absolute(s.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, ''))
    .replace(/href="\/?index\.html"/g, 'href="/"').replace(/href="\/([^"#]+?)\/index\.html"/g, 'href="/$1/"')
    .replace(/href="\/index\.html#([^"]+)"/g, 'href="/#$1"');
  const before = scrub(body.slice(0, relStart)), after = scrub(body.slice(relEnd));
  html = null;
  return {
    css,
    render({ base, title, crumbs = [], main, v = '', isPublic = false }) {
      const rootHref = isPublic ? '/' : `${base}/`;
      const rootLabel = isPublic ? 'Главная' : 'Отслеживание и кабинет';
      const bc = [`<li class="color-primary"><a href="${rootHref}"><span>${rootLabel}</span></a></li>`,
        ...crumbs.map(c => c.href ? `<li class="color-primary"><a href="${esc(c.href)}"><span> / ${esc(c.title)}</span></a></li>` : `<li><a class="text-decoration-none color-low"><span> / </span><span>${esc(c.title)}</span></a></li>`)].join('');
      const assetBase = isPublic ? '/portal-assets' : `${base}/assets`;
      const testBanner = isPublic ? '' : '<p class="mt-portal-test">Тестовая версия на копии базы 1С. Ссылку не передавайте посторонним.</p>';
      return `<!doctype html><html${htmlAttrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="${isPublic ? 'index,follow' : 'noindex,nofollow'}"><meta name="referrer" content="same-origin">
<title>${esc(title)} — Master Транс</title>${links}<link rel="stylesheet" href="${assetBase}/site.css?v=${v}"><link rel="stylesheet" href="${assetBase}/portal.css?v=${v}"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><script src="/site.js" defer></script></head>
<body>${before}<div class="public-main"><div class="mt-portal"><div class="page-header"><div class="public-container public-container-mobile"><h1>${esc(title)}</h1><ul class="page-header-breadcrumbs">${bc}</ul></div></div>
<div class="public-container public-container-mobile mt-portal-body">${testBanner}${main}</div></div></div>${after}</body></html>`;
    },
  };
}
