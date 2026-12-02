// ПРОВЕРКА РАЗМЕТКИ (02.12.2026, просьба Алекса: «проверь размеры полей, чтобы ничего не
// обрезалось и не наползало»). Обходит сайт настоящим Chromium на ширине компьютера и
// телефона — публичные страницы, кабинет и админку под супер-администратором — и ищет:
//   - выпадающий список, в который не помещается текст варианта (видно только начало);
//   - поле ввода, где не помещается введённое значение, подсказка или дата;
//   - кнопку, текст которой обрезан;
//   - поля, кнопки и подписи, наползающие друг на друга;
//   - страницу, которая шире экрана (горизонтальная прокрутка всей страницы).
//
// Запуск (сайт уже поднят):
//   node tools/layout-audit.mjs http://127.0.0.1:3000 [--user admin --pass …] [--json out.json]
//        [--cabinet-email игрок@почта --cabinet-pass …]   — ещё и личный кабинет игрока
// Пароль можно не писать в командной строке: берётся SUPER_ADMIN_PASSWORD из окружения.
// Путь к браузеру — CHROMIUM_PATH (как у приёмки). Код возврата 1, если найдена ошибка вёрстки
// (пределы экрана — поле уже во всю ширину — печатаются отдельно и ошибкой не считаются).
//
// Модуль экспортирует auditSite() — им же пользуется приёмка.

const SKIP = [
  /\/logout/, /\/delete/, /\/erase/, /\.(docx|xlsx|csv|pdf|zip|svg|png|jpe?g|webp)(\?|$)/i,
  /\/uploads?\//, /\/static\//, /\/judge\//, /\/reset\//, /\/cabinet\/adult\//, /\/download/,
  /\/admin\/guide\.docx/, /\/rating\.(csv|xlsx)/, /\/sitemap\.xml/, /\/robots\.txt/, /\/llms\.txt/,
  /\/donate\/qr/, /\/print/, /\/file\//, /\/doc\//, /\/view\//,
];

/** Сколько страниц одного вида обходить (игрок/1, игрок/2… — одна вёрстка). */
const PER_PATTERN = 2;

function patternOf(path) {
  return path.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\?.*$/, '');
}

/** Замеры внутри страницы. Возвращает список находок. */
function measure() {
  const out = [];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const textWidth = (el, text) => {
    const cs = getComputedStyle(el);
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const ls = parseFloat(cs.letterSpacing) || 0;
    return ctx.measureText(text).width + ls * text.length;
  };
  const visible = (el) => {
    // Ловушки для ботов и спрятанное от людей (aria-hidden) — не разметка для человека.
    if (el.closest('[hidden], template, dialog:not([open]), [aria-hidden="true"]')) return false;
    const d = el.closest('details');
    if (d && !d.open && !el.closest('summary')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    // Визуально скрытое поле (clip, как у зоны загрузки файла) — его рисует подпись-зона.
    const cs = getComputedStyle(el);
    if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)') return false;
    // checkVisibility учитывает и предков: закрытое меню темы (opacity:0) — не на экране.
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  // Поле уже во всю ширину своей формы (на телефоне это ширина экрана) и не в таблице:
  // шире его не сделать. Длинный вариант списка или длинное значение в таком поле — предел
  // самого телефона, а не ошибка вёрстки (значение прокручивается, список при выборе
  // открывается на весь экран с полным текстом). Подсказки пределом не считаются: их
  // всегда можно написать короче.
  const atFullWidth = (el) => {
    if (el.closest('td, th')) return false;
    const box = el.closest('form') || el.parentElement;
    const cs = getComputedStyle(box);
    const room = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    return el.getBoundingClientRect().width >= room - 4;
  };
  const name = (el) => {
    const id = el.id ? `#${el.id}` : '';
    const nm = el.getAttribute('name') ? `[name=${el.getAttribute('name')}]` : '';
    const cls = !id && !nm && el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    const label = (el.labels && el.labels[0] && el.labels[0].textContent.trim()) || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent.trim();
    return `${el.tagName.toLowerCase()}${id}${nm}${cls}${label ? ` «${label.replace(/\s+/g, ' ').slice(0, 40)}»` : ''}`;
  };
  const inner = (el) => {
    const cs = getComputedStyle(el);
    return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  };

  // 1. Выпадающие списки: виден ли целиком выбранный и самый длинный вариант.
  // Стрелка нативного списка занимает ~20 px внутри поля (Chromium).
  for (const el of document.querySelectorAll('select:not([multiple])')) {
    if (!visible(el)) continue;
    const room = inner(el) - 20;
    const opts = [...el.options].filter((o) => !o.hidden);
    if (!opts.length) continue;
    const sel = el.options[el.selectedIndex] || opts[0];
    const longest = opts.reduce((a, o) => (textWidth(el, o.text) > textWidth(el, a.text) ? o : a), opts[0]);
    const need = textWidth(el, longest.text);
    if (need > room + 1) {
      out.push({ kind: 'select', limit: atFullWidth(el), what: name(el), detail: `не помещается «${longest.text}»${sel !== longest ? ` (выбрано «${sel.text}»)` : ''}: нужно ${Math.ceil(need + 20)} px, есть ${Math.floor(room + 20)} px` });
    }
  }

  // 2. Поля ввода: значение, подсказка, дата.
  for (const el of document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=submit]):not([type=button]), textarea')) {
    if (!visible(el)) continue;
    const room = inner(el);
    if (el.type === 'date') {
      const need = textWidth(el, '00.00.0000') + 26; // дата + значок календаря
      if (need > room + 1) out.push({ kind: 'input', what: name(el), detail: `дата не помещается: нужно ${Math.ceil(need)} px, есть ${Math.floor(room)} px` });
      continue;
    }
    if (el.tagName === 'TEXTAREA') continue; // переносит строки сам
    if (el.value && textWidth(el, el.value) > room + 1) {
      out.push({ kind: 'input', limit: atFullWidth(el), what: name(el), detail: `значение «${el.value.slice(0, 40)}» не помещается: нужно ${Math.ceil(textWidth(el, el.value))} px, есть ${Math.floor(room)} px` });
    } else if (!el.value && el.placeholder && textWidth(el, el.placeholder) > room + 1) {
      out.push({ kind: 'placeholder', what: name(el), detail: `подсказка «${el.placeholder.slice(0, 50)}» обрезана: нужно ${Math.ceil(textWidth(el, el.placeholder))} px, есть ${Math.floor(room)} px` });
    }
  }

  // 3. Кнопки: текст не обрезан.
  for (const el of document.querySelectorAll('button, .btn, input[type=submit]')) {
    if (!visible(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible') {
      out.push({ kind: 'button', what: name(el), detail: `текст кнопки обрезан: ${el.scrollWidth} > ${el.clientWidth} px` });
    }
  }

  // 4. Наползание: поля, списки, кнопки, подписи друг на друга.
  const items = [...document.querySelectorAll('input:not([type=hidden]), select, textarea, button, .btn, label, summary.btn')]
    .filter(visible)
    .map((el) => ({ el, r: el.getBoundingClientRect() }));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w > 3 && h > 3) {
        // Ячейка, уехавшая под приклеенную колонку «Действия», — это прокрутка, а не наползание.
        const stickyA = a.el.closest('td, th') && getComputedStyle(a.el.closest('td, th')).position === 'sticky';
        const stickyB = b.el.closest('td, th') && getComputedStyle(b.el.closest('td, th')).position === 'sticky';
        if (stickyA !== stickyB) continue;
        out.push({ kind: 'overlap', what: `${name(a.el)} ↔ ${name(b.el)}`, detail: `наползают на ${Math.round(w)}×${Math.round(h)} px` });
      }
    }
  }

  // 5. Страница шире экрана.
  const sw = document.documentElement.scrollWidth;
  if (sw > window.innerWidth + 1) {
    const wide = [...document.querySelectorAll('body *')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.right > window.innerWidth + 1 && r.width > 0 && !el.closest('.table-scroll, [data-scroll-x]');
    }).slice(0, 3).map(name);
    out.push({ kind: 'page-wide', what: wide.join(', ') || 'страница', detail: `страница шире экрана: ${sw} > ${window.innerWidth} px` });
  }
  return out;
}

async function login(page, base, { user, pass, cabinet }) {
  if (cabinet) {
    await page.goto(`${base}/cabinet/login`);
    await page.fill('#c-email', cabinet.email);
    await page.fill('#c-pass', cabinet.pass);
    await Promise.all([page.waitForNavigation(), page.click('form button[type=submit]')]);
  } else if (user && pass) {
    await page.goto(`${base}/login`);
    await page.fill('#username', user);
    await page.fill('#password', pass);
    await Promise.all([page.waitForNavigation(), page.click('form button[type=submit]')]);
  }
}

/** Плашка cookie висит поверх страницы, пока посетитель не ответил: отвечаем «Отклонить». */
async function dismissCookies(page, base) {
  await page.goto(`${base}/`);
  const no = page.locator('button:has-text("Отклонить")').first();
  if (await no.isVisible().catch(() => false)) await no.click();
}

export async function auditSite({ base, user, pass, cabinet, chromium, executablePath, start = [], widths = [1280, 390], maxPages = 400, log = () => {} }) {
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const findings = [];
  const pagesSeen = [];
  try {
    // Обход под супер-администратором (сайт и админка) и, если задан, под игроком (кабинет).
    const runs = [{ user, pass, entry: ['/', '/admin', ...start] }];
    if (cabinet) runs.push({ cabinet, entry: ['/cabinet'] });
    for (const width of widths) for (const run of runs) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      await dismissCookies(page, base);
      await login(page, base, run);
      const queue = [...run.entry];
      const seen = new Set();
      const perPattern = new Map();
      while (queue.length && seen.size < maxPages) {
        const path = queue.shift();
        if (seen.has(path)) continue;
        const pat = patternOf(path);
        if ((perPattern.get(pat) || 0) >= PER_PATTERN) continue;
        seen.add(path);
        perPattern.set(pat, (perPattern.get(pat) || 0) + 1);
        let res;
        try {
          res = await page.goto(base + path, { waitUntil: 'load', timeout: 20000 });
        } catch {
          continue;
        }
        if (!res || res.status() >= 400 || !/text\/html/.test(res.headers()['content-type'] || '')) continue;
        await page.evaluate(() => document.fonts && document.fonts.ready);
        // Свёрнутые блоки (<details>: «приказ, срок» в «Игроках», разделы инструкции) раскрываются:
        // их содержимое тоже должно помещаться. Всплывающие (содержимое position:absolute — мультивыбор,
        // форма «Это дубль…») закрываются обратно: они и задуманы поверх соседей.
        await page.evaluate(() => document.querySelectorAll('details:not([open])').forEach((d) => {
          d.open = true;
          const popup = [...d.children].some((c) => c.tagName !== 'SUMMARY' && /absolute|fixed/.test(getComputedStyle(c).position));
          if (popup) d.open = false;
        }));
        const found = await page.evaluate(measure);
        for (const f of found) findings.push({ width, path, ...f });
        if (width === widths[0] && !pagesSeen.includes(path)) pagesSeen.push(path);
        log(`${width} ${path}: ${found.length}`);
        const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')));
        for (const href of links) {
          if (!href || !href.startsWith('/') || href.startsWith('//')) continue;
          if (run.cabinet && !href.startsWith('/cabinet')) continue; // под игроком — только кабинет
          const clean = href.split('#')[0];
          if (!clean || SKIP.some((re) => re.test(clean)) || seen.has(clean)) continue;
          queue.push(clean);
        }
      }
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  // Одинаковые находки на однотипных страницах и в повторяющихся строках таблиц — одной строкой.
  const uniq = new Map();
  for (const f of findings) {
    const key = `${f.width}|${patternOf(f.path)}|${f.kind}|${f.what.replace(/\d+/g, 'N')}`;
    if (!uniq.has(key)) uniq.set(key, { ...f, count: 1 });
    else uniq.get(key).count += 1;
  }
  return { pages: pagesSeen, findings: [...uniq.values()] };
}

// --- запуск из командной строки -------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k) => {
    const i = process.argv.indexOf(k);
    return i !== -1 ? process.argv[i + 1] : null;
  };
  const base = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'http://127.0.0.1:3000';
  const { chromium } = await import('playwright');
  const report = await auditSite({
    base,
    user: arg('--user') || process.env.SUPER_ADMIN_USERNAME || 'admin',
    pass: arg('--pass') || process.env.SUPER_ADMIN_PASSWORD,
    cabinet: arg('--cabinet-email') ? { email: arg('--cabinet-email'), pass: arg('--cabinet-pass') || process.env.CABINET_PASSWORD } : null,
    chromium,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    log: process.argv.includes('--verbose') ? (s) => console.log(s) : () => {},
  });
  if (arg('--json')) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(arg('--json'), JSON.stringify(report, null, 2));
  }
  const errors = report.findings.filter((f) => !f.limit);
  const limits = report.findings.filter((f) => f.limit);
  const line = (f) => `[${f.width}px] ${f.path} · ${f.kind} · ${f.what} · ${f.detail}${f.count > 1 ? ` (×${f.count})` : ''}`;
  console.log(`Страниц обойдено: ${report.pages.length}. Ошибок вёрстки: ${errors.length}. Пределов экрана: ${limits.length}.`);
  for (const f of errors) console.log(line(f));
  if (limits.length) {
    console.log('\nПредел экрана (поле уже во всю ширину, длиннее текст не показать):');
    for (const f of limits) console.log('  ' + line(f));
  }
  process.exit(errors.length ? 1 : 0);
}
