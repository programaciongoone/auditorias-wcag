'use strict';
const fs = require('node:fs');
const path = require('node:path');
const pa11y = require('pa11y');
const puppeteer = require('puppeteer');
const axeSource = require('axe-core').source;
const { inspect } = require('./dom-checks.cjs');

const target = process.env.TARGET_URL;
const out = path.resolve('resultados');
fs.mkdirSync(out, { recursive: true });
const launch = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
const viewport = { width: 1365, height: 900, deviceScaleFactor: 1 };

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function accessBlock(url, title, status) {
  if (/\/\.well-known\/sgcaptcha(?:\/|$)/i.test(new URL(url).pathname) ||
      /^Robot Challenge Screen$/i.test(String(title).trim())) return 'SG_CAPTCHA';
  if ([401, 403, 429, 503].includes(status)) return 'HTTP_ACCESS_BLOCK';
  return null;
}

async function assertAccessible(page, response) {
  const block = accessBlock(page.url(), await page.title(), response?.status());
  if (block) {
    const error = new Error(block + ': acceso no disponible; no se ha auditado la página solicitada.');
    error.code = block;
    throw error;
  }
  if (response && response.status() >= 400) throw new Error('HTTP ' + response.status());
}

async function openPage(browser) {
  const page = await browser.newPage();
  try {
    await page.setViewport(viewport);
    const response = await page.goto(target, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise(resolve => setTimeout(resolve, 1500));
    return { page, response };
  } catch (error) {
    await page.close();
    throw error;
  }
}

async function main() {
  const browser = await puppeteer.launch(launch);
  try {
    const { page, response } = await openPage(browser);
    const metadata = {
      requestedUrl: target,
      finalUrl: page.url(),
      httpStatus: response?.status() ?? null,
      title: await page.title(),
      accessBlock: accessBlock(page.url(), await page.title(), response?.status()),
      viewport,
      timestamp: new Date().toISOString()
    };
    fs.writeFileSync(path.join(out, 'pagina.json'), JSON.stringify(metadata, null, 2));
    await page.screenshot({ path: path.join(out, 'captura.png'), fullPage: true });
    console.log('URL final:', metadata.finalUrl, '| HTTP:', metadata.httpStatus, '| Título:', metadata.title);
    if (metadata.accessBlock || !response || response.status() >= 400) {
      metadata.auditStatus = 'blocked';
      metadata.incomplete = true;
      fs.writeFileSync(path.join(out, 'pagina.json'), JSON.stringify(metadata, null, 2));
      const message = (metadata.accessBlock || 'HTTP_ERROR') + ': auditoría no válida. Se requiere acceso autorizado a la página.';
      fs.writeFileSync(path.join(out, 'access-error.txt'), message);
      fs.writeFileSync(path.join(out, 'informe.html'), '<!doctype html><html lang="es"><meta charset="utf-8"><h1>Auditoría bloqueada</h1><p>' + escapeHtml(message) + '</p><p>URL solicitada: ' + escapeHtml(target) + '</p></html>');
      throw new Error(message);
    }

    const reports = {};
    for (const [name, runner] of [['axe', 'axe'], ['htmlcs', 'htmlcs']]) {
      let enginePage;
      try {
        const opened = await openPage(browser);
        enginePage = opened.page;
        await assertAccessible(enginePage, opened.response);
        if (enginePage.url() !== metadata.finalUrl) throw new Error('URL final distinta de la captura inicial');
        const result = await pa11y(enginePage.url(), {
          browser,
          page: enginePage,
          ignoreUrl: true,
          runners: [runner],
          standard: 'WCAG2AA',
          timeout: 60000,
          wait: 1500,
          viewport: { width: viewport.width, height: viewport.height },
          includeWarnings: false,
          includeNotices: false
        });
        await assertAccessible(enginePage);
        if (enginePage.url() !== metadata.finalUrl) throw new Error('URL final distinta de la captura inicial');
        reports[name] = result;
        fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(result, null, 2));
        console.log(name + ':', result.issues.length, 'incidencias');
      } catch (error) {
        reports[name] = { error: error.message };
        fs.writeFileSync(path.join(out, name + '-error.txt'), error.stack || error.message);
        console.error(name + ' falló:', error.message);
      } finally {
        if (enginePage && !enginePage.isClosed()) await enginePage.close();
      }
    }

    try {
      await assertAccessible(page);
      if (page.url() !== metadata.finalUrl) throw new Error('La página cambió durante la auditoría');
      await page.evaluate(axeSource);
      const expanded = await page.evaluate(async () => window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a','wcag2aa','wcag21a','wcag21aa','best-practice'] }
      }));
      await assertAccessible(page);
      if (page.url() !== metadata.finalUrl) throw new Error('La página cambió durante axe-core');
      const issues = [...expanded.violations.map(v=>[v,'error']), ...expanded.incomplete.map(v=>[v,'warning'])].flatMap(([v,type]) => v.nodes.map(n => ({
        type: v.tags.includes('best-practice') && !v.tags.some(t=>/^wcag(?:2|21)[a]+$/.test(t)) ? 'warning' : type,
        code:v.id, message:v.help, selector:n.target.map(t=>Array.isArray(t)?t.join(' > '):t).join(' > '), context:n.html,
        tags:v.tags, reviewRequired:type==='warning'
      })));
      reports['axe-expanded'] = {issues};
      fs.writeFileSync(path.join(out,'axe-expanded.json'),JSON.stringify(reports['axe-expanded'],null,2));
      fs.writeFileSync(path.join(out,'axe-expanded-raw.json'),JSON.stringify(expanded,null,2));
      const dom = await inspect(page);
      await assertAccessible(page);
      if (page.url() !== metadata.finalUrl) throw new Error('La página cambió durante la comprobación DOM');
      reports.dom = dom;
      fs.writeFileSync(path.join(out,'dom.json'),JSON.stringify(reports.dom,null,2));
    } catch(error) {
      reports.supplemental = {error:error.message};
      fs.writeFileSync(path.join(out,'supplemental-error.txt'),error.stack||error.message);
    }

    // Visualización basada en los selectores reales de Pa11y; sin posiciones inventadas.
    const unique = new Map();
    for (const [engine, report] of Object.entries(reports)) {
      for (const issue of report.issues || []) {
        if (!issue.selector || typeof issue.selector !== 'string') continue;
        const key = engine + ':' + issue.selector + ':' + issue.code;
        if (!unique.has(key)) unique.set(key, { engine, selector: issue.selector, code: issue.code, message: issue.message });
      }
    }
    const visual = { url: metadata.finalUrl, generatedAt: new Date().toISOString(), marked: [], notVisible: [] };
    // Reabrimos la página tras Pa11y y esperamos a que carguen los componentes dinámicos.
    // Los elementos ocultos o ausentes quedan documentados, nunca se inventa su posición.
    try {
      const visualResponse = await page.reload({ waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise(resolve => setTimeout(resolve, 2000));
      await assertAccessible(page, visualResponse);
      if (page.url() !== metadata.finalUrl) throw new Error('URL final distinta en captura anotada');
      const entries = [...unique.values()].sort((a,b)=>Number(/contrast|1_4_3/.test(a.code))-Number(/contrast|1_4_3/.test(b.code))).slice(0, 80);
      for (const item of entries) {
        try {
          const matches = await page.$(item.selector);
          if (!matches.length) { visual.notVisible.push({ ...item, reason: 'selector_no_encontrado' }); continue; }
          let marked = 0;
          for (const handle of matches.slice(0, 20)) {
            const visible = await handle.evaluate(el => {
              const r = el.getBoundingClientRect(), s = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
            });
            if (!visible) continue;
            const label = visual.marked.length + 1;
            await handle.evaluate((el, num) => {
              const r = el.getBoundingClientRect();
              const overlay = document.createElement('div');
              overlay.setAttribute('data-wcag-marker', String(num));
              Object.assign(overlay.style, {
                position: 'absolute', left: (r.left + scrollX) + 'px', top: (r.top + scrollY) + 'px',
                width: Math.max(2, r.width) + 'px', height: Math.max(2, r.height) + 'px',
                border: '4px solid #e11d48', background: 'rgba(225,29,72,.12)',
                boxSizing: 'border-box', zIndex: '2147483646', pointerEvents: 'none'
              });
              const badge = document.createElement('span');
              badge.textContent = String(num);
              Object.assign(badge.style, {
                position: 'absolute', top: '-15px', left: '-12px', background: '#e11d48',
                color: '#fff', font: 'bold 16px Arial', padding: '5px 9px',
                borderRadius: '16px', minWidth: '22px', textAlign: 'center'
              });
              overlay.appendChild(badge);
              document.body.appendChild(overlay);
            }, label);
            visual.marked.push({ number: label, ...item });
            marked++;
          }
          if (!marked) visual.notVisible.push({ ...item, reason: 'elemento_oculto_o_sin_dimensiones' });
          if (matches.length > 20) visual.notVisible.push({ ...item, reason: 'mas_de_20_coincidencias' });
        } catch (e) { visual.notVisible.push({ ...item, reason: 'selector_no_resuelto', detail: String(e.message).slice(0, 160) }); }
      }
      await assertAccessible(page);
      if (page.url() !== metadata.finalUrl) throw new Error('URL final distinta en captura anotada');
      await page.screenshot({ path: path.join(out, 'captura-errores.png'), fullPage: true, captureBeyondViewport: true });
      visual.image = 'captura-errores.png';
    } catch (e) {
      visual.error = String(e.message).slice(0, 300);
      reports.visual = {error: visual.error};
    }
    fs.writeFileSync(path.join(out, 'errores-visuales.json'), JSON.stringify(visual, null, 2));
    console.log('Captura visual:', visual.marked.length, 'marcadores;', visual.notVisible.length, 'sin localización visible');

    const rows = Object.entries(reports).flatMap(([engine, report]) =>
      (report.issues || []).map(issue => '<tr><td>' + escapeHtml(engine) +
        '</td><td>' + escapeHtml(issue.type) + '</td><td>' +
        escapeHtml(issue.code) + '</td><td>' + escapeHtml(issue.message) +
        '</td><td><code>' + escapeHtml(issue.selector) +
        '</code></td><td><code>' + escapeHtml(issue.context) + '</code></td></tr>'));
    const failures = Object.entries(reports).filter(([, r]) => r.error);
    metadata.auditStatus = failures.length ? 'incomplete' : 'completed';
    metadata.incomplete = failures.length > 0;
    fs.writeFileSync(path.join(out, 'pagina.json'), JSON.stringify(metadata, null, 2));
    const html = '<!doctype html><html lang="es"><meta charset="utf-8">' +
      '<title>Auditoría de accesibilidad</title><style>body{font:16px system-ui;margin:2rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #aaa;padding:.6rem;vertical-align:top;overflow-wrap:anywhere}th{background:#eee}code{white-space:pre-wrap}</style>' +
      '<h1>Auditoría de accesibilidad</h1><p>Estado: ' + escapeHtml(metadata.auditStatus) + '</p><p>URL solicitada: ' + escapeHtml(target) +
      '</p><p>URL final: ' + escapeHtml(metadata.finalUrl) +
      '</p><p>Fecha: ' + escapeHtml(metadata.timestamp) +
      '</p><p>axe: ' + escapeHtml(reports.axe.issues?.length ?? 'ERROR') +
      ' · HTML_CodeSniffer: ' + escapeHtml(reports.htmlcs.issues?.length ?? 'ERROR') +
      ' · axe ampliado: ' + escapeHtml(reports['axe-expanded']?.issues?.length ?? 'ERROR') + ' · DOM: ' + escapeHtml(reports.dom?.issues?.length ?? 'ERROR') + '</p><p>Los motores pueden duplicar hallazgos. Las alertas y heurísticas requieren revisión manual. Resultados automáticos: no acreditan por sí solos conformidad WCAG.</p>' +
      (failures.length ? '<p>Fallos técnicos: ' + escapeHtml(failures.map(([n,r]) => n + ': ' + r.error).join('; ')) + '</p>' : '') +
      '<table><thead><tr><th>Motor</th><th>Tipo</th><th>Regla</th><th>Descripción</th><th>Selector</th><th>HTML</th></tr></thead><tbody>' +
      rows.join('') + '</tbody></table></html>';
    fs.writeFileSync(path.join(out, 'informe.html'), html);
    if (failures.length) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { accessBlock };
