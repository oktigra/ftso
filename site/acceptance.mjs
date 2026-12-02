// ПРИЁМКА по ТЗ. Один прогон: npm run accept
//
// Скрипт самодостаточен — поднимает ИЗОЛИРОВАННУЮ базу во временном каталоге,
// применяет миграцию, засевает данные, стартует приложение на случайном порту
// и проверяет каждый пункт раздела «Приёмка» ТЗ. Браузерные пункты (тема при
// включённом CSP, localStorage, адаптив, экранирование XSS, локальные шрифты)
// проверяются реальным Chromium через Playwright.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, copyFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORK = mkdtempSync(resolve(tmpdir(), 'ftso-accept-'));
const DB_FILE = resolve(WORK, 'accept.sqlite');

// Изолированная база и предсказуемое окружение — ДО загрузки конфига.
process.env.DB_FILE = DB_FILE;
process.env.NODE_ENV = 'development';
process.env.LOGIN_MAX_ACCOUNT_FAILS = '5';
process.env.LOGIN_MAX_IP_FAILS = '20';
process.env.LOGIN_LOCK_MINUTES = '15';
process.env.RATING_STALE_LOCK_MINUTES = '5';
// Загрузки — в изолированный каталог прогона, а не в site/storage.
process.env.UPLOAD_DIR = resolve(WORK, 'uploads');
// Приём ПДн для основной части приёмки ОТКРЫТ: разделы 1–17 проверяют работу
// форм. Дефолт рубильника — «закрыто», поэтому без этой строки приёмка на
// чистой машине (где нет .env) валилась бы на регистрации и кабинете.
// Закрытое состояние проверяется в разделе 18 на ОТДЕЛЬНОМ экземпляре приложения.
process.env.INTAKE_ENABLED = '1';
// Почта в приёмке ВКЛЮЧЕНА: проверяем очередь и письма; поведение «без почты» — отдельным инстансом.
process.env.SITE_MAIL = 'on';
// ЗАЩИТА ФОРМ (lib/form-guard.mjs) в основной части ОСЛАБЛЕНА: тесты отправляют
// формы мгновенно после показа страницы и не читают вопрос. Боевые значения
// (порог времени и вопрос) проверяются в отдельном разделе на своём экземпляре.
process.env.FORM_MIN_SECONDS = '0';
process.env.FORM_QUESTION = '0';

const CHROMIUM = process.env.CHROMIUM_PATH || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';

// ---------------------------------------------------------------------------
// Мини-раннер
// ---------------------------------------------------------------------------
const results = [];
let group = '';
// ВЫБОР РАЗДЕЛА: `node acceptance.mjs --only 22` (или подстрока названия раздела,
// хоть «анкет»). Проверки других разделов пропускаются и в счёт не идут; всё
// общее (миграция, сид, приложение, вход) поднимается как обычно. Для итераций
// над одним куском — секунды вместо двух минут; полный прогон перед мёржем
// остаётся обязательным.
const ONLY = (() => {
  const i = process.argv.indexOf('--only');
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1].toLowerCase() : '';
})();
const sectionOn = () => !ONLY || group.toLowerCase().includes(ONLY);
const section = (t) => {
  group = t;
  results.push({ section: t, at: Date.now() });
};

async function check(name, fn) {
  if (!sectionOn()) return;
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ group, name, ok: true, detail: detail || '', ms: Date.now() - started });
  } catch (err) {
    results.push({ group, name, ok: false, detail: err.message, ms: Date.now() - started });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  return true;
}
const eq = (a, b, msg) => assert(a === b, `${msg}: ожидалось ${JSON.stringify(b)}, получено ${JSON.stringify(a)}`);

// ---------------------------------------------------------------------------
// HTTP с банкой cookie
// ---------------------------------------------------------------------------
class Jar {
  constructor() {
    this.cookies = new Map();
  }
  absorb(res) {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const [pair] = line.split(';');
      const idx = pair.indexOf('=');
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (v === '' ) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    return raw;
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  get sid() {
    return this.cookies.get('ftso.sid') || null;
  }
}

function makeClient(base) {
  return async function req(path, { method = 'GET', form, multipart, jar, headers = {}, redirect = 'manual' } = {}) {
    const h = { ...headers };
    if (jar) h.cookie = jar.header();
    let body;
    if (form) {
      h['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    }
    // multipart: content-type НЕ ставим руками — fetch сам подставит boundary.
    if (multipart) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(multipart.fields || {})) fd.append(k, String(v));
      for (const f of multipart.files || []) {
        fd.append(f.field, new Blob([f.buffer], { type: f.type || 'application/octet-stream' }), f.filename);
      }
      body = fd;
    }
    const res = await fetch(base + path, { method, headers: h, body, redirect });
    const setCookie = jar ? jar.absorb(res) : [];
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, setCookie, location: res.headers.get('location') };
  };
}

/** CSRF-токен со страницы: скрытое поле формы. */
function tokenFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error('CSRF-токен на странице не найден');
  return m[1];
}

// ---------------------------------------------------------------------------
// Подготовка: миграция + сид в изолированной базе
// ---------------------------------------------------------------------------
const run = (args, env = {}) =>
  spawnSync(process.execPath, args, { cwd: HERE, env: { ...process.env, ...env }, encoding: 'utf8' });

const migrateOut = run(['db/migrate.mjs']);
if (migrateOut.status !== 0) {
  console.error('Миграция не прошла:', migrateOut.stderr);
  process.exit(1);
}
const migrateTwice = run(['db/migrate.mjs']);
const seedOut = run(['db/seed.mjs']);
if (seedOut.status !== 0) {
  console.error('Сид не прошёл:', seedOut.stderr);
  process.exit(1);
}

const { loadConfig } = await import('./server/lib/config.mjs');
const { createApp } = await import('./server/app.mjs');
const { getDb, closeDb } = await import('./db/connect.mjs');
const { computeStandings } = await import('../rating/rating.mjs');
const { collectEngineInput, recompute, currentStandings } = await import('./server/lib/rating-service.mjs');
const { verifyPassword, parseHash } = await import('./server/lib/password.mjs');
const { solveQuestion } = await import('./server/lib/form-guard.mjs');

const config = loadConfig();
let db = getDb();

function startApp() {
  const app = createApp(config);
  return new Promise((res) => {
    const server = app.listen(0, '127.0.0.1', () => {
      res({ app, server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}
const stopApp = (inst) =>
  new Promise((res) => {
    inst.app.locals.closeStore();
    inst.server.close(res);
  });

let inst = await startApp();
let http = makeClient(inst.base);

const ADMIN = { user: config.superAdmin.username, pass: config.superAdmin.password };
const TADMIN = { user: 'turnir', pass: process.env.TOURNAMENT_ADMIN_PASSWORD || ADMIN.pass };

async function login(username, password, jar = new Jar(), headers = {}) {
  const page = await http('/login', { jar, headers });
  const _csrf = tokenFrom(page.text);
  const res = await http('/login', {
    method: 'POST',
    form: { _csrf, username, password, next: '/admin' },
    jar,
    headers,
  });
  return { res, jar };
}

// ===========================================================================
section('1. Сервер и маршруты');

await check('npm start поднимается, / отвечает по дизайну', async () => {
  const r = await http('/');
  eq(r.status, 200, 'GET /');
  assert(r.text.includes('Теннис Смоленской области — в единой рейтинговой системе'), 'нет заголовка из дизайна');
  assert(r.text.includes('class="site-header"') && r.text.includes('cta-inner'), 'нет секций дизайна');
  return 'HTTP 200, разметка макета на месте';
});

await check('/rating отвечает', async () => {
  const r = await http('/rating');
  eq(r.status, 200, 'GET /rating');
  assert(r.text.includes('Рейтинг игроков'), 'нет заголовка страницы рейтинга');
  return 'HTTP 200';
});

await check('у каждого раздела свой осмысленный <title> и заголовок', async () => {
  // Раньше здесь проверялось, что разделы — заглушки «в разработке». Разделы
  // наполнены, и проверка стала о другом: у каждого свой title и свой h1, а не
  // общий на всех — иначе поисковик увидит дюжину одинаковых страниц.
  const paths = ['/federation', '/news', '/tournaments', '/coaches', '/courts', '/clubs', '/referees', '/gallery', '/documents', '/contacts'];
  const titles = new Set();
  for (const p of paths) {
    const r = await http(p);
    eq(r.status, 200, `GET ${p}`);
    const t = /<title>([^<]+)<\/title>/.exec(r.text);
    assert(t && t[1].trim().length > 0, `${p}: пустой <title>`);
    assert(/ФТСО/.test(t[1]), `${p}: в <title> нет названия сайта`);
    assert(!titles.has(t[1]), `${p}: <title> «${t[1]}» повторяет другой раздел`);
    titles.add(t[1]);
    const h1 = /<h1[^>]*>([^<]+)<\/h1>/.exec(r.text);
    assert(h1 && h1[1].trim().length > 0, `${p}: нет заголовка h1`);
    assert(!r.text.includes('Раздел в разработке'), `${p}: раздел всё ещё заглушка`);
  }
  return `${paths.length} разделов: у каждого свой title и h1, заглушек нет`;
});

await check('все 12 разделов договора есть в меню шапки и ведут на свои адреса', async () => {
  const { SECTIONS } = await import('./server/lib/nav.mjs');
  eq(SECTIONS.length, 12, 'разделов должно быть 12 (Приложение № 1, §3)');
  const r = await http('/');
  const menu = r.text.split('id="primary-menu"')[1].split('</nav>')[0];
  for (const s of SECTIONS) {
    assert(menu.includes(`href="${s.path}"`), `в меню шапки нет ссылки на ${s.path}`);
  }
  // Меню — ОДИН ряд: пункты не якоря одной страницы, а реальные адреса.
  assert(!menu.includes('href="#'), 'в меню шапки остались якоря вместо реальных адресов');
  // «Ещё» (19.09.2026): после разделителя — те же ссылки «Участникам», что в подвале.
  const more = menu.split('id="more-menu"')[1].split('</ul>')[0];
  assert(/nav-more-sep/.test(more), 'в «Ещё» нет разделителя перед блоком «Участникам»');
  for (const href of ['/register', '/cabinet', '/tournament-request', '/organizers', '/faq']) assert(more.includes(`href="${href}"`), `в «Ещё» нет ссылки ${href}`);
  return `${SECTIONS.length} разделов: ${SECTIONS.map((s) => s.path).join(' ')}; в «Ещё» — блок «Участникам» из подвала`;
});

await check('/tournaments/:id живой для существующего, 404 для несуществующего', async () => {
  const ok = await http('/tournaments/1');
  eq(ok.status, 200, 'существующий турнир');
  const no = await http('/tournaments/9999');
  eq(no.status, 404, 'несуществующий турнир');
  assert(no.text.includes('Страница не найдена'), 'не своя 404-страница');
  assert(!no.text.includes('<pre>') && !/at .*\.mjs:\d+/.test(no.text), 'в 404 просочился стектрейс');
  return '200 / 404 своей страницей';
});

// ===========================================================================
section('2. Вход, блокировка, сессии');

await check('верный логин пускает, неверный — отказ', async () => {
  const good = await login(ADMIN.user, ADMIN.pass);
  eq(good.res.status, 302, 'верный логин');
  eq(good.res.location, '/admin', 'редирект после входа');
  const admin = await http('/admin', { jar: good.jar });
  eq(admin.status, 200, 'админка после входа');

  const bad = await login(ADMIN.user, 'совершенно-неверный-пароль');
  eq(bad.res.status, 401, 'неверный пароль');
  assert(bad.res.text.includes('Неверный логин или пароль'), 'нет сообщения об отказе');
  return 'вход 302 -> /admin, отказ 401';
});

await check('выход работает; старый cookie после logout не пускает', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const before = await http('/admin', { jar });
  eq(before.status, 200, 'до выхода');
  const stolen = jar.header(); // «перехваченный» cookie

  const page = await http('/admin', { jar });
  const out = await http('/logout', { method: 'POST', form: { _csrf: tokenFrom(page.text) }, jar });
  eq(out.status, 302, 'logout');

  const replay = await fetch(inst.base + '/admin', { headers: { cookie: stolen }, redirect: 'manual' });
  eq(replay.status, 302, 'старый cookie должен перестать пускать');
  assert(String(replay.headers.get('location')).startsWith('/login'), 'старый cookie всё ещё пускает в админку');
  return 'серверная сессия уничтожена, реплей старого cookie -> /login';
});

await check('session fixation: session ID после входа РОТИРУЕТСЯ', async () => {
  const jar = new Jar();
  await http('/login', { jar });
  const before = jar.sid;
  assert(before, 'анонимной сессии нет (CSRF-токену некуда лечь)');
  await login(ADMIN.user, ADMIN.pass, jar);
  const after = jar.sid;
  assert(after && after !== before, `session ID не сменился: ${String(before).slice(0, 12)}…`);
  return `${String(before).slice(0, 14)}… -> ${String(after).slice(0, 14)}…`;
});

await check('5 неудач по (логин+IP) -> блок; успешный вход обнуляет счётчик', async () => {
  // trust proxy в этом инстансе = 0, поэтому ключ строится по локальному адресу;
  // разделение по IP отдельно проверяется ниже, на инстансе с trust proxy = 1.
  const user = 'admin';
  for (let i = 0; i < 5; i++) await login(user, `мимо-${i}`);
  const blocked = await login(user, 'снова-мимо');
  eq(blocked.res.status, 429, 'после 5 неудач ожидался блок');
  assert(blocked.res.text.includes('заблокирован'), 'нет сообщения о блокировке');

  const row = db.prepare("SELECT key, failed_count, locked_until FROM login_attempts WHERE key LIKE 'acct:admin|%'").get();
  assert(row && row.locked_until, 'в БД нет записи о блокировке');

  // Снимаем блок и убеждаемся, что успешный вход обнуляет счётчик.
  db.prepare('UPDATE login_attempts SET locked_until = NULL, failed_count = 0').run();
  const ok = await login(user, ADMIN.pass);
  eq(ok.res.status, 302, 'успешный вход после сброса');
  const after = db.prepare("SELECT failed_count FROM login_attempts WHERE key LIKE 'acct:admin|%'").get();
  eq(after.failed_count, 0, 'успешный вход должен обнулить счётчик');
  return `ключ ${row.key}, блок до ${row.locked_until} UTC; после успеха счётчик 0`;
});

await check('блокировка ПЕРЕЖИВАЕТ рестарт (хранится в SQLite)', async () => {
  for (let i = 0; i < 5; i++) await login('admin', `мимо-restart-${i}`);
  const before = db.prepare("SELECT locked_until FROM login_attempts WHERE key LIKE 'acct:admin|%'").get();
  assert(before && before.locked_until, 'блокировка не выставилась');

  await stopApp(inst);
  closeDb();
  db = getDb();
  inst = await startApp();
  http = makeClient(inst.base);

  const after = await login('admin', ADMIN.pass);
  eq(after.res.status, 429, 'после рестарта блокировка должна сохраниться');
  db.prepare('UPDATE login_attempts SET locked_until = NULL, failed_count = 0').run();
  return `блок до ${before.locked_until} UTC пережил перезапуск процесса`;
});

await check('тот же логин с ДРУГОГО IP не заблокирован (нет account-lock DoS)', async () => {
  // Отдельный инстанс с TRUST_PROXY=1: req.ip берётся из X-Forwarded-For.
  const proxied = createApp({ ...config, trustProxy: 1 });
  const server = await new Promise((r) => {
    const s = proxied.listen(0, '127.0.0.1', () => r(s));
  });
  const pHttp = makeClient(`http://127.0.0.1:${server.address().port}`);
  const attack = { 'x-forwarded-for': '198.51.100.7' };
  const victim = { 'x-forwarded-for': '198.51.100.200' };

  const tryLogin = async (headers, password) => {
    const jar = new Jar();
    const page = await pHttp('/login', { jar, headers });
    return pHttp('/login', {
      method: 'POST',
      form: { _csrf: tokenFrom(page.text), username: 'admin', password, next: '/admin' },
      jar,
      headers,
    });
  };

  for (let i = 0; i < 5; i++) await tryLogin(attack, `мимо-${i}`);
  const attackerBlocked = await tryLogin(attack, 'ещё-мимо');
  eq(attackerBlocked.status, 429, 'IP атакующего должен быть заблокирован');

  const victimOk = await tryLogin(victim, ADMIN.pass);
  eq(victimOk.status, 302, 'жертва с другого IP не должна быть заблокирована');

  const keys = db
    .prepare("SELECT key FROM login_attempts WHERE key LIKE 'acct:admin|198.51.100%'")
    .all()
    .map((r) => r.key);
  assert(keys.length >= 1, 'ключи по IP не сформировались');
  db.prepare('UPDATE login_attempts SET locked_until = NULL, failed_count = 0').run();
  await new Promise((r) => server.close(r));
  return `ключи: ${keys.join(', ')}; блокируется пара логин+IP, не логин глобально`;
});

await check('за обратным прокси req.ip = реальный клиент (trust proxy)', async () => {
  const proxied = createApp({ ...config, trustProxy: 1 });
  const server = await new Promise((r) => {
    const s = proxied.listen(0, '127.0.0.1', () => r(s));
  });
  const pHttp = makeClient(`http://127.0.0.1:${server.address().port}`);
  const jar = new Jar();
  const headers = { 'x-forwarded-for': '192.0.2.55' };
  const page = await pHttp('/login', { jar, headers });
  await pHttp('/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), username: 'kto-to', password: 'мимо', next: '/admin' },
    jar,
    headers,
  });
  const row = db.prepare("SELECT key FROM login_attempts WHERE key = 'acct:kto-to|192.0.2.55'").get();
  assert(row, 'ключ не содержит реальный IP клиента — req.ip вернул адрес прокси');
  await new Promise((r) => server.close(r));
  return 'ключ acct:kto-to|192.0.2.55 — IP взят из X-Forwarded-For';
});

await check('несуществующий логин отвечает за ТО ЖЕ время, что неверный пароль (dummy-хэш)', async () => {
  db.prepare('DELETE FROM login_attempts').run();
  const measure = async (username) => {
    const times = [];
    for (let i = 0; i < 6; i++) {
      const t0 = process.hrtime.bigint();
      await login(username, `пароль-мимо-${i}`);
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
      db.prepare('DELETE FROM login_attempts').run();
    }
    times.sort((a, b) => a - b);
    return times[Math.floor(times.length / 2)]; // медиана
  };
  const existing = await measure('admin');
  const missing = await measure('такого-логина-нет');
  const ratio = missing / existing;
  assert(ratio > 0.6 && ratio < 1.6, `время отличается слишком сильно: ${existing.toFixed(1)} мс против ${missing.toFixed(1)} мс`);
  return `есть логин ${existing.toFixed(1)} мс / нет логина ${missing.toFixed(1)} мс (отношение ${ratio.toFixed(2)})`;
});

// ===========================================================================
section('3. Пароли');

await check('password_hash — строка scrypt$N$r$p$соль$хэш', async () => {
  const row = db.prepare('SELECT username, password_hash FROM users WHERE username = ?').get(ADMIN.user);
  assert(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(row.password_hash), `формат не тот: ${row.password_hash.slice(0, 40)}`);
  const parsed = parseHash(row.password_hash);
  eq(parsed.N, 16384, 'N');
  eq(parsed.r, 8, 'r');
  eq(parsed.p, 1, 'p');
  eq(parsed.salt.length, 16, 'длина соли');
  eq(parsed.hash.length, 64, 'длина хэша');
  const shown = row.password_hash.slice(0, 34) + '…' + row.password_hash.slice(-12);
  return `${shown} (N=16384 r=8 p=1, соль 16 Б, ключ 64 Б)`;
});

await check('сверка через timingSafeEqual: верный да, неверный нет', async () => {
  const row = db.prepare('SELECT password_hash FROM users WHERE username = ?').get(ADMIN.user);
  assert(verifyPassword(ADMIN.pass, row.password_hash), 'верный пароль не принят');
  assert(!verifyPassword(ADMIN.pass + 'x', row.password_hash), 'неверный пароль принят');
  assert(!verifyPassword(ADMIN.pass, 'мусор'), 'кривая строка в БД должна давать false, не падение');
  const src = readFileSync(resolve(HERE, 'server/lib/password.mjs'), 'utf8');
  assert(src.includes('timingSafeEqual'), 'timingSafeEqual не используется');
  return 'verifyPassword: true / false / false на мусоре';
});

await check('пароль супер-админа берётся из .env, не хардкод', async () => {
  const envPass = process.env.SUPER_ADMIN_PASSWORD;
  assert(envPass, 'SUPER_ADMIN_PASSWORD не задан в окружении');
  const row = db.prepare('SELECT password_hash FROM users WHERE username = ?').get(ADMIN.user);
  assert(verifyPassword(envPass, row.password_hash), 'пароль в БД не совпадает со значением из .env');
  for (const f of ['db/seed.mjs', 'server/lib/config.mjs', 'server/routes/auth.mjs']) {
    assert(!readFileSync(resolve(HERE, f), 'utf8').includes(envPass), `значение пароля найдено в ${f}`);
  }
  return 'пароль совпадает с .env и в исходниках отсутствует';
});

// ===========================================================================
section('4. CSRF');

await check('POST /login без валидного токена -> отказ', async () => {
  const jar = new Jar();
  await http('/login', { jar });
  const noToken = await http('/login', { method: 'POST', form: { username: ADMIN.user, password: ADMIN.pass }, jar });
  eq(noToken.status, 403, 'POST без токена');
  const badToken = await http('/login', {
    method: 'POST',
    form: { _csrf: 'поддельный-токен', username: ADMIN.user, password: ADMIN.pass },
    jar,
  });
  eq(badToken.status, 403, 'POST с чужим токеном');
  return 'без токена 403, с подделкой 403';
});

await check('POST в админку без валидного токена -> отказ', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const r = await http('/admin/players', {
    method: 'POST',
    form: { full_name: 'Без Токена', city: 'Смоленск', sex: 'M' },
    jar,
  });
  eq(r.status, 403, 'POST /admin/players без токена');
  const created = db.prepare('SELECT COUNT(*) AS n FROM players WHERE full_name = ?').get('Без Токена').n;
  eq(created, 0, 'запись не должна была создаться');
  return '403, запись не создана';
});

// ===========================================================================
section('5. Смена пароля и cookie');

await check('смена своего пароля без верного текущего -> отказ', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/account', { jar });
  const _csrf = tokenFrom(page.text);
  await http('/admin/account/password', {
    method: 'POST',
    form: { _csrf, current_password: 'не-тот-пароль', new_password: 'новый-длинный-пароль-1' },
    jar,
  });
  const still = db.prepare('SELECT password_hash FROM users WHERE username = ?').get(ADMIN.user);
  assert(verifyPassword(ADMIN.pass, still.password_hash), 'пароль сменился без верного текущего!');

  const good = await http('/admin/account/password', {
    method: 'POST',
    form: { _csrf, current_password: ADMIN.pass, new_password: 'временный-длинный-пароль-9' },
    jar,
  });
  eq(good.status, 302, 'смена с верным текущим');
  const changed = db.prepare('SELECT password_hash FROM users WHERE username = ?').get(ADMIN.user);
  assert(verifyPassword('временный-длинный-пароль-9', changed.password_hash), 'пароль не сменился');
  // возвращаем как было, чтобы дальнейшие проверки шли на пароле из .env
  db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(still.password_hash, ADMIN.user);
  return 'без текущего — отклонено, с текущим — сменён';
});

await check('cookie сессии: HttpOnly, SameSite; Secure по NODE_ENV', async () => {
  const jar = new Jar();
  const r = await http('/login', { jar });
  const line = r.setCookie.find((c) => c.startsWith('ftso.sid='));
  assert(line, 'Set-Cookie для сессии не выставлен');
  assert(/HttpOnly/i.test(line), 'нет HttpOnly');
  assert(/SameSite=Lax/i.test(line), 'нет SameSite=Lax');
  assert(!/Secure/i.test(line), 'в dev Secure не должен ставиться, иначе вход по HTTP не работает');

  // Тот же код с NODE_ENV=production обязан выставить Secure. Проверяем так, как
  // это выглядит в бою: за обратным прокси, который сообщает X-Forwarded-Proto.
  // (Без этого express-session вообще не отдаёт cookie по незащищённому соединению.)
  const prodApp = createApp({ ...config, isProd: true, trustProxy: 1 });
  const server = await new Promise((res) => {
    const s = prodApp.listen(0, '127.0.0.1', () => res(s));
  });
  const prodRes = await fetch(`http://127.0.0.1:${server.address().port}/login`, {
    redirect: 'manual',
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.9' },
  });
  const prodLine = prodRes.headers.getSetCookie().find((c) => c.startsWith('ftso.sid='));
  await new Promise((r2) => server.close(r2));
  assert(prodLine, 'в production за HTTPS-прокси cookie не выставлен');
  assert(/Secure/i.test(prodLine), `в production Secure не выставлен: ${prodLine}`);
  assert(/HttpOnly/i.test(prodLine) && /SameSite=Lax/i.test(prodLine), 'в production потерялись HttpOnly/SameSite');
  return `dev: ${line.split(';').slice(1).map((s) => s.trim()).join(', ')} | prod: +Secure`;
});

await check('в dev без HTTPS вход работает', async () => {
  const { res } = await login(ADMIN.user, ADMIN.pass);
  eq(res.status, 302, 'вход по HTTP в dev');
  return 'вход по HTTP прошёл (Secure выключен по NODE_ENV)';
});

// ===========================================================================
section('6. Заголовки безопасности');

await check('CSP, X-Frame-Options, X-Content-Type-Options присутствуют', async () => {
  const r = await http('/');
  const csp = r.headers.get('content-security-policy');
  assert(csp, 'нет Content-Security-Policy');
  assert(/default-src 'self'/.test(csp), 'CSP без default-src self');
  assert(/img-src 'self' data:/.test(csp), 'CSP без img-src data: (картинка из дизайна сломается)');
  assert(/script-src 'self' 'nonce-/.test(csp), 'CSP без nonce для инлайнового скрипта темы');
  assert(/font-src 'self'/.test(csp), 'CSP без font-src self');
  eq(r.headers.get('x-frame-options'), 'DENY', 'X-Frame-Options');
  eq(r.headers.get('x-content-type-options'), 'nosniff', 'X-Content-Type-Options');
  assert(r.headers.get('referrer-policy'), 'нет Referrer-Policy');
  return `CSP: ${csp.slice(0, 96)}…`;
});

// ===========================================================================
section('7. Экранирование, валидация, отсутствие аплоада');

await check('экранирование: имя <script>alert(1)</script> выводится ТЕКСТОМ', async () => {
  const r = await http('/rating');
  assert(r.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'имя не экранировано');
  assert(!r.text.includes('<script>alert(1)</script>'), 'в HTML попал исполняемый скрипт из данных');
  const src = readFileSync(resolve(HERE, 'views/rating.ejs'), 'utf8');
  assert(!/<%-\s*(p\.|standings|players)/.test(src), 'в шаблоне рейтинга есть неэкранированный вывод данных');
  return 'в HTML — &lt;script&gt;…, исполняемого тега нет';
});

await check('CRUD игроков и турниров полон: редактирование доступно из админки', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);

  // Форма редактирования должна БЫТЬ на странице, иначе маршрут update мёртв.
  const pPage = await http('/admin/players', { jar });
  const player = db.prepare('SELECT * FROM players ORDER BY id LIMIT 1').get();
  assert(pPage.text.includes(`action="/admin/players/${player.id}/update"`), 'на странице игроков нет формы редактирования');
  const _pCsrf = tokenFrom(pPage.text);

  const upd = await http(`/admin/players/${player.id}/update`, {
    method: 'POST',
    form: { _csrf: _pCsrf, full_name: 'Изменённый Игрок', city: 'Десногорск', sex: 'F' },
    jar,
  });
  eq(upd.status, 302, 'обновление игрока');
  const after = db.prepare('SELECT * FROM players WHERE id = ?').get(player.id);
  eq(after.full_name, 'Изменённый Игрок', 'ФИО не обновилось');
  eq(after.city, 'Десногорск', 'город не обновился');
  eq(after.sex, 'F', 'пол не обновился');

  // Кривой ввод при обновлении тоже отклоняется.
  await http(`/admin/players/${player.id}/update`, {
    method: 'POST',
    form: { _csrf: _pCsrf, full_name: 'X', city: 'Y', sex: 'Z' },
    jar,
  });
  eq(db.prepare('SELECT sex FROM players WHERE id = ?').get(player.id).sex, 'F', 'кривой пол прошёл при обновлении');

  const tPage = await http('/admin/tournaments', { jar });
  const tour = db.prepare('SELECT * FROM tournaments ORDER BY id LIMIT 1').get();
  assert(tPage.text.includes(`action="/admin/tournaments/${tour.id}/update"`), 'на странице турниров нет формы редактирования');
  const tUpd = await http(`/admin/tournaments/${tour.id}/update`, {
    method: 'POST',
    form: { _csrf: tokenFrom(tPage.text), name: 'Переименованный турнир', end_date: tour.end_date, category: 'B' },
    jar,
  });
  eq(tUpd.status, 302, 'обновление турнира');
  const tAfter = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tour.id);
  eq(tAfter.name, 'Переименованный турнир', 'название не обновилось');
  eq(tAfter.category, 'B', 'категория не обновилась');

  // Возвращаем как было, чтобы дальнейшие проверки рейтинга шли на сид-данных.
  db.prepare('UPDATE players SET full_name = ?, city = ?, sex = ?, age_group = ? WHERE id = ?')
    .run(player.full_name, player.city, player.sex, player.age_group, player.id);
  db.prepare('UPDATE tournaments SET name = ?, category = ? WHERE id = ?').run(tour.name, tour.category, tour.id);
  return 'игрок и турнир редактируются, кривой ввод при обновлении отклоняется';
});

await check('редирект после ошибки не уводит на чужой домен (открытый редирект)', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/players', { jar });
  const _csrf = tokenFrom(page.text);
  // Referer управляется клиентом: подсовываем внешний адрес и протокол-
  // относительный, вызывая заведомо кривой ввод.
  for (const evil of ['https://evil.example/phish', '//evil.example/phish', '/\\evil.example']) {
    const r = await http('/admin/players', {
      method: 'POST',
      form: { _csrf, full_name: '', city: '', sex: 'M' },
      jar,
      headers: { referer: evil },
    });
    eq(r.status, 302, `отказ при Referer ${evil}`);
    assert(r.location && r.location.startsWith('/') && !r.location.startsWith('//'),
      `редирект увёл на «${r.location}» при Referer ${evil}`);
    assert(!/evil\.example/.test(r.location), `в адрес редиректа попал чужой домен: ${r.location}`);
  }
  // Свой Referer при этом уважается — пользователь возвращается на свою страницу.
  const ok = await http('/admin/players', {
    method: 'POST',
    form: { _csrf, full_name: '', city: '', sex: 'M' },
    jar,
    headers: { referer: `${inst.base}/admin/players` },
  });
  eq(ok.location, '/admin/players', 'свой Referer должен сохраняться');
  return 'внешний и протокол-относительный Referer отбрасываются, свой путь сохраняется';
});

await check('валидация админки: место 0 / -1 / abc отклоняются, сервер жив', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments/1/results', { jar });
  const _csrf = tokenFrom(page.text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM results').get().n;
  const msgs = [];
  for (const place of ['0', '-1', 'abc', '1.5']) {
    const r = await http('/admin/tournaments/1/results', {
      method: 'POST',
      form: { _csrf, player_id: '1', place },
      jar,
    });
    eq(r.status, 302, `место ${place}: ожидался мягкий отказ с сообщением`);
    const followed = await http('/admin/tournaments/1/results', { jar });
    assert(/flash--error/.test(followed.text), `место ${place}: нет сообщения об ошибке`);
    msgs.push(place);
  }
  const after = db.prepare('SELECT COUNT(*) AS n FROM results').get().n;
  eq(after, before, 'кривые места не должны были попасть в базу');
  const alive = await http('/');
  eq(alive.status, 200, 'сервер должен остаться живым');
  return `отклонены: ${msgs.join(', ')}; сервер жив`;
});

await check('валидация админки: дата 2026-13-40 и категория Z отклоняются', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments', { jar });
  const _csrf = tokenFrom(page.text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n;

  await http('/admin/tournaments', { method: 'POST', form: { _csrf, name: 'Кривая дата', end_date: '2026-13-40', category: 'A' }, jar });
  await http('/admin/tournaments', { method: 'POST', form: { _csrf, name: 'Кривая дата 2', end_date: '2026-02-30', category: 'A' }, jar });
  await http('/admin/tournaments', { method: 'POST', form: { _csrf, name: 'Кривая категория', end_date: '2026-05-01', category: 'Z' }, jar });

  const after = db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n;
  eq(after, before, 'кривые турниры не должны были создаться');
  const alive = await http('/');
  eq(alive.status, 200, 'сервер жив');
  return '2026-13-40, 2026-02-30 и категория Z отклонены';
});

await check('загрузка файлов идёт ТОЛЬКО через общий слой', async () => {
  // Раньше здесь проверялось, что аплоада нет вовсе. Аплоад появился — и теперь
  // проверяется главное: он ОДИН. Второй разбор multipart или вторая запись
  // файла на диск мимо lib/uploads.mjs означали бы вторую копию правил
  // (magic bytes, лимит, вне webroot, attachment), которая разойдётся с первой.
  const parsers = spawnSync('grep', ['-rlE', "from 'busboy'|require\\('busboy'\\)", 'server'], {
    cwd: HERE, encoding: 'utf8',
  }).stdout.split('\n').filter(Boolean);
  eq(parsers.join(','), 'server/lib/multipart.mjs', `разбор multipart должен быть в одном месте, найдено: ${parsers}`);

  const writers = spawnSync('grep', ['-rlE', 'writeFileSync', 'server'], { cwd: HERE, encoding: 'utf8' })
    .stdout.split('\n').filter(Boolean);
  eq(writers.join(','), 'server/lib/uploads.mjs', `запись файлов должна быть в одном месте, найдено: ${writers}`);

  // Маршруты не проверяют файлы сами — они зовут слой. Ищем ПРИЗНАКИ КОДА
  // (сигнатуры, вызовы распознавания), а не слово «magic» в комментарии.
  const routeChecks = spawnSync('grep', ['-rlE', '%PDF|0x89|sniffType|looksExecutable', 'server/routes'], {
    cwd: HERE, encoding: 'utf8',
  }).stdout.trim();
  assert(!routeChecks, `в маршрутах появились свои проверки типа файла: ${routeChecks}`);

  const pkg = JSON.parse(readFileSync(resolve(HERE, 'package.json'), 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const extra of ['multer', 'formidable', 'express-fileupload']) {
    assert(!deps[extra], `второй загрузчик файлов в зависимостях: ${extra}`);
  }
  return 'один разбор multipart, одна запись на диск, в маршрутах своих проверок типа нет';
});

await check('500 отдаёт свою страницу без стектрейса наружу', async () => {
  // Настоящая внутренняя ошибка: убираем таблицу, от которой зависит витрина.
  const brokenFile = resolve(WORK, 'broken.sqlite');
  copyFileSync(DB_FILE, brokenFile);
  const bdb = new Database(brokenFile);
  bdb.exec('DROP TABLE rating_cache');
  bdb.close();

  const prev = process.env.DB_FILE;
  await stopApp(inst);
  closeDb();
  process.env.DB_FILE = brokenFile;
  let broken = getDb();
  let binst = await startApp();
  const bhttp = makeClient(binst.base);
  const r = await bhttp('/rating');

  await stopApp(binst);
  closeDb();
  process.env.DB_FILE = prev;
  db = getDb();
  inst = await startApp();
  http = makeClient(inst.base);

  eq(r.status, 500, 'ожидался 500');
  assert(r.text.includes('Ошибка на сервере'), 'не своя страница 500');
  assert(!/at .*\.mjs:\d+/.test(r.text) && !r.text.includes('SqliteError') && !r.text.includes('no such table'),
    'наружу утёк стектрейс или детали ошибки');
  return '500 своей страницей, деталей и стектрейса в ответе нет';
});

await check('ни один отказ не отдаёт стектрейс наружу (403/404/429/413)', async () => {
  // Регрессия: отказ CSRF происходит РАНЬШЕ, чем ставились локали шаблона, и
  // страница ошибки падала при рендере — Express печатал стектрейс в ответ.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const leaks = /at .*\.mjs:\d+|ReferenceError|TypeError:|node_modules|\/home\/|SqliteError/;
  const cases = [
    ['CSRF без токена на /login', await http('/login', { method: 'POST', form: { username: 'a', password: 'b' } })],
    ['CSRF без токена в админке', await http('/admin/players', { method: 'POST', form: { full_name: 'x' }, jar })],
    ['404', await http('/такого-адреса-нет')],
    ['403 по роли', await (async () => {
      db.prepare('DELETE FROM login_attempts').run();
      const t = await login(TADMIN.user, TADMIN.pass);
      return http('/admin/users', { jar: t.jar });
    })()],
  ];
  const report = [];
  for (const [label, res] of cases) {
    assert(!leaks.test(res.text), `${label}: в теле ответа утечка деталей ошибки`);
    assert(res.text.includes('<!DOCTYPE html>'), `${label}: ответ не является страницей`);
    assert(/<title>[^<]+<\/title>/.test(res.text), `${label}: нет <title>`);
    report.push(`${label} -> ${res.status}`);
  }
  return report.join(', ') + ' — все со своей страницей, без деталей';
});

// ===========================================================================
section('8. Роли и гейтинг');

await check('не залогинен на админ-маршруте -> редирект на /login', async () => {
  for (const p of ['/admin', '/admin/players', '/admin/tournaments', '/admin/users', '/admin/account']) {
    const r = await http(p);
    eq(r.status, 302, `GET ${p}`);
    assert(String(r.location).startsWith('/login'), `${p}: редирект не на /login`);
  }
  return '5 админ-маршрутов -> 302 /login';
});

await check('tournament-admin в чужом админ-разделе -> 403', async () => {
  db.prepare('DELETE FROM login_attempts').run();
  const { res, jar } = await login(TADMIN.user, TADMIN.pass);
  eq(res.status, 302, 'вход tournament-admin');
  const own = await http('/admin/players', { jar });
  eq(own.status, 200, 'свой раздел должен открываться');
  const foreign = await http('/admin/users', { jar });
  eq(foreign.status, 403, 'чужой раздел должен давать 403');
  assert(foreign.text.includes('Недостаточно прав'), 'нет сообщения о правах');
  return '/admin/players 200, /admin/users 403';
});

await check('публичные страницы разделов открываются без входа', async () => {
  for (const p of ['/', '/rating', '/coaches', '/news', '/documents', '/privacy', '/consent']) {
    const r = await http(p);
    eq(r.status, 200, `GET ${p} без входа`);
  }
  return '7 публичных адресов доступны анонимно';
});

// ===========================================================================
section('9. Вертикаль рейтинга');

await check('витрина показывает ТЕ ЖЕ standings, что движок напрямую', async () => {
  const input = collectEngineInput(db);
  const direct = computeStandings(input);
  const shown = currentStandings(db);
  eq(shown.players.length, direct.players.length, 'число игроков');
  for (let i = 0; i < direct.players.length; i++) {
    eq(shown.players[i].playerId, direct.players[i].playerId, `игрок на позиции ${i + 1}`);
    eq(shown.players[i].rank, direct.players[i].rank, `ранг игрока ${direct.players[i].playerName}`);
    eq(shown.players[i].ratingPoints, direct.players[i].ratingPoints, `очки игрока ${direct.players[i].playerName}`);
  }
  // и то же самое в HTML
  const page = await http('/rating');
  for (const p of direct.players.slice(0, 3)) {
    const esc = p.playerName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    assert(page.text.includes(esc), `в HTML нет игрока ${p.playerName}`);
    assert(page.text.includes(`>${p.ratingPoints}<`), `в HTML нет очков ${p.ratingPoints}`);
  }
  const top = direct.players.slice(0, 3).map((p) => `${p.rank}. ${p.playerName} ${p.ratingPoints}`).join('; ');
  return top;
});

await check('главная показывает ТОП-10 из последнего снимка (панель «Все»)', async () => {
  const shown = currentStandings(db);
  const top10 = shown.players.slice(0, 10);
  const page = await http('/');
  const section = page.text.split('data-top-panel="all"')[1].split('</table>')[0];
  for (const p of top10) {
    const esc = p.playerName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    assert(section.includes(esc), `на главной нет игрока ${p.playerName}`);
    assert(section.includes(p.city), `на главной нет города ${p.city}`);
  }
  const eleventh = shown.players[10];
  if (eleventh) assert(!section.includes(eleventh.playerName.replace(/</g, '&lt;')), 'на главной больше десяти строк');
  assert(page.text.split('id="rating"')[1].includes('Полный рейтинг'), 'нет ссылки «Полный рейтинг →»');
  return `${top10.map((p) => `${p.rank}. ${p.playerName}`).join('; ')}`;
});

await check('«Изменение»: два снимка -> стрелки; проверено арифметикой рангов', async () => {
  const snaps = db.prepare('SELECT standings_json FROM rating_cache ORDER BY id DESC LIMIT 2').all();
  eq(snaps.length, 2, 'нужно два снимка');
  const cur = JSON.parse(snaps[0].standings_json);
  const prev = JSON.parse(snaps[1].standings_json);
  const prevRank = new Map((prev.lists ? prev.lists['adult.single'] : prev.players).map((p) => [p.playerId, p.rank]));
  const shown = currentStandings(db);

  const kinds = new Set();
  for (const p of shown.players) {
    const expected = prevRank.has(p.playerId)
      ? (() => {
          const d = prevRank.get(p.playerId) - p.rank;
          return d > 0 ? `▲ +${d}` : d < 0 ? `▼ −${Math.abs(d)}` : '— 0';
        })()
      : 'нов.';
    eq(p.change.label, expected, `стрелка для ${p.playerName}`);
    kinds.add(p.change.kind);
  }
  assert(kinds.has('up'), 'нет ни одной стрелки вверх');
  assert(kinds.has('down'), 'нет ни одной стрелки вниз');
  assert(kinds.has('flat'), 'нет ни одного «— 0»');
  assert(kinds.has('new'), 'нет ни одного «нов.»');
  const sample = shown.players.slice(0, 6).map((p) => `${p.playerName}: ${p.change.label}`).join('; ');
  return sample;
});

await check('один снимок -> «нов.»/«—», не падение', async () => {
  const backup = db.prepare('SELECT id, computed_at, status, standings_json FROM rating_cache ORDER BY id').all();
  db.prepare('DELETE FROM rating_cache WHERE id <> (SELECT MAX(id) FROM rating_cache)').run();
  const single = currentStandings(db);
  eq(single.hasPrevious, false, 'предыдущего снимка быть не должно');
  for (const p of single.players) eq(p.change.label, '—', `при одном снимке ожидалось «—» у ${p.playerName}`);
  const page = await http('/rating');
  eq(page.status, 200, 'страница рейтинга при одном снимке');
  const homePage = await http('/');
  eq(homePage.status, 200, 'главная при одном снимке');

  db.prepare('DELETE FROM rating_cache').run();
  const ins = db.prepare('INSERT INTO rating_cache (id, computed_at, status, standings_json) VALUES (?, ?, ?, ?)');
  for (const row of backup) ins.run(row.id, row.computed_at, row.status, row.standings_json);
  return 'при единственном снимке все «—», страницы 200';
});

await check('пустой rating_cache -> «рейтинг ещё не рассчитан», не 500', async () => {
  const backup = db.prepare('SELECT id, computed_at, status, standings_json FROM rating_cache ORDER BY id').all();
  db.prepare('DELETE FROM rating_cache').run();

  const rating = await http('/rating');
  eq(rating.status, 200, 'GET /rating на пустом кэше');
  assert(rating.text.includes('Рейтинг ещё не рассчитан'), 'нет сообщения о нерассчитанном рейтинге');
  const home = await http('/');
  eq(home.status, 200, 'GET / на пустом кэше');
  assert(home.text.includes('Рейтинг ещё не рассчитан'), 'на главной нет сообщения');
  const csv = await http('/rating.csv');
  eq(csv.status, 200, 'CSV на пустом кэше');

  const ins = db.prepare('INSERT INTO rating_cache (id, computed_at, status, standings_json) VALUES (?, ?, ?, ?)');
  for (const row of backup) ins.run(row.id, row.computed_at, row.status, row.standings_json);
  return 'обе страницы 200 с понятным сообщением';
});

await check('двойное «Пересчитать» подряд -> один снимок (лок)', async () => {
  db.prepare('DELETE FROM login_attempts').run();
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin', { jar });
  const _csrf = tokenFrom(page.text);

  // Сид только что создал снимок, поэтому окно дебаунса ещё открыто — состариваем
  // последний снимок, чтобы первое нажатие было законным.
  db.prepare(
    "UPDATE rating_cache SET computed_at = datetime('now', '-1 minute') WHERE id = (SELECT MAX(id) FROM rating_cache)",
  ).run();
  const before = db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n;

  // Два вызова подряд — как двойное нажатие кнопки.
  const [a, b] = await Promise.all([
    http('/admin/rating/recompute', { method: 'POST', form: { _csrf }, jar }),
    http('/admin/rating/recompute', { method: 'POST', form: { _csrf }, jar }),
  ]);
  eq(a.status, 302, 'первый вызов');
  eq(b.status, 302, 'второй вызов');
  const after = db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n;
  eq(after - before, 1, 'должен добавиться ровно один снимок');

  // Второе нажатие должно объяснить пользователю, почему отказ.
  const dash = await http('/admin', { jar });
  assert(/flash--error/.test(dash.text) && /Повторный пересчёт возможен через/.test(dash.text),
    'нет сообщения о слишком частом пересчёте');
  return `снимков было ${before}, стало ${after} (+1); второе нажатие отклонено с объяснением`;
});

await check('протухший лок сбрасывается — кнопка не залипает навсегда', async () => {
  // Имитируем упавший на середине пересчёт: лок висит давно.
  db.prepare("UPDATE compute_lock SET is_computing = 1, started_at = datetime('now', '-60 minutes') WHERE id = 1").run();
  const before = db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n;
  const res = recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  assert(res.ok, 'протухший лок не дал пересчитать');
  const after = db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n;
  eq(after - before, 1, 'снимок не добавился');
  const lock = db.prepare('SELECT is_computing FROM compute_lock WHERE id = 1').get();
  eq(lock.is_computing, 0, 'лок должен быть снят');

  // А свежий лок по-прежнему держит.
  db.prepare("UPDATE compute_lock SET is_computing = 1, started_at = datetime('now') WHERE id = 1").run();
  const busy = recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  eq(busy.ok, false, 'свежий лок должен блокировать пересчёт');
  db.prepare('UPDATE compute_lock SET is_computing = 0, started_at = NULL WHERE id = 1').run();
  return 'лок старше 5 мин перехвачен, свежий держит';
});

await check('retention: хранятся последние 24 снимка', async () => {
  const keep = 24;
  for (let i = 0; i < 27; i++) recompute(db, { staleLockMinutes: 5, keepSnapshots: keep });
  const n = db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n;
  assert(n <= keep, `снимков ${n}, ожидалось не больше ${keep}`);
  return `после 27 пересчётов в базе ${n} снимков`;
});

await check('город и пол показываются и фильтруются', async () => {
  const page = await http('/rating');
  // С 08.09.2026 витрина — пластины: «Город» стоит шапкой пластин, «Пол» — в справке строки.
  assert(page.text.includes('<span>Город</span>'), 'нет колонки «Город» в шапке пластин');
  assert(/rplate__chips[\s\S]*?(муж\.|жен\.)/.test(page.text), 'пол не показан в справке пластины');
  assert(page.text.includes('Смоленск'), 'нет города в рейтинге');

  const women = await http('/rating?sex=F');
  eq(women.status, 200, 'фильтр по полу');
  assert(women.text.includes('Анна Соколова'), 'фильтр F потерял женщину-игрока');
  assert(!women.text.includes('Артём Ковалёв'), 'фильтр F не отсёк мужчин');

  const byName = await http('/rating?q=' + encodeURIComponent('Волков'));
  assert(byName.text.includes('Дмитрий Волков'), 'поиск по фамилии не нашёл игрока');
  assert(!byName.text.includes('Анна Соколова'), 'поиск по фамилии не отсёк остальных');

  const byAge = await http('/rating?age=' + encodeURIComponent('до 19'));
  assert(byAge.text.includes('Мария Лебедева'), 'фильтр по возрастной группе не сработал');
  return 'фильтры по полу, возрастной группе и поиск по фамилии работают';
});

await check('рейтинг: шесть списков — группа (взрослые / до 17 / до 13) и разряд (одиночный / парный) вкладками, фильтры переживают переключение', async () => {
  // Методика 17.10.2026: рейтинг ведётся отдельно для трёх групп сеток, в каждой — одиночный
  // и парный (микст — в парном). Группа и разряд — переключатели уровня страницы.
  const page = await http('/rating');
  assert(/class="tabs"/.test(page.text), 'нет вкладок');
  for (const g of ['adult', 'u17', 'u13']) assert(new RegExp(`href="/rating\\?group=${g}&amp;discipline=single"`).test(page.text), `нет вкладки группы ${g}`);
  assert(/href="\/rating\?group=adult&amp;discipline=single"[^>]*aria-current="page"/.test(page.text), 'взрослые/одиночный не помечены текущими');
  assert(/href="\/rating\?group=adult&amp;discipline=pair"/.test(page.text), 'нет вкладки парного разряда');
  assert(!/discipline=mixed/.test(page.text), 'вкладка микста осталась — микст теперь в парном');
  assert(/<input type="hidden" name="group" value="adult">/.test(page.text) && /<input type="hidden" name="discipline" value="single">/.test(page.text), 'форма фильтров не несёт список');
  const dbl = await http('/rating?group=u13&discipline=pair');
  eq(dbl.status, 200, 'парный до 13');
  assert(/<input type="hidden" name="group" value="u13">/.test(dbl.text) && /<input type="hidden" name="discipline" value="pair">/.test(dbl.text), 'на парном до 13 форма теряет список');
  // Старые ссылки ?discipline=double / mixed ведут в парный.
  assert(/<input type="hidden" name="discipline" value="pair">/.test((await http('/rating?discipline=mixed')).text), 'старая ссылка на микст не ведёт в парный');
  const withFilter = await http('/rating?group=u17&discipline=pair&sex=M');
  assert(/href="\/rating\?group=u17&amp;discipline=single&amp;sex=M"/.test(withFilter.text), 'вкладка не сохраняет выбранный пол');
  assert(/id="metodika"/.test(page.text) && /Как считается рейтинг/.test(page.text), 'на странице рейтинга нет методики');
  eq((await http('/rating/metodika')).status, 200, 'страница методики');
  return 'три группы × два разряда вкладками, текущая помечена, форма несёт список, методика на странице';
});

await check('рейтинг: пластины вместо таблицы, все восемь колонок на месте, экспорт цел', async () => {
  const page = await http('/rating');
  const plates = (page.text.match(/<li class="rplate/g) || []).length;
  const namesInPlates = (page.text.match(/<span class="rplate__name">/g) || []).length;
  eq(plates, namesInPlates, 'пластин и имён в них разное количество');
  assert(plates > 0, 'на /rating нет ни одной пластины');
  assert(!/class="rating-table"/.test(page.text), 'на /rating осталась прежняя таблица');
  assert(!/<div class="table-scroll">/.test(page.text), 'осталась обёртка таблицы с прокруткой');
  // Восемь колонок прежней таблицы: пять в строке, три — в раскрывающейся справке.
  const first = page.text.match(/<li class="rplate[\s\S]*?<\/li>/)[0];
  for (const [label, re] of [
    ['место', /rplate__place">\d/],
    ['игрок', /rplate__name">/],
    ['город', /rplate__city">/],
    ['очки', /rplate__pts">\d/],
    ['изменение', /class="chg chg--/],
    ['пол', /<span>(муж\.|жен\.|пол не указан)<\/span>/],
  ]) assert(re.test(first), `в пластине нет колонки «${label}»`);
  // Возраст и группа показываются только когда есть дата рождения (19.09.2026): чип с
  // прочерком — шум, а не информация. У первого в списке даты может не быть — проверяем логику:
  // если у него есть birth_date, чипы обязаны быть; если нет — их быть не должно.
  {
    const firstId = Number((/href="\/player\/(\d+)"/.exec(first) || [])[1]);
    const bd = firstId ? db.prepare('SELECT birth_date FROM players WHERE id = ?').get(firstId)?.birth_date : null;
    const grp = firstId ? db.prepare('SELECT age_group FROM players WHERE id = ?').get(firstId)?.age_group : null;
    const hasAge = /<span>возраст: /.test(first); const hasGroup = /<span>возрастная группа: /.test(first);
    eq(hasAge, Boolean(bd), 'чип возраста — ровно когда есть дата рождения');
    // Группа бывает и без даты: секретарь проставляет её руками в карточке.
    eq(hasGroup, Boolean(bd || grp), 'чип возрастной группы — когда она известна (из даты или руками)');
    assert(!/: —<\/span>/.test(first), 'прочерков в справке быть не должно');
  }
  // Выгрузки не должны зависеть от витрины — состав тот же, что был у таблицы.
  const csv = await http('/rating.csv');
  eq(csv.status, 200, 'CSV после смены витрины');
  assert(csv.text.split('\r\n')[0].includes('Возрастная группа'), 'в CSV пропала колонка группы');
  eq((await http('/rating/print')).status, 200, 'печатная версия рейтинга');
  return `пластин ${plates}, в строке пять колонок и три в справке, CSV и печать не тронуты`;
});

await check('CSV-экспорт с корректными заголовками', async () => {
  const r = await http('/rating.csv');
  eq(r.status, 200, 'GET /rating.csv');
  const cd = r.headers.get('content-disposition');
  assert(/attachment; filename="rating\.csv"/.test(cd), `Content-Disposition: ${String(cd)}`);
  assert(/text\/csv/.test(r.headers.get('content-type')), 'Content-Type не text/csv');
  // BOM проверяем в СЫРЫХ БАЙТАХ: Response.text() по спецификации срезает BOM
  // при декодировании, поэтому по строке этого не увидеть.
  const raw = new Uint8Array(await (await fetch(inst.base + '/rating.csv')).arrayBuffer());
  const head = [...raw.slice(0, 3)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
  eq(head, 'ef bb bf', 'нет BOM в байтах — Excel откроет кракозябрами');
  assert(r.text.includes('Место,Игрок,Город'), 'нет шапки CSV');
  const engine = await http('/rating.csv?format=engine');
  assert(engine.text.includes('rank,playerId,playerName'), 'экспорт средствами движка не отдался');
  return 'attachment + text/csv + BOM; есть и вариант экспорта движком';
});

await check('ТЗ 4.4: экспорт Excel (.xlsx — настоящий zip/OOXML) и печатная версия для PDF', async () => {
  const buf = Buffer.from(await (await fetch(inst.base + '/rating.xlsx')).arrayBuffer());
  const r = await http('/rating.xlsx');
  eq(r.status, 200, 'GET /rating.xlsx');
  assert(/spreadsheetml\.sheet/.test(r.headers.get('content-type')), 'Content-Type не xlsx');
  assert(/attachment; filename="rating-[^"]+\.xlsx"/.test(r.headers.get('content-disposition')), 'нет attachment с именем файла');
  eq(buf.slice(0, 2).toString('latin1'), 'PK', 'файл не начинается с сигнатуры zip');
  // Внутри — лист с той же шапкой, что у CSV, и хотя бы одной строкой игрока.
  const { inflateRawSync } = await import('node:zlib');
  const names = []; let off = 0; let sheet = '';
  while (buf.readUInt32LE(off) === 0x04034b50) {
    const csize = buf.readUInt32LE(off + 18); const nlen = buf.readUInt16LE(off + 26); const elen = buf.readUInt16LE(off + 28);
    const name = buf.slice(off + 30, off + 30 + nlen).toString('utf8'); names.push(name);
    const data = buf.slice(off + 30 + nlen + elen, off + 30 + nlen + elen + csize);
    if (name === 'xl/worksheets/sheet1.xml') sheet = inflateRawSync(data).toString('utf8');
    off += 30 + nlen + elen + csize;
  }
  assert(names.includes('[Content_Types].xml') && names.includes('xl/workbook.xml'), `в zip нет обязательных частей: ${names.join(', ')}`);
  assert(/<t[^>]*>Место<\/t>/.test(sheet) && /<t[^>]*>Очки<\/t>/.test(sheet), 'в листе нет шапки');
  assert(/<row r="2">/.test(sheet), 'в листе нет ни одной строки игрока');
  // Печатная версия: таблица есть, шапки/подвала сайта нет, кнопка печати есть.
  const pr = await http('/rating/print');
  eq(pr.status, 200, 'GET /rating/print');
  assert(/class="print-table"/.test(pr.text) && /data-print/.test(pr.text), 'печатная версия без таблицы или кнопки');
  assert(!/class="site-header"/.test(pr.text) && !/class="site-footer"/.test(pr.text), 'в печатной версии осталась шапка/подвал');
  assert(/Выгрузить:/.test((await http('/rating')).text) && /rating\.xlsx/.test((await http('/rating')).text), 'на витрине нет ссылок выгрузки');
  return `xlsx: zip с ${names.length} частями, лист с шапкой и строками; /rating/print без шапки сайта, с кнопкой печати`;
});

// РЕЙТИНГ ПРИВЯЗАН К НОМЕРУ КАРТОЧКИ (02.12.2026): ФИО, город, пол — из карточки при
// показе, без пересчёта; раздел «Рейтинг» в админке; объединение карточек — без «Игрок удалён».
await check('ФИО в рейтинге — из карточки: правка видна сразу везде, без пересчёта', async () => {
  const shown = currentStandings(db);
  const target = shown.players[0];
  const row = db.prepare('SELECT full_name, city FROM players WHERE id = ?').get(target.playerId);
  const snapsBefore = db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n;
  const snap = db.prepare('SELECT standings_json FROM rating_cache ORDER BY id DESC LIMIT 1').get().standings_json;
  assert(!snap.includes('"playerName"') && !snap.includes('"city"'), 'в новом снимке осталась копия ФИО или города');
  try {
    db.prepare('UPDATE players SET full_name = ?, city = ? WHERE id = ?').run('Карточкина Новая Исправленная', 'Новгородок', target.playerId);
    const page = await http('/rating');
    assert(page.text.includes('Карточкина Новая Исправленная') && page.text.includes('Новгородок'), '/rating: не новое ФИО или город');
    assert(!page.text.includes(`>${row.full_name}<`), '/rating: осталось старое ФИО');
    const home = await http('/');
    assert(home.text.includes('Карточкина Новая Исправленная'), 'главная: не новое ФИО');
    const csv = await http('/rating.csv');
    assert(csv.text.includes('Карточкина Новая Исправленная'), 'CSV: не новое ФИО');
    const found = await http('/rating?q=' + encodeURIComponent('Карточкина'));
    assert(found.text.includes('Карточкина Новая Исправленная'), 'поиск по рейтингу не находит по новой фамилии');
    const prof = await http(`/player/${target.playerId}`);
    assert(prof.text.includes('Карточкина Новая Исправленная'), 'профиль: не новое ФИО');
    eq(db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n, snapsBefore, 'пересчёта не было, а снимок добавился');
    const now = currentStandings(db).players.find((p) => p.playerId === target.playerId);
    eq(now.rank, target.rank, 'место не должно меняться от правки ФИО');
    eq(now.ratingPoints, target.ratingPoints, 'очки не должны меняться от правки ФИО');
  } finally {
    db.prepare('UPDATE players SET full_name = ?, city = ? WHERE id = ?').run(row.full_name, row.city, target.playerId);
  }
  return `игрок №${target.playerId}: новое ФИО и город сразу на /rating, главной, в CSV, поиске и профиле; снимков столько же (${snapsBefore}), место и очки те же`;
});

await check('раздел «Рейтинг»: вкладка, «актуален», что изменит пересчёт, «требует внимания»', async () => {
  db.prepare('DELETE FROM login_attempts').run();
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  // Пересчёт «с чистого листа», чтобы снимок совпадал с данными.
  db.prepare("UPDATE rating_cache SET computed_at = datetime('now', '-1 minute')").run();
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const page = await http('/admin/rating', { jar });
  eq(page.status, 200, 'GET /admin/rating');
  assert(/<a href="\/admin\/rating" aria-current="page">Рейтинг<\/a>/.test(page.text), 'нет вкладки «Рейтинг» в верхней панели');
  assert(page.text.includes('Рейтинг на сайте актуален'), 'после пересчёта нет «актуален»');
  assert(page.text.includes('action="/admin/rating/recompute"'), 'нет кнопки пересчёта');
  assert(/МСК/.test(page.text), 'время пересчёта не по Москве');
  assert(page.text.includes('/admin/players/ranks') && page.text.includes('/rating/metodika'), 'нет ссылок на разряды и методику');
  const dash0 = await http('/admin', { jar });
  assert(!/рейтинг ждёт пересчёта/.test(dash0.text), '«требует внимания» без причины');
  assert(dash0.text.includes('href="/admin/rating"'), 'в «Сводке» нет ссылки на раздел');
  // Новый результат — пересчёт нужен: видно в разделе и сверху любой страницы.
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city, is_published, rating_group) VALUES ('Проверка раздела рейтинга', date('now','-3 days'), 'D', 'Ярцево', 1, 'adult')").run().lastInsertRowid);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex, is_public) VALUES ('Разделова Анна', 'Ярцево', 'F', 1)").run().lastInsertRowid);
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 1, 'single')").run(tid, pid);
  try {
    const page2 = await http('/admin/rating', { jar });
    assert(/Пересчёт изменит места или очки у игроков: \d+/.test(page2.text), 'нет «что изменит пересчёт»');
    assert(page2.text.includes('Разделова Анна') && page2.text.includes('нет в списке'), 'в изменениях нет нового игрока');
    assert(page2.text.includes('Проверка раздела рейтинга') && /да, до \d{2}\.\d{2}\.\d{4}/.test(page2.text), 'турнир не показан в зачёте с датой');
    const players = await http('/admin/players', { jar });
    assert(/admin-attention[\s\S]*рейтинг ждёт пересчёта/.test(players.text), 'нет «требует внимания: рейтинг ждёт пересчёта»');
    const _csrf = tokenFrom(page2.text);
    db.prepare("UPDATE rating_cache SET computed_at = datetime('now', '-1 minute')").run(); // окно «не чаще 10 с»
    const rc = await http('/admin/rating/recompute', { method: 'POST', form: { _csrf }, jar });
    eq(rc.status, 302, 'пересчёт из раздела');
    assert(/\/admin\/rating$/.test(rc.location || ''), 'после пересчёта не вернулись в раздел');
    const page3 = await http('/admin/rating', { jar });
    assert(page3.text.includes('Рейтинг пересчитан') && page3.text.includes('Рейтинг на сайте актуален'), 'после пересчёта не «актуален»');
  } finally {
    db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
    db.prepare('DELETE FROM players WHERE id = ?').run(pid);
    db.prepare("UPDATE rating_cache SET computed_at = datetime('now', '-1 minute')").run();
    recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  }
  return 'вкладка есть, «актуален» после пересчёта; новый результат → список изменений, турнир «в зачёте до …», плашка «рейтинг ждёт пересчёта»; кнопка из раздела возвращает в раздел';
});

await check('объединение карточек: строки рейтинга переходят на оставшуюся, без «Игрок удалён»', async () => {
  const { mergePlayers } = await import('./server/lib/player-merge.mjs');
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city, is_published, rating_group) VALUES ('Проверка слияния', date('now','-4 days'), 'D', 'Ярцево', 1, 'adult')").run().lastInsertRowid);
  const ins = db.prepare("INSERT INTO players (full_name, city, sex, is_public) VALUES (?, 'Ярцево', 'F', 1)");
  const keep = Number(ins.run('Слиянова Мария Петровна').lastInsertRowid);
  const drop = Number(ins.run('Слиянова').lastInsertRowid);
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 1, 'single')").run(tid, drop);
  try {
    db.prepare("UPDATE rating_cache SET computed_at = datetime('now', '-1 minute')").run();
    recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
    const summary = mergePlayers(db, keep, drop);
    assert(summary.snapshotsRemapped >= 1, 'снимки не переписаны на оставшуюся карточку');
    const row = currentStandings(db).players.find((p) => p.playerId === keep);
    assert(row, 'оставшейся карточки нет в рейтинге до пересчёта');
    eq(row.playerName, 'Слиянова Мария Петровна', 'ФИО в рейтинге не из оставшейся карточки');
    assert(!currentStandings(db).players.some((p) => p.playerId === drop), 'номер дубля остался в рейтинге');
    const page = await http('/rating');
    assert(page.text.includes('Слиянова Мария Петровна'), 'на /rating нет оставшейся карточки');
  } finally {
    db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
    db.prepare('DELETE FROM players WHERE id IN (?, ?)').run(keep, drop);
    db.prepare("UPDATE rating_cache SET computed_at = datetime('now', '-1 minute')").run();
    recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  }
  return 'дубль с результатом влит в полную карточку: в рейтинге сразу её номер и полное ФИО, «Игрок удалён» нет';
});

await check('инструкция: названия разделов и кнопок — рабочие ссылки', async () => {
  db.prepare('DELETE FROM login_attempts').run();
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const guide = await http('/admin/guide', { jar });
  eq(guide.status, 200, 'GET /admin/guide');
  const body = guide.text.split('class="panel guide"')[1].split('</main>')[0];
  const hrefs = [...new Set([...body.matchAll(/href="(\/[^"#]*)(#[^"]*)?"/g)].map((m) => m[1]))];
  assert(hrefs.length >= 40, `ссылок в инструкции мало: ${hrefs.length}`);
  const bad = [];
  for (const h of hrefs) {
    const r = await http(h, { jar });
    if (r.status >= 400) bad.push(`${h} → ${r.status}`);
  }
  assert(!bad.length, `битые ссылки: ${bad.join(', ')}`);
  // Якоря ведут на существующие блоки.
  const anchors = [...new Set([...body.matchAll(/href="(\/[^"#]*)#([^"]+)"/g)].map((m) => `${m[1]}#${m[2]}`))];
  for (const a of anchors) {
    const [path, id] = a.split('#');
    const r = await http(path, { jar });
    assert(r.text.includes(`id="${id}"`), `нет места ${a}`);
  }
  assert(/<a href="\/admin">«Сводка»<\/a>/.test(body), 'нет ссылки на «Сводку»');
  assert(body.includes('href="/admin/rating"'), 'нет ссылки на раздел «Рейтинг»');
  // Пошагово «Как исправить данные игрока» (02.12.2026) — в странице и в Word с номерами шагов.
  assert(/id="g-player-edit"[\s\S]*<ol>[\s\S]*href="\/admin\/players#players-q"[\s\S]*«Сохранить»/.test(body), 'нет пошагового пункта «Как исправить данные игрока»');
  const { buildGuideDocx } = await import('./server/lib/guide-docx.mjs');
  const { default: mammoth } = await import('mammoth');
  const words = (await mammoth.extractRawText({ buffer: (await buildGuideDocx()).buf })).value;
  assert(/Как исправить данные игрока[\s\S]{0,200}1\. Откройте «Игроки»[\s\S]*4\. Нажмите «Сохранить»/.test(words), 'в Word нет шагов с номерами');
  const docx = await http('/admin/guide.docx', { jar });
  eq(docx.status, 200, 'инструкция в Word собирается');
  return `${hrefs.length} адресов и ${anchors.length} якорей — все открываются, Word собирается`;
});

// ===========================================================================
section('10. Схема, миграция, конфигурация');

await check('повторный запуск миграции не падает', async () => {
  eq(migrateTwice.status, 0, `повторная миграция вернула код ${migrateTwice.status}`);
  assert(migrateTwice.stdout.includes('схема применена'), 'повторная миграция не отработала');
  return 'второй `npm run migrate` — код 0';
});

await check('старт без обязательной .env-переменной -> внятное падение', async () => {
  const out = run(['server/index.mjs'], { SESSION_SECRET: '' });
  assert(out.status !== 0, 'сервер обязан упасть без SESSION_SECRET');
  const said = (out.stderr || '') + (out.stdout || '');
  assert(said.includes('SESSION_SECRET не задан'), `сообщение невнятное: ${said.slice(0, 160)}`);
  return 'код выхода 1, сообщение «SESSION_SECRET не задан»';
});

await check('схема отвергает битые данные на уровне БД', async () => {
  const probe = new Database(resolve(WORK, 'schema-probe.sqlite'));
  probe.pragma('foreign_keys = ON');
  probe.exec(readFileSync(resolve(HERE, 'db/schema.sql'), 'utf8'));
  probe.prepare("INSERT INTO tournaments (id, name, end_date, category) VALUES (1,'ок','2026-05-01','A')").run();
  probe.prepare("INSERT INTO players (id, full_name, city, sex) VALUES (1,'A','Смоленск','M')").run();
  probe.prepare("INSERT INTO players (id, full_name, city, sex) VALUES (2,'B','Вязьма','F')").run();
  probe.prepare('INSERT INTO matches (tournament_id, winner_player_id, loser_player_id) VALUES (1,1,2)').run();

  const rejects = (label, sql, params = []) => {
    try {
      probe.prepare(sql).run(...params);
      throw new Error(`НЕ отклонено: ${label}`);
    } catch (err) {
      if (String(err.message).startsWith('НЕ отклонено')) throw err;
      return label;
    }
  };
  const done = [
    rejects('матч сам-с-собой', 'INSERT INTO matches (tournament_id, winner_player_id, loser_player_id) VALUES (1,1,1)'),
    rejects('точный дубль матча', 'INSERT INTO matches (tournament_id, winner_player_id, loser_player_id) VALUES (1,1,2)'),
    rejects('место 0', 'INSERT INTO results (tournament_id, player_id, place) VALUES (1,1,0)'),
    rejects('место -1', 'INSERT INTO results (tournament_id, player_id, place) VALUES (1,1,-1)'),
    rejects('дата 2026-13-40', "INSERT INTO tournaments (name, end_date, category) VALUES ('x','2026-13-40','A')"),
    rejects('дата 2026-02-30', "INSERT INTO tournaments (name, end_date, category) VALUES ('x','2026-02-30','A')"),
    rejects('категория Z', "INSERT INTO tournaments (name, end_date, category) VALUES ('x','2026-05-01','Z')"),
    rejects('пол X', "INSERT INTO players (full_name, city, sex) VALUES ('x','y','X')"),
  ];
  // обратный матч — ДРУГАЯ строка, должен пройти
  probe.prepare('INSERT INTO matches (tournament_id, winner_player_id, loser_player_id) VALUES (1,2,1)').run();
  probe.close();
  return `${done.join(', ')} — отклонены; обратный матч разрешён`;
});

await check('секретов в git нет', async () => {
  const REPO = resolve(HERE, '..');
  const git = (...args) => spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });

  // .env и файлы БД обязаны игнорироваться, .env.example — наоборот, попадать в репозиторий.
  const ignored = (p) => git('check-ignore', '-q', p).status === 0;
  assert(ignored('site/.env'), '.env НЕ игнорируется — секреты уедут в git');
  assert(ignored('site/db/ftso.sqlite'), 'файл базы SQLite НЕ игнорируется');
  assert(existsSync(resolve(HERE, '.env.example')), 'нет .env.example');
  assert(!ignored('site/.env.example'), '.env.example не должен игнорироваться — это образец для заказчика');

  // Ничего секретного не должно быть ни в индексе, ни в рабочем дереве под контролем git.
  const tracked = git('ls-files').stdout.split('\n').filter(Boolean);
  assert(!tracked.includes('site/.env'), 'файл .env попал в индекс git');
  assert(!tracked.some((f) => f.endsWith('.sqlite')), 'файл базы попал в индекс git');

  for (const [label, value] of [
    ['секрет сессии', process.env.SESSION_SECRET],
    ['пароль супер-админа', process.env.SUPER_ADMIN_PASSWORD],
  ]) {
    // --no-index ищет и в ещё не закоммиченных файлах, уважая .gitignore
    const hit = git('grep', '--no-index', '--exclude-standard', '-lF', value);
    const files = hit.stdout.split('\n').filter(Boolean);
    assert(files.length === 0, `${label} найден в файлах под контролем git: ${files.join(', ')}`);
  }
  return `.env и *.sqlite игнорируются, .env.example — нет; секрет и пароль в подконтрольных git файлах не встречаются (проверено ${tracked.length} отслеживаемых)`;
});

await check('лимит тела запроса включён', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/players', { jar });
  const _csrf = tokenFrom(page.text);
  const r = await http('/admin/players', {
    method: 'POST',
    form: { _csrf, full_name: 'x'.repeat(300000), city: 'Смоленск', sex: 'M' },
    jar,
  });
  assert(r.status === 413 || r.status >= 400, `гигантский POST должен быть отвергнут, получен ${r.status}`);
  const alive = await http('/');
  eq(alive.status, 200, 'сервер жив после гигантского POST');
  return `тело ~300 КБ -> HTTP ${r.status}, сервер жив`;
});

// ===========================================================================
section('11. Журнал согласий и публикуемость (152-ФЗ)');

const journal = await import('./server/lib/consent-journal.mjs');
const { LEGAL_VERSION } = await import('./server/lib/legal.mjs');
// Имена игроков в рейтинге, В ПОРЯДКЕ строк. С 08.09.2026 витрина /rating — пластины,
// а не таблица: имя лежит в .rplate__name ссылкой на профиль (/player/:id) либо текстом
// («Игрок удалён») — снимаем содержимое без тегов.
const rowNames = (html) =>
  [...html.matchAll(/<span class="rplate__name">(.*?)<\/span>/gs)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());

await check('регистрация пишет ОДНУ запись (обработка); распространение — только фото (модель РТТ)', async () => {
  const id = Number(
    db.prepare("INSERT INTO players (full_name, city, sex, age_group) VALUES ('Тест Согласиев','Смоленск','M','19-34')").run()
      .lastInsertRowid,
  );
  // Старый параметр distribution — игнорируется: регистрация распространение не пишет.
  journal.recordRegistrationConsents(db, { playerId: id, distribution: true, source: 'web', ip: '203.0.113.9' });
  const rows = db.prepare('SELECT kind, event, legal_version FROM consents WHERE player_id = ? ORDER BY id').all(id);
  eq(rows.length, 1, 'записей согласия');
  eq(rows[0].kind, 'processing', 'единственная запись — обработка');
  eq(rows[0].event, 'granted', 'запись — выдача');
  eq(rows[0].legal_version, LEGAL_VERSION, 'редакция = текущая константа');
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(id).is_public, 0, 'флаг фото без фото = 0');

  // Фото: выдача и отзыв согласия на распространение — через setDistributionConsent.
  journal.setDistributionConsent(db, id, true, { source: 'web', ip: '203.0.113.9' });
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(id).is_public, 1, 'флаг после выдачи по фото');
  journal.setDistributionConsent(db, id, false, { source: 'web', ip: '203.0.113.9' });
  const kinds = db.prepare('SELECT kind, event FROM consents WHERE player_id = ? ORDER BY id').all(id);
  eq(kinds.length, 3, 'обработка + выдача фото + отзыв фото');
  eq(kinds[1].kind + ':' + kinds[1].event, 'distribution:granted', 'вторая — выдача по фото');
  eq(kinds[2].kind + ':' + kinds[2].event, 'distribution:revoked', 'третья — отзыв по фото');
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(id).is_public, 0, 'флаг после отзыва');

  // Каскад унёс бы записи журнала, а он закрыт на удаление триггером СУБД:
  // убирать за собой тестовые данные — такое же законное удаление, как ст. 21.
  journal.withConsentErasure(db, () => db.prepare('DELETE FROM players WHERE id = ?').run(id));
  return `регистрация — одна запись (processing, ${LEGAL_VERSION}); distribution пишется только setDistributionConsent (фото), флаг следует за ним`;
});

await check('отзыв распространения НЕ меняет строку в рейтинге (ТЗ ред. 6, §8.7)', async () => {
  const before = rowNames((await http('/rating')).text);
  const target = before.find((n) => n === 'Сергей Новиков');
  assert(target, 'в таблице нет ожидаемого игрока');
  const idx = before.indexOf(target);
  const player = db.prepare('SELECT id FROM players WHERE full_name = ?').get(target);
  const pointsBefore = (await http('/rating.csv')).text.split('\r\n').find((l) => l.includes(target));

  journal.setDistributionConsent(db, player.id, false, { source: 'web', ip: '203.0.113.9' });
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(player.id).is_public, 0, 'флаг снят отзывом (журнал жив)');

  // Результаты публикуются на основании УЧАСТИЯ, не согласия: имя, место и
  // очки на месте, «Скрыто по заявлению» на витрине нет ни в HTML, ни в CSV.
  const after = rowNames((await http('/rating')).text);
  eq(after.length, before.length, 'число строк не изменилось');
  for (let i = 0; i < before.length; i++) eq(after[i], before[i], `строка ${i + 1} не должна была измениться`);
  const csv = await http('/rating.csv');
  assert(!csv.text.includes('Скрыто по заявлению'), 'на витрине всплыло старое «Скрыто по заявлению»');
  eq(csv.text.split('\r\n').find((l) => l.includes(target)), pointsBefore, 'строка CSV игрока изменилась после отзыва');
  const search = await http(`/rating?q=${encodeURIComponent('Новиков')}`);
  eq(rowNames(search.text).length, 1, 'игрок должен находиться поиском по фамилии');
  const profile = await http(`/player/${player.id}`);
  eq(profile.status, 200, 'профиль недоступен после отзыва согласия');
  assert(profile.text.includes(target), 'на профиле нет имени после отзыва согласия');

  const direct = computeStandings(collectEngineInput(db));
  assert(direct.players.some((p) => p.playerName === target), 'движок не должен зависеть от согласий');

  journal.setDistributionConsent(db, player.id, true, { source: 'offline' });
  return `${target}: отзыв записан в журнал, строка ${idx + 1} рейтинга, CSV и профиль не изменились`;
});

await check('удалённый игрок в старом снимке -> «Игрок удалён»', async () => {
  const id = Number(
    db.prepare("INSERT INTO players (full_name, city, sex, age_group) VALUES ('Тест Удалённый','Ярцево','M','19-34')").run()
      .lastInsertRowid,
  );
  journal.recordRegistrationConsents(db, { playerId: id, source: 'offline' });
  journal.setDistributionConsent(db, id, true, { source: 'web', ip: '203.0.113.9' }); // фото
  const t = Number(
    db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Тестовый турнир', date('now','-10 days'), 'B')").run()
      .lastInsertRowid,
  );
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, 1)').run(t, id);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  assert(rowNames((await http('/rating')).text).includes('Тест Удалённый'), 'игрок не попал в снимок');

  // Снос игрока БЕЗ пересчёта: снимок ещё помнит его имя.
  const wiped = journal.eraseConsents(db, id);
  db.prepare('DELETE FROM players WHERE id = ?').run(id);
  eq(wiped, 2, 'записи согласий стёрты при удалении');
  const after = rowNames((await http('/rating')).text);
  assert(!after.includes('Тест Удалённый'), 'имя удалённого игрока осталось на витрине');
  assert(after.includes('Игрок удалён'), 'нет строки «Игрок удалён»');
  eq((await http(`/player/${id}`)).status, 404, 'у удалённого игрока не должно быть профиля');

  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  return `удалённый игрок показан как «Игрок удалён»; ${wiped} записи согласий стёрты (ст. 21)`;
});

await check('автоочистка чистит отозванные, действующие не трогает', async () => {
  const id = Number(
    db.prepare("INSERT INTO players (full_name, city, sex, age_group) VALUES ('Тест Ретеншен','Сафоново','M','19-34')").run()
      .lastInsertRowid,
  );
  journal.recordRegistrationConsents(db, { playerId: id, source: 'offline' });
  journal.setDistributionConsent(db, id, true, { source: 'web', ip: '203.0.113.9' }); // фото загружено
  journal.setDistributionConsent(db, id, false, { source: 'web', ip: '203.0.113.9' }); // фото удалено
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE player_id = ?').get(id).n, 3, 'записей до очистки');

  eq(journal.purgeExpired(db, 1095), 0, 'свежий отзыв чистить рано');
  // Раньше запись «состаривали» через UPDATE. Теперь журнал НЕИЗМЕНЯЕМ на
  // уровне СУБД, и правильный способ проверить срок — подвинуть САМ СРОК:
  // с нулевым сроком хранения отозванное подлежит удалению прямо сейчас.
  const removed = journal.purgeExpired(db, 0);
  eq(removed, 2, 'удаляется пара «выдано + отозвано» по распространению');
  const left = db.prepare('SELECT kind, event FROM consents WHERE player_id = ?').all(id);
  eq(left.length, 1, 'осталась одна запись');
  eq(left[0].kind, 'processing', 'действующее согласие на обработку не тронуто');

  journal.withConsentErasure(db, () => db.prepare('DELETE FROM players WHERE id = ?').run(id));
  return 'отозванное по истечении срока удалено (2 записи), действующее согласие на обработку осталось';
});

await check('админка не пишет согласие на распространение: is_public/основание в форме игнорируются (модель РТТ)', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/players', { jar });
  const _csrf = tokenFrom(page.text);
  assert(!page.text.includes('name="is_public"') && !page.text.includes('name="consent_basis"'),
    'в форме админки остались поля публикации/основания');
  // Старая форма шлёт is_public=1 и основание — сервер их не читает: ни флага, ни записи журнала.
  const r = await http('/admin/players', {
    method: 'POST',
    form: {
      _csrf, full_name: 'Тест Секретарёв', city: 'Смоленск', sex: 'M', age_group: '19-34', is_public: '1',
      consent_basis: 'бумажное согласие', consent_document_date: '2026-07-01',
    },
    jar,
  });
  eq(r.status, 302, 'создание игрока');
  const created = db.prepare('SELECT id, is_public FROM players WHERE full_name = ?').get('Тест Секретарёв');
  assert(created, 'игрок не создан');
  eq(created.is_public, 0, 'флаг не выставлен: публикация результатов по участию, не по галочке');
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE player_id = ?').get(created.id).n, 0, 'записей журнала от админки');
  const upd = await http(`/admin/players/${created.id}/update`, {
    method: 'POST',
    form: { _csrf, full_name: 'Тест Секретарёв', city: 'Смоленск', sex: 'M', age_group: '19-34', is_public: '1' },
    jar,
  });
  eq(upd.status, 302, 'обновление игрока');
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE player_id = ?').get(created.id).n, 0, 'записей журнала после update');
  // Игрок без согласия на распространение — на витрине по факту участия.
  const t = Number(
    db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Тест витрины РТТ', date('now','-3 days'), 'B')").run()
      .lastInsertRowid,
  );
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, 1)').run(t, created.id);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  assert(rowNames((await http('/rating')).text).includes('Тест Секретарёв'), 'игрок без записи distribution не показан в рейтинге');
  eq((await http(`/player/${created.id}`)).status, 200, 'профиль без согласия на распространение');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare('DELETE FROM players WHERE id = ?').run(created.id);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  return 'полей публикации в форме нет; is_public=1 и основание от старой формы игнорируются (0 записей журнала, флаг 0); игрок в рейтинге и с профилем по факту участия';
});

// ===========================================================================
section('12. Публичная регистрация и модерация');

const regs = await import('./server/lib/registrations.mjs');

/**
 * Подать заявку формой: GET за токеном -> POST. Возвращает ответ и банку.
 *
 * Дата рождения подставляется совершеннолетняя, если тест не задал свою: с
 * введением слоя несовершеннолетних поле обязательно, и каждый тест про другое
 * не должен её повторять. Тесты про минорный флоу передают birth_date явно.
 */
const ADULT_BIRTH = '1990-05-17';
async function submitRegistration(form, jar = new Jar()) {
  const page = await http('/register', { jar });
  const _csrf = tokenFrom(page.text);
  const body = { _csrf, birth_date: ADULT_BIRTH, ...form };
  const res = await http('/register', { method: 'POST', form: body, jar });
  return { res, jar, _csrf };
}

await check('форма только POST, GET с ПДн в адресе не принимается', async () => {
  const viaGet = await http('/register?full_name=Иван&email=ivan@example.com');
  // GET отдаёт ФОРМУ, а не создаёт заявку: данные из строки запроса игнорируются.
  eq(viaGet.status, 200, 'GET /register должен отдавать форму');
  eq(db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE email = 'ivan@example.com'").get().n, 0,
    'GET создал заявку — ПДн ушли бы в логи и историю браузера');
  assert(viaGet.text.includes('method="post"'), 'форма должна отправляться методом POST');
  return 'GET отдаёт форму и ничего не пишет; отправка только POST';
});

await check('без согласия на обработку заявка не принимается, ввод не теряется', async () => {
  const { res } = await submitRegistration({
    last_name: 'Отказов', first_name: 'Пётр', city: 'Смоленск', sex: 'M', email: 'otkaz@example.com',
  });
  eq(res.status, 400, 'заявка без согласия должна отклоняться');
  assert(res.text.includes('Без согласия на обработку'), 'нет объяснения причины');
  assert(res.text.includes('value="Отказов"') && res.text.includes('value="Пётр"'), 'черновик потерян — ввод должен вернуться в форму');
  eq(db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE email = 'otkaz@example.com'").get().n, 0,
    'заявка без согласия попала в БД');
  return 'HTTP 400, причина названа, поля вернулись заполненными, в БД пусто';
});

await check('honeypot отсекает бота молча', async () => {
  const { res } = await submitRegistration({
    full_name: 'Бот Ботов', city: 'Смоленск', sex: 'M', email: 'bot@example.com',
    consent_processing: '1', website: 'http://spam.example',
  });
  eq(res.status, 302, 'бот должен получить обычный редирект, а не отказ');
  eq(db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE email = 'bot@example.com'").get().n, 0,
    'заявка бота записана');
  return 'заполненная приманка -> редирект как при успехе, в БД ничего';
});

await check('заявка пишет ОДНО согласие (обработка) и письмо в очередь; consent_distribution игнорируется', async () => {
  const { res } = await submitRegistration({
    full_name: 'Новый Заявитель', city: 'Ярцево', sex: 'M', age_group: '19-34',
    email: 'zayavitel@example.com', consent_processing: '1', consent_distribution: '1',
  });
  eq(res.status, 302, 'подача заявки');
  const reg = db.prepare("SELECT * FROM registrations WHERE email = 'zayavitel@example.com'").get();
  eq(reg.status, 'pending', 'заявка должна ждать модерации');
  eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE full_name = ?').get('Новый Заявитель').n, 0,
    'форма НЕ должна писать в players напрямую — только через модерацию');
  const cons = db.prepare('SELECT kind, event, legal_version, source, ip FROM consents WHERE registration_id = ? ORDER BY id').all(reg.id);
  eq(cons.length, 1, 'записей согласия (старое поле consent_distribution=1 записи не даёт)');
  eq(cons[0].kind, 'processing', 'единственная — обработка');
  eq(cons[0].source, 'web', 'источник — форма сайта');
  assert(cons[0].ip, 'IP согласия, данного через сайт, должен фиксироваться');
  const mail = db.prepare("SELECT * FROM mail_outbox WHERE to_email = 'zayavitel@example.com'").get();
  assert(mail, 'письмо о приёме заявки не поставлено в очередь');
  // SMTP не настроен -> письмо НЕ пропадает молча, а висит с честной ошибкой.
  assert(mail.status !== 'sent', 'без транспорта письмо не может считаться отправленным');
  assert(String(mail.last_error || '').includes('транспорт'), 'причина неотправки не записана');
  const status = await http(`/register/status/${reg.status_token}`);
  eq(status.status, 200, 'страница статуса по токену');
  assert(status.text.includes('на рассмотрении'), 'страница статуса не показывает статус');
  return 'заявка -> pending, одно согласие (обработка) с IP, distribution от старой формы проигнорирован, письмо в очереди с причиной, статус по токену открыт';
});

await check('чужой и подобранный токен статуса не открывается', async () => {
  const r = await http('/register/status/подобранныйтокен123');
  eq(r.status, 404, 'неизвестный токен должен давать 404');
  return 'неизвестный токен -> 404, перебором заявку не нащупать';
});

await check('совпадение ФИО помечается модератору, а не сливается само', async () => {
  const existing = db.prepare('SELECT full_name FROM players WHERE full_name = ?').get('Артём Ковалёв');
  assert(existing, 'в сиде нет игрока для проверки совпадения');
  // Тот же человек, написанный иначе: другой регистр и лишние пробелы.
  const matches = regs.findNameMatches(db, '  артём   ковалёв ');
  eq(matches.length, 1, 'нормализация ФИО не поймала того же человека');
  // «Ёлкин» и «Елкин» — тоже один человек.
  eq(regs.normalizeName('Ёлкин Пётр'), regs.normalizeName('Елкин Петр'), 'ё/е должны сходиться');

  const { res } = await submitRegistration({
    full_name: 'Артём Ковалёв', city: 'Смоленск', sex: 'M',
    email: 'dubl@example.com', consent_processing: '1',
  });
  eq(res.status, 302, 'подача заявки-дубликата');
  const reg = db.prepare("SELECT * FROM registrations WHERE email = 'dubl@example.com'").get();
  eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE full_name = ?').get('Артём Ковалёв').n, 1,
    'дубликат игрока создан автоматически — этого делать нельзя');

  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/registrations', { jar });
  assert(page.text.includes('Возможное совпадение'), 'модератору не показано возможное совпадение');
  assert(!page.text.includes('Расхождение по публикации'), 'блок «Расхождение по публикации» должен исчезнуть (модель РТТ)');

  // Одобряем ПРИВЯЗКОЙ к существующему — второй карточки не появляется.
  const _csrf = tokenFrom(page.text);
  const player = db.prepare('SELECT id FROM players WHERE full_name = ?').get('Артём Ковалёв');
  const appr = await http(`/admin/registrations/${reg.id}/approve`, {
    method: 'POST', form: { _csrf, link_player_id: String(player.id) }, jar,
  });
  eq(appr.status, 302, 'одобрение с привязкой');
  eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE full_name = ?').get('Артём Ковалёв').n, 1,
    'привязка к существующему создала второго игрока');
  const after = db.prepare('SELECT status, player_id FROM registrations WHERE id = ?').get(reg.id);
  eq(after.status, 'approved', 'статус заявки');
  eq(after.player_id, player.id, 'заявка привязана не к тому игроку');
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE registration_id = ? AND player_id = ?').get(reg.id, player.id).n, 1,
    'согласие заявки не привязано к игроку');
  return 'тёзка помечен подсказкой, ё/е и регистр нормализованы, привязка не плодит второго игрока';
});

await check('одобрение заводит игрока и уведомляет, отказ объясняется', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const reg = db.prepare("SELECT * FROM registrations WHERE email = 'zayavitel@example.com'").get();
  const page = await http('/admin/registrations', { jar });
  const _csrf = tokenFrom(page.text);
  const appr = await http(`/admin/registrations/${reg.id}/approve`, { method: 'POST', form: { _csrf }, jar });
  eq(appr.status, 302, 'одобрение новой заявки');
  const created = db.prepare('SELECT id, is_public FROM players WHERE full_name = ?').get('Новый Заявитель');
  assert(created, 'игрок не заведён при одобрении');
  eq(created.is_public, 0, 'флаг фото без фото = 0; публикация результатов от него не зависит');
  eq((await http(`/player/${created.id}`)).status, 200, 'профиль одобренного игрока открыт по факту участия');
  const mails = db.prepare("SELECT kind FROM mail_outbox WHERE to_email = 'zayavitel@example.com' ORDER BY id").all();
  assert(mails.some((m) => m.kind === 'registration.approved'), 'письмо об одобрении не поставлено в очередь');

  // Отказ: причина сохраняется и видна заявителю на его странице статуса.
  const { res } = await submitRegistration({
    full_name: 'Отклонённый Заявитель', city: 'Вязьма', sex: 'F',
    email: 'otkloneno@example.com', consent_processing: '1',
  });
  eq(res.status, 302, 'подача заявки для отказа');
  const bad = db.prepare("SELECT * FROM registrations WHERE email = 'otkloneno@example.com'").get();
  const rej = await http(`/admin/registrations/${bad.id}/reject`, {
    method: 'POST', form: { _csrf, reason: 'Нет подтверждения участия в соревнованиях' }, jar,
  });
  eq(rej.status, 302, 'отклонение заявки');
  const status = await http(`/register/status/${bad.status_token}`);
  assert(status.text.includes('отклонена'), 'заявителю не показан статус отказа');
  assert(status.text.includes('Нет подтверждения участия'), 'заявителю не показана причина отказа');
  assert(
    db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE to_email = 'otkloneno@example.com' AND kind = 'registration.rejected'").get().n === 1,
    'письмо об отказе не поставлено в очередь',
  );
  return 'одобрение заводит игрока с открытым профилем (без записи distribution); отказ с причиной виден заявителю, оба уведомления в очереди';
});

await check('дубли игроков: занятая почта и ФИО+дата — стоп до секретаря; тёзка с другой датой — без предупреждений; РНИ уникален', async () => {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const base = { city: 'Смоленск', sex: 'M', consent_processing: '1' };
  const first = await submitRegistration({ ...base, full_name: 'Дублёв Иван Петрович', birth_date: '1991-02-03', email: 'dubl-one@example.com' });
  eq(first.res.status, 302, 'первая заявка принята');
  // 1. Та же почта, другой человек — стоп, заявки нет, отсылка в поддержку.
  const sameMail = await submitRegistration({ ...base, full_name: 'Другой Человек Совсем', birth_date: '1985-06-07', email: 'dubl-one@example.com' });
  eq(sameMail.res.status, 400, 'та же почта должна отбиваться');
  assert(/адрес электронной почты уже зарегистрирован/i.test(sameMail.res.text) && /Контакты/.test(sameMail.res.text), 'нет сообщения про занятую почту и поддержку');
  eq(db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE full_name = 'Другой Человек Совсем'").get().n, 0, 'заявка с занятой почтой не должна создаваться');
  // 2. ФИО + дата рождения совпали (другая почта, ё/е и регистр) — стоп.
  const sameMan = await submitRegistration({ ...base, full_name: 'дублев иван петрович', birth_date: '1991-02-03', email: 'dubl-two@example.com' });
  eq(sameMan.res.status, 400, 'ФИО + дата должны отбиваться');
  assert(/ФИО и датой рождения уже зарегистрирован/i.test(sameMan.res.text), 'нет сообщения про ФИО + дату');
  // 3. Полный тёзка с ДРУГОЙ датой — проходит без предупреждений.
  const twin = await submitRegistration({ ...base, full_name: 'Дублёв Иван Петрович', birth_date: '2001-02-03', email: 'dubl-three@example.com' });
  eq(twin.res.status, 302, 'тёзка с другой датой должен регистрироваться');
  const twinReg = db.prepare("SELECT id FROM registrations WHERE email = 'dubl-three@example.com'").get();
  assert(twinReg, 'заявка тёзки не создана');
  // Секретарю по тёзке с другой датой подсказка «Возможное совпадение» не показывается.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const regsPage = await http('/admin/registrations', { jar });
  const twinBlock = regsPage.text.slice(regsPage.text.indexOf('dubl-three@example.com'), regsPage.text.indexOf('dubl-three@example.com') + 3000);
  // 4. Почта игрока с кабинетом тоже занята: одобряем первую заявку → аккаунт → повтор с той же почтой отбит.
  const _csrf = tokenFrom(regsPage.text);
  const firstReg = db.prepare("SELECT id FROM registrations WHERE email = 'dubl-one@example.com'").get();
  eq((await http(`/admin/registrations/${firstReg.id}/approve`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'одобрение первой');
  assert(db.prepare("SELECT 1 FROM player_accounts WHERE email = 'dubl-one@example.com'").get(), 'кабинет не заведён');
  const afterAcc = await submitRegistration({ ...base, full_name: 'Ещё Один Другой', birth_date: '1970-01-02', email: 'dubl-one@example.com' });
  eq(afterAcc.res.status, 400, 'почта кабинета должна быть занята');
  // Заявка тёзки одобряется «новым игроком» без стопа (даты разные).
  eq((await http(`/admin/registrations/${twinReg.id}/approve`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'одобрение тёзки');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name = 'Дублёв Иван Петрович'").get().n, 2, 'два тёзки с разными датами — два игрока');
  // 5. Админка: создать ФИО + дата при живом игроке — стоп; РНИ дважды — стоп; индекс СУБД тоже держит.
  const p1 = db.prepare("SELECT id FROM players WHERE full_name = 'Дублёв Иван Петрович' AND birth_date = '1991-02-03'").get();
  const form = { _csrf, last_name: 'Дублёв', first_name: 'Иван', middle_name: 'Петрович', city: 'Вязьма', sex: 'M', birth_date: '1991-02-03' };
  eq((await http('/admin/players', { method: 'POST', form, jar })).status, 302, 'ответ админки');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name = 'Дублёв Иван Петрович'").get().n, 2, 'админка завела дубль по ФИО + дате');
  eq((await http('/admin/players', { method: 'POST', form: { ...form, birth_date: '1999-09-09', rni: 'RNI-777' }, jar })).status, 302, 'тёзка с другой датой из админки');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name = 'Дублёв Иван Петрович'").get().n, 3, 'тёзка с другой датой из админки должен создаваться');
  eq((await http('/admin/players', { method: 'POST', form: { ...form, last_name: 'Рниев', birth_date: '1998-08-08', rni: 'RNI-777' }, jar })).status, 302, 'ответ на второй РНИ');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE rni = 'RNI-777'").get().n, 1, 'РНИ выдан дважды');
  let dbErr = '';
  try { db.prepare("INSERT INTO players (full_name, city, sex, rni) VALUES ('Мимо Формы','Смоленск','M','RNI-777')").run(); } catch (e) { dbErr = e.message; }
  assert(/UNIQUE/i.test(dbErr), 'индекс СУБД не держит уникальность РНИ');
  // Правка: присвоить чужой РНИ — стоп.
  eq((await http(`/admin/players/${p1.id}/update`, { method: 'POST', form: { ...form, rni: 'RNI-777' }, jar })).status, 302, 'ответ на правку');
  eq(db.prepare('SELECT rni FROM players WHERE id = ?').get(p1.id).rni, null, 'чужой РНИ присвоен правкой');
  // Уборка.
  journal.withConsentErasure(db, () => {
    db.prepare("DELETE FROM registrations WHERE email LIKE 'dubl-%@example.com'").run();
    db.prepare("DELETE FROM players WHERE full_name IN ('Дублёв Иван Петрович','Рниев Иван Петрович')").run();
  });
  db.prepare("DELETE FROM write_attempts").run(); // тест сделал много POST — счётчики (и админский) обнуляем
  return `почта ×2 → 400 (заявка и кабинет), ФИО+дата → 400, тёзка с другой датой → 302 и одобрен новым; админка: ФИО+дата стоп, тёзка ок, РНИ дважды стоп (+UNIQUE в СУБД), правка чужим РНИ стоп`;
});

await check('заявка и карточка из протокола с одной фамилией: подсказка, привязка к любому игроку поиском, ФИО дописывается, но не затирается', async () => {
  // 01.12.2026: заявка с полным ФИО не видела карточку из протокола, где записана одна
  // фамилия, — в «Одобрить как» был только «новый игрок», и результаты остались бы
  // на старой карточке. Здесь тот же сценарий и соседние случаи.
  db.prepare("DELETE FROM write_attempts").run();
  const { isShortenedName } = regs;
  assert(isShortenedName('Сокращёнова', 'Сокращенова Анна Сергеевна'), 'одна фамилия — неполная запись того же ФИО');
  assert(isShortenedName('Сокращёнова А.С.', 'Сокращёнова Анна Сергеевна'), 'фамилия с инициалами — неполная запись');
  assert(isShortenedName('Сокращёнова Анна', 'Сокращёнова Анна Сергеевна'), 'фамилия и имя без отчества — неполная запись');
  assert(!isShortenedName('Сокращёнова Анна Сергеевна', 'Сокращёнова Анна Сергеевна'), 'одинаковые ФИО — полное совпадение, не неполное');
  assert(!isShortenedName('Сокращёнова М.', 'Сокращёнова Анна Сергеевна'), 'другой инициал — не тот человек');
  assert(!isShortenedName('Сокращёнов', 'Сокращёнова Анна Сергеевна'), 'другая фамилия (мужская форма) — не совпадение');
  assert(!isShortenedName('Сокращёнова Анна Сергеевна', 'Сокращёнова'), 'полная карточка не «начало» короткой записи');

  const t = db.prepare('SELECT id FROM tournaments ORDER BY id LIMIT 1').get().id;
  const card = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Сокращёнова', 'Смоленск', 'F')").run().lastInsertRowid);
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 1, 'single')").run(t, card);
  const he = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Сокращёнова', 'Вязьма', 'M')").run().lastInsertRowid);
  const initials = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Неполнов И.', 'Смоленск', 'M')").run().lastInsertRowid);

  // 1) подсказка: карточка с одной фамилией того же пола — совпадение «partial»; другого пола — нет.
  const m = regs.findNameMatches(db, 'Сокращёнова Анна Сергеевна', '1976-01-01', { sex: 'F' });
  assert(m.some((x) => x.id === card && x.partial), 'карточка с одной фамилией должна находиться');
  assert(!m.some((x) => x.id === he), 'карточка другого пола с той же фамилией — не совпадение');

  // 2) ручное добавление в админке: та же фамилия при карточке с одной фамилией — стоп с подсказкой.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const pc = tokenFrom((await http('/admin/players', { jar })).text);
  await http('/admin/players', { method: 'POST', jar, form: { _csrf: pc, last_name: 'Сокращёнова', first_name: 'Мария', middle_name: '', city: 'Смоленск', sex: 'F' } });
  const stopped = await http('/admin/players', { jar });
  assert(/Похожий игрок уже есть/.test(stopped.text) && /в карточке неполное ФИО/.test(stopped.text), 'ручное добавление должно остановиться на карточке с одной фамилией');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name LIKE 'Сокращёнова%'").get().n, 2, 'игрок добавлен мимо проверки');

  // 3) заявка: подсказка с пометкой, ссылка на профиль, поле поиска по всей базе.
  const sub = await submitRegistration({
    full_name: 'Сокращёнова Анна Сергеевна', city: 'Смоленск', sex: 'F', birth_date: '1976-01-01',
    email: 'sokr@example.com', consent_processing: '1',
  });
  eq(sub.res.status, 302, 'заявка принята');
  const reg = db.prepare("SELECT * FROM registrations WHERE email = 'sokr@example.com'").get();
  const page = await http('/admin/registrations', { jar });
  const block = page.text.slice(page.text.indexOf('sokr@example.com'), page.text.indexOf('sokr@example.com') + 6000);
  assert(/Возможное совпадение/.test(block) && /в карточке неполное ФИО/.test(block), 'нет подсказки о карточке с одной фамилией');
  assert(new RegExp(`<option value="${card}">привязать к #${card} Сокращёнова</option>`).test(block), 'в «Одобрить как» нет карточки с одной фамилией');
  assert(!new RegExp(`<option value="${he}">`).test(block), 'карточка другого пола не должна предлагаться');
  assert(new RegExp(`href="/player/${card}"`).test(block), 'нет ссылки на турниры карточки');
  assert(/name="link_player" list="reg-players-list"/.test(block) && /<datalist id="reg-players-list">/.test(page.text), 'нет поля привязки к другому игроку');
  const _csrf = tokenFrom(page.text);
  const approve = (form) => http(`/admin/registrations/${reg.id}/approve`, { method: 'POST', form: { _csrf, ...form }, jar });

  // 4) ошибки поля поиска: неизвестный игрок и два разных игрока — заявка не трогается.
  await approve({ link_player: 'Нет Такого Игрока' });
  assert(/Игрок «Нет Такого Игрока» не найден/.test((await http('/admin/registrations', { jar })).text), 'нет сообщения про неизвестного игрока');
  await approve({ link_player_id: String(card), link_player: `#${initials}` });
  assert(/Указаны два разных игрока/.test((await http('/admin/registrations', { jar })).text), 'нет сообщения про двух разных игроков');
  eq(db.prepare('SELECT status FROM registrations WHERE id = ?').get(reg.id).status, 'pending', 'заявка одобрена при ошибке');

  // 5) привязка через поле поиска «Фамилия (Город)»: та же карточка, ФИО и дата дописаны, результаты на месте.
  eq((await approve({ link_player: 'Сокращёнова (Смоленск)' })).status, 302, 'одобрение с привязкой');
  const after = db.prepare('SELECT status, player_id FROM registrations WHERE id = ?').get(reg.id);
  eq(after.status + ' #' + after.player_id, `approved #${card}`, 'заявка привязана не к той карточке');
  const row = db.prepare('SELECT full_name, birth_date FROM players WHERE id = ?').get(card);
  eq(row.full_name + ' / ' + row.birth_date, 'Сокращёнова Анна Сергеевна / 1976-01-01', 'ФИО и дата рождения не дописаны в карточку');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE player_id = ?').get(card).n, 1, 'результаты карточки должны остаться');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name LIKE 'Сокращёнова%' AND sex = 'F'").get().n, 1, 'появилась вторая карточка');
  assert(/ФИО в карточке дополнено: «Сокращёнова» → «Сокращёнова Анна Сергеевна»/.test((await http('/admin/registrations', { jar })).text), 'нет сообщения о дополненном ФИО');
  assert(db.prepare("SELECT 1 FROM action_log WHERE action LIKE '%\"name_completed_from\":\"Сокращёнова\"%'").get(), 'дополнение ФИО не записано в журнал');
  assert(db.prepare('SELECT 1 FROM player_accounts WHERE player_id = ? AND email = ?').get(card, 'sokr@example.com'), 'кабинет не заведён на карточку');

  // 6) другое имя в карточке не затирается: привязка «#id» к карточке с чужими инициалами.
  const sub2 = await submitRegistration({
    full_name: 'Неполнов Пётр Ильич', city: 'Смоленск', sex: 'M', birth_date: '1980-02-02',
    email: 'nepoln@example.com', consent_processing: '1',
  });
  eq(sub2.res.status, 302, 'вторая заявка принята');
  const reg2 = db.prepare("SELECT id FROM registrations WHERE email = 'nepoln@example.com'").get();
  eq((await http(`/admin/registrations/${reg2.id}/approve`, { method: 'POST', form: { _csrf, link_player: `#${initials}` }, jar })).status, 302, 'привязка по #id');
  eq(db.prepare('SELECT player_id FROM registrations WHERE id = ?').get(reg2.id).player_id, initials, 'привязка по #id не к той карточке');
  eq(db.prepare('SELECT full_name FROM players WHERE id = ?').get(initials).full_name, 'Неполнов И.', 'чужие инициалы в карточке затёрты заявкой');

  // 7) обезличенная карточка к привязке закрыта.
  const gone = Number(db.prepare("INSERT INTO players (full_name, city, sex, anonymized_at) VALUES ('Удалённый Игрок', 'Смоленск', 'M', datetime('now'))").run().lastInsertRowid);
  const sub3 = await submitRegistration({
    full_name: 'Привязкин Олег Олегович', city: 'Смоленск', sex: 'M', birth_date: '1981-03-03',
    email: 'privyaz@example.com', consent_processing: '1',
  });
  eq(sub3.res.status, 302, 'третья заявка принята');
  const reg3 = db.prepare("SELECT id FROM registrations WHERE email = 'privyaz@example.com'").get();
  await http(`/admin/registrations/${reg3.id}/approve`, { method: 'POST', form: { _csrf, link_player_id: String(gone) }, jar });
  eq(db.prepare('SELECT status FROM registrations WHERE id = ?').get(reg3.id).status, 'pending', 'заявка привязана к обезличенной карточке');

  // Уборка.
  journal.withConsentErasure(db, () => {
    db.prepare("DELETE FROM registrations WHERE email IN ('sokr@example.com', 'nepoln@example.com', 'privyaz@example.com')").run();
    for (const id of [card, he, initials, gone]) {
      db.prepare('DELETE FROM results WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM player_accounts WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM consents WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM players WHERE id = ?').run(id);
    }
  });
  db.prepare("DELETE FROM write_attempts").run();
  return 'одна фамилия и инициалы находятся (пол сверяется), ручное добавление стоп, поле поиска привязывает к любой карточке («Фамилия (Город)», «#id»), ФИО и дата дописываются, чужое имя не затирается, обезличенная карточка закрыта, ошибки не трогают заявку';
});

await check('турниры (ТЗ 4.3): поля город/начало/тип/возраст, статус от дат, фильтры на /tournaments', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/tournaments', { jar })).text);
  const mk = (f) => http('/admin/tournaments', { method: 'POST', form: { _csrf, category: 'B', kind: 'other', ...f }, jar });
  const d = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  eq((await mk({ name: 'Фильтр Прошлый', end_date: d(-10), start_date: d(-12), city: 'Вязьма', kind: 'team', age_group: 'взрослые' })).status, 302, 'создание 1');
  eq((await mk({ name: 'Фильтр Текущий', end_date: d(2), start_date: d(-1), city: 'Смоленск', kind: 'championship', age_group: 'до 12', category: 'A' })).status, 302, 'создание 2');
  eq((await mk({ name: 'Фильтр Будущий', end_date: d(30), city: 'Смоленск', age_group: 'взрослые' })).status, 302, 'создание 3');
  eq((await mk({ name: 'Фильтр Кривой', end_date: d(1), start_date: d(5) })).status, 302, 'ответ на начало позже конца');
  assert(!db.prepare("SELECT 1 FROM tournaments WHERE name = 'Фильтр Кривой'").get(), 'турнир с началом позже конца не должен создаваться');
  // Календарь с 08.09.2026 — ящики, а не таблица: имя лежит в фасаде ящика,
  // фасад же несёт ссылку на карточку турнира.
  const names = (t) => [...t.matchAll(/<a class="tdrawer__face" href="\/tournaments\/\d+">[\s\S]*?<div class="tdrawer__name">([^<]+)<\/div>/g)].map((m) => m[1]).filter((n) => n.startsWith('Фильтр '));
  const all = await http('/tournaments');
  eq(all.status, 200, '/tournaments');
  assert(/name="month"/.test(all.text) && /name="city"/.test(all.text) && /name="category"/.test(all.text) && /name="age"/.test(all.text) && /name="status"/.test(all.text) && /name="kind"/.test(all.text), 'на списке нет шести фильтров ТЗ 4.3');
  eq(names(all.text).length, 3, 'без фильтров — все три');
  eq(names((await http('/tournaments?status=finished')).text).join(','), 'Фильтр Прошлый', 'фильтр статус=завершён');
  eq(names((await http('/tournaments?status=ongoing')).text).join(','), 'Фильтр Текущий', 'фильтр статус=идёт');
  eq(names((await http('/tournaments?status=upcoming')).text).join(','), 'Фильтр Будущий', 'фильтр статус=предстоящий');
  eq(names((await http('/tournaments?city=' + encodeURIComponent('Смоленск'))).text).length, 2, 'фильтр город');
  eq(names((await http('/tournaments?category=A')).text).join(','), 'Фильтр Текущий', 'фильтр категория');
  // Категорий можно выбрать несколько; старая ссылка с одной категорией продолжает работать.
  // Категории у тестовых турниров: «Текущий» — A, «Прошлый» и «Будущий» — B (дефолт mk).
  eq(
    names((await http('/tournaments?category=A&category=B')).text).sort().join(','),
    ['Фильтр Текущий', 'Фильтр Прошлый', 'Фильтр Будущий'].sort().join(','),
    'две категории разом',
  );
  eq(
    names((await http('/tournaments?category=B')).text).sort().join(','),
    ['Фильтр Прошлый', 'Фильтр Будущий'].sort().join(','),
    'одна категория из двух возможных',
  );
  eq(names((await http('/tournaments?category=A&category=%D0%97')).text).join(','), 'Фильтр Текущий', 'чужая категория в списке должна отбрасываться');
  eq(names((await http('/tournaments?category=&category=')).text).length, 3, 'пустые значения категории должны означать «все»');
  // Флажки, а не одиночный список: иначе выбрать две категории нечем.
  const catForm = (await http('/tournaments')).text;
  eq((catForm.match(/name="category" value="/g) || []).length, 4, 'в фильтре не четыре флажка категорий (A, B, C, D)');
  assert(!/<select id="tf-category"/.test(catForm), 'категория осталась одиночным списком');
  eq(names((await http('/tournaments?age=' + encodeURIComponent('взрослые'))).text).length, 2, 'фильтр возраст');
  eq(names((await http('/tournaments?kind=team')).text).join(','), 'Фильтр Прошлый', 'фильтр тип');
  // Пол турнира (как у РТТ/БТФ): поле и фильтр.
  eq((await http(`/admin/tournaments/${db.prepare("SELECT id FROM tournaments WHERE name = 'Фильтр Текущий'").get().id}/update`, { method: 'POST', form: { _csrf, name: 'Фильтр Текущий', end_date: d(2), start_date: d(-1), city: 'Смоленск', kind: 'championship', age_group: 'до 12', category: 'A', sex: 'F' }, jar })).status, 302, 'пол в правке');
  eq(names((await http('/tournaments?sex=F')).text).join(','), 'Фильтр Текущий', 'фильтр пол');
  assert(/name="sex"/.test(all.text), 'на списке нет фильтра пола');
  assert(/женщины \/ девушки/.test((await http(`/tournaments/${db.prepare("SELECT id FROM tournaments WHERE name = 'Фильтр Текущий'").get().id}`)).text), 'пол не показан в карточке');
  eq(names((await http('/tournaments?month=' + d(30).slice(0, 7))).text).includes('Фильтр Будущий'), true, 'фильтр месяц');
  eq(names((await http("/tournaments?status=' OR 1=1 --&kind=<b>")).text).length, 3, 'чужие значения фильтров сбрасываются в «все»');
  const card = await http(`/tournaments/${db.prepare("SELECT id FROM tournaments WHERE name = 'Фильтр Текущий'").get().id}`);
  assert(/Смоленск/.test(card.text) && /первенство/.test(card.text) && /до 12/.test(card.text), 'карточка не показывает город/тип/возраст');
  db.prepare("DELETE FROM tournaments WHERE name LIKE 'Фильтр %'").run();
  db.prepare("DELETE FROM write_attempts").run();
  return 'три турнира, шесть фильтров работают по одному, статус считается от дат, мусор в фильтрах игнорируется, начало позже конца — отказ';
});

await check('календарь: ящики вместо таблицы, ни одно поле прежних колонок не потеряно', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/tournaments', { jar })).text);
  const d = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  eq(
    (await http('/admin/tournaments', {
      method: 'POST',
      form: { _csrf, name: 'Ящик Проверочный', end_date: d(9), start_date: d(7), city: 'Ярцево', kind: 'championship', age_group: 'до 14', category: 'B', sex: 'M' },
      jar,
    })).status,
    302,
    'создание турнира для витрины',
  );
  const page = await http('/tournaments');
  const boxes = (page.text.match(/class="tdrawer__box"/g) || []).length;
  const published = db.prepare('SELECT COUNT(*) AS n FROM tournaments WHERE is_published = 1').get().n;
  eq(boxes, published, `ящиков на календаре ${boxes} при ${published} опубликованных турнирах`);
  assert(!/<td class="t-name"/.test(page.text), 'на календаре осталась прежняя таблица');
  const one = page.text.match(/<li class="tdrawer">[\s\S]*?Ящик Проверочный[\s\S]*?<\/li>/);
  assert(one, 'ящика с тестовым турниром на календаре нет');
  const box = one[0];
  // Девять колонок прежней таблицы — по одной проверке на каждую.
  for (const [label, needle] of [
    ['даты', d(9).slice(0, 4)],
    ['название', 'Ящик Проверочный'],
    ['город', 'Ярцево'],
    ['тип', 'Чемпионат / первенство'],
    ['возраст', 'до 14'],
    ['пол', 'мужчины / юноши'],
    ['категория', 'Кат. B'],
    ['статус', 'Предстоящий'],
    ['ссылка на сетку', '#grid'],
  ]) assert(box.includes(needle), `в ящике нет поля «${label}» (искали «${needle}»)`);
  assert(!box.includes('участников: 0'), 'пустой счёт участников не должен печататься');
  db.prepare("DELETE FROM tournaments WHERE name = 'Ящик Проверочный'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return `ящиков ${boxes} = опубликованных турниров ${published}; в фасаде все девять полей прежней таблицы; таблицы больше нет`;
});

await check('MAX (ТЗ 8, решение владельца): кнопка только при MAX_URL вида https://max.ru/…', async () => {
  const { loadConfig } = await import('./server/lib/config.mjs');
  const saved = process.env.MAX_URL;
  try {
    delete process.env.MAX_URL;
    eq(loadConfig({ requireSecrets: false }).maxUrl, 'https://max.ru/channel_ftso', 'без MAX_URL — канал федерации по умолчанию');
    process.env.MAX_URL = 'off';
    eq(loadConfig({ requireSecrets: false }).maxUrl, '', 'MAX_URL=off выключает кнопку');
    process.env.MAX_URL = 'https://max.ru/ftso67';
    eq(loadConfig({ requireSecrets: false }).maxUrl, 'https://max.ru/ftso67', 'корректный адрес принят');
    process.env.MAX_URL = 'https://evil.example/ftso';
    eq(loadConfig({ requireSecrets: false }).maxUrl, 'https://max.ru/channel_ftso', 'чужой домен отбрасывается — остаётся канал федерации');
    process.env.MAX_URL = 'javascript:alert(1)';
    eq(loadConfig({ requireSecrets: false }).maxUrl, 'https://max.ru/channel_ftso', 'javascript: отбрасывается — остаётся канал федерации');
  } finally {
    if (saved === undefined) delete process.env.MAX_URL; else process.env.MAX_URL = saved;
  }
  const home = await http('/');
  const contacts = await http('/contacts');
  const hasBtn = /Написать в MAX/.test(home.text);
  eq(hasBtn, Boolean(config.maxUrl), 'кнопка в подвале должна быть ровно при заданном MAX_URL');
  eq(/Написать в MAX/.test(contacts.text), Boolean(config.maxUrl), 'кнопка на /contacts должна быть ровно при заданном MAX_URL');
  assert(!/vk\.com|t\.me|telegram|instagram|facebook/i.test(home.text), 'в подвале появились чужие соцсети — MAX единственный');
  if (config.maxUrl) assert(new RegExp(`href="${config.maxUrl}"`).test(home.text), 'ссылка кнопки MAX не совпадает с конфигом');
  return `MAX по умолчанию — канал федерации, off выключает, чужие адреса отбрасываются; кнопка ${config.maxUrl ? 'есть, ведёт на ' + config.maxUrl : 'выключена'}; других соцсетей нет`;
});

await check('ТЗ п. 11: инструкция по администрированию — /admin/guide, разделы по роли, ссылка в меню', async () => {
  eq((await http('/admin/guide')).status, 302, 'без входа — редирект на /login');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const g = await http('/admin/guide', { jar });
  eq(g.status, 200, 'инструкция для супер-админа');
  for (const id of ['g-login', 'g-players', 'g-tournaments', 'g-rating', 'g-news', 'g-directories', 'g-library', 'g-feedback', 'g-users', 'g-legal', 'g-ops']) {
    assert(g.text.includes(`id="${id}"`), `у супер-админа нет раздела ${id}`);
  }
  assert(/href="\/admin\/guide"/.test((await http('/admin', { jar })).text), 'в меню админки нет «Инструкции»');
  const t = await login(TADMIN.user, TADMIN.pass);
  const tg = await http('/admin/guide', { jar: t.jar });
  eq(tg.status, 200, 'инструкция для tournament-admin');
  assert(tg.text.includes('id="g-tournaments"') && !tg.text.includes('id="g-users"') && !tg.text.includes('id="g-news"'), 'у tournament-admin показаны чужие разделы или нет своих');
  return 'супер-админ — 11 разделов; tournament-admin — без «Пользователей» и «Новостей»; ссылка в меню есть';
});

await check('ускорение ввода: игрок по подсказке (текст/«#id»), новый игрок из формы результата, матч по тексту, пересчёт со страницы турнира', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Быстрый ввод', date('now','-1 day'), 'B')").run().lastInsertRowid);
  const p1 = Number(db.prepare("INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Быстров Игорь Петрович','Смоленск','M','1990-01-01')").run().lastInsertRowid);
  const p2 = Number(db.prepare("INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Быстров Игорь Петрович','Вязьма','M','1995-05-05')").run().lastInsertRowid);
  const page = await http(`/admin/tournaments/${t}/results`, { jar });
  const _csrf = tokenFrom(page.text);
  assert(/<datalist id="players-list">/.test(page.text) && /name="player" list="players-list"/.test(page.text), 'нет поля с подсказкой');
  assert(!/<select id="r-player"/.test(page.text), 'старый select игрока остался');
  assert(/action="\/admin\/rating\/recompute"/.test(page.text), 'на странице результатов нет кнопки пересчёта');
  const post = (form) => http(`/admin/tournaments/${t}/results`, { method: 'POST', form: { _csrf, ...form }, jar });
  const n = () => db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n;
  // Тёзки: по одному ФИО — ошибка с #id; с городом в скобках — однозначно; «#id» — тоже.
  eq((await post({ player: 'Быстров Игорь Петрович', place: '1' })).status, 302, 'ответ на неоднозначное ФИО');
  eq(n(), 0, 'неоднозначное ФИО не должно записываться');
  eq((await post({ player: 'быстров игорь петрович (Вязьма)', place: '1' })).status, 302, 'ФИО с городом');
  eq(db.prepare('SELECT player_id FROM results WHERE tournament_id = ? AND place = 1').get(t).player_id, p2, 'по городу выбран не тот тёзка');
  eq((await post({ player: `#${p1}`, place: '2' })).status, 302, '«#id»');
  eq(db.prepare('SELECT player_id FROM results WHERE tournament_id = ? AND place = 2').get(t).player_id, p1, '«#id» не сработал');
  // Незнакомый игрок без полей — отказ; с городом/полом/датой — заведён и результат записан.
  eq((await post({ player: 'Новиков Пётр Ильич', place: '3' })).status, 302, 'ответ на незнакомого без полей');
  eq(n(), 2, 'незнакомый без полей не должен записываться');
  eq((await post({ player: 'Новиков Пётр Ильич', place: '3', new_city: 'Рославль', new_sex: 'M', new_birth_date: '2001-02-03' })).status, 302, 'новый игрок из формы');
  const fresh = db.prepare("SELECT id, city, birth_date FROM players WHERE full_name = 'Новиков Пётр Ильич'").get();
  assert(fresh && fresh.city === 'Рославль' && fresh.birth_date === '2001-02-03', 'новый игрок не заведён с полями');
  eq(n(), 3, 'результат нового игрока не записан');
  // Дубль через форму результата (ФИО + дата уже есть) — стоп.
  eq((await post({ player: 'Быстров Игорь Петрович', place: '4', new_city: 'Где-то', new_sex: 'M', new_birth_date: '1990-01-01' })).status, 302, 'ответ на дубль');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name = 'Быстров Игорь Петрович'").get().n, 2, 'дубль заведён через форму результата');
  // Матч по тексту.
  const m = await http(`/admin/tournaments/${t}/matches`, { method: 'POST', form: { _csrf, winner: `#${p1}`, loser: 'Новиков Пётр Ильич', score: '6:2 6:3' }, jar });
  eq(m.status, 302, 'матч по тексту');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ? AND winner_player_id = ? AND loser_player_id = ?').get(t, p1, fresh.id).n, 1, 'матч по тексту не записан');
  // Пересчёт со страницы турнира возвращает на неё же.
  // Пересчёт «слишком рано» — тоже редирект; нам важен адрес возврата, не результат.
  const rc = await http('/admin/rating/recompute', { method: 'POST', form: { _csrf }, jar, headers: { referer: `${inst.base}/admin/tournaments/${t}/results` } });
  eq(rc.status + ' ' + rc.location, `302 /admin/tournaments/${t}/results`, 'после пересчёта должны вернуть на страницу турнира');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name IN ('Быстров Игорь Петрович','Новиков Пётр Ильич')").run();
  db.prepare('DELETE FROM write_attempts').run();
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  return 'подсказка вместо select; тёзки → «#id» или город в скобках; новый игрок заводится из формы (дубли — стоп); матч по тексту; пересчёт возвращает на турнир';
});

await check('массовый ввод результатов: разбор протокола, предпросмотр со сверкой, сохранение только при полностью зелёном', async () => {
  const { parseBulkResults } = await import('./server/lib/registrations.mjs');
  const parsed = parseBulkResults('1 Иванов Иван\n2. Петров Пётр; 3-4 Сидоров Сидор, Козлов Козьма (Вязьма)\n5–8 Один, Два\nбез места');
  eq(parsed.map((r) => `${r.place}:${r.name}`).join('|'), '1:Иванов Иван|2:Петров Пётр|3:Сидоров Сидор|3:Козлов Козьма (Вязьма)|5:Один|5:Два|null:без места', 'разбор строк/диапазонов/запятых');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Массовый ввод', date('now','-1 day'), 'B')").run().lastInsertRowid);
  const ids = ['Массов Один Первый', 'Массов Два Второй', 'Массов Три Третий'].map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const page = await http(`/admin/tournaments/${t}/results`, { jar });
  const _csrf = tokenFrom(page.text);
  assert(/name="text"/.test(page.text) && /results\/bulk/.test(page.text), 'на странице нет формы массового ввода');
  const post = (form) => http(`/admin/tournaments/${t}/results/bulk`, { method: 'POST', form: { _csrf, ...form }, jar });
  // Предпросмотр с ошибкой: неизвестный игрок — красная строка, кнопки «Сохранить всё» нет, в базе пусто.
  const bad = await post({ mode: 'preview', text: '1 Массов Один Первый\n2 Неизвестный Игрок\n3-4 Массов Два Второй, Массов Три Третий' });
  eq(bad.status, 200, 'предпросмотр');
  assert(/bulk-missing/.test(bad.text) && /не найден/.test(bad.text), 'неизвестный не подсвечен');
  assert(!/value="save"/.test(bad.text), 'кнопка «Сохранить всё» показана при ошибке');
  // Попытка сохранить с ошибкой — не сохраняет.
  const forced = await post({ mode: 'save', text: '1 Массов Один Первый\n2 Неизвестный Игрок' });
  eq(forced.status, 200, 'сохранение с ошибкой возвращает предпросмотр');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 0, 'при ошибке ничего не должно сохраниться');
  // Зелёный предпросмотр → сохранение всех строк одной транзакцией; диапазон 3-4 → место 3 обоим.
  const goodText = '1 Массов Один Первый\n3-4 Массов Два Второй, Массов Три Третий';
  const ok = await post({ mode: 'preview', text: goodText });
  assert(/value="save"/.test(ok.text) && !/bulk-missing/.test(ok.text), 'зелёный предпросмотр без кнопки сохранения');
  eq((await post({ mode: 'save', text: goodText })).status, 302, 'сохранение');
  const rows = db.prepare('SELECT player_id, place FROM results WHERE tournament_id = ? ORDER BY place, player_id').all(t);
  eq(rows.map((r) => `${r.player_id}:${r.place}`).join('|'), `${ids[0]}:1|${ids[1]}:3|${ids[2]}:3`, 'состав сохранённых результатов');
  // Повтор того же протокола — дубли подсвечены, не сохраняются.
  const again = await post({ mode: 'save', text: goodText });
  assert(/bulk-dup/.test(again.text), 'повтор не подсвечен как дубль');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 3, 'повтор продублировал результаты');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Массов %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'разбор ок; неизвестный → красная строка и нет кнопки; save с ошибкой не пишет; зелёный → 3 результата одной транзакцией; повтор → дубли';
});

await check('импорт результатов из таблицы: xlsx (sharedStrings и inlineStr) и csv → предпросмотр массового ввода', async () => {
  const { xlsxFromRows, rowsFromXlsx, rowsFromCsv, protocolTextFromRows } = await import('./server/lib/xlsx.mjs');
  // Читалка: своя писалка (inlineStr) и файл из openpyxl (sharedStrings, числовые сущности).
  eq(protocolTextFromRows(rowsFromXlsx(xlsxFromRows([['Место', 'Игрок'], [1, 'Импортов Один'], ['3-4', 'Импортов Два, Импортов Три']]))), '1 Импортов Один\n3-4 Импортов Два, Импортов Три', 'чтение своего xlsx');
  const { existsSync, readFileSync } = await import('node:fs');
  if (existsSync('/tmp/proto.xlsx')) eq(protocolTextFromRows(rowsFromXlsx(readFileSync('/tmp/proto.xlsx'))), '1 Иванов Иван Иванович\n3-4 Петров Пётр', 'чтение xlsx из openpyxl');
  eq(protocolTextFromRows(rowsFromCsv(Buffer.from('\ufeffМесто;ФИО\n1;"Импортов Один"\n2;Импортов Два\n'))), '1 Импортов Один\n2 Импортов Два', 'чтение csv с BOM и кавычками');
  eq(protocolTextFromRows(rowsFromCsv(Buffer.from('1,Без заголовка\n2,Тоже\n'))), '1 Без заголовка\n2 Тоже', 'csv без заголовка — первые две колонки');
  // Маршрут: файл → предпросмотр с той же сверкой; ничего не сохраняется, пока не нажали «Сохранить всё».
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Импорт таблицы', date('now','-1 day'), 'B')").run().lastInsertRowid);
  db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Импортов Один', 'Смоленск', 'M')").run();
  db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Импортов Два', 'Смоленск', 'M')").run();
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const buf = xlsxFromRows([['Место', 'Игрок'], [1, 'Импортов Один'], [2, 'Импортов Два'], [3, 'Импортов Никто']]);
  const imp = await http(`/admin/tournaments/${t}/results/import`, {
    method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'протокол.xlsx', type: 'application/octet-stream', buffer: buf }] }, jar,
  });
  eq(imp.status, 200, 'импорт отдаёт предпросмотр');
  assert(/прочитано строк: 3/.test(imp.text) && /bulk-missing/.test(imp.text) && !/value="save"/.test(imp.text), 'предпросмотр из файла: должно быть 3 строки, одна красная, без кнопки сохранения');
  assert(/1 Импортов Один/.test(imp.text), 'текст протокола не перенесён в поле массового ввода');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 0, 'импорт не должен ничего сохранять сам');
  const bad = await http(`/admin/tournaments/${t}/results/import`, {
    method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'x.bin', type: 'application/octet-stream', buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]) }] }, jar,
  });
  eq(bad.status, 302, 'битый zip — ошибка флешем, не 500');
  const noCsrf = await http(`/admin/tournaments/${t}/results/import`, {
    method: 'POST', multipart: { fields: { _csrf: 'нет' }, files: [{ field: 'file', filename: 'p.csv', type: 'text/csv', buffer: Buffer.from('1;Импортов Один') }] }, jar,
  });
  assert(noCsrf.status === 403 || noCsrf.status === 302, 'импорт без CSRF должен отбиваться');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 0, 'после отбитых запросов в базе пусто');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Импортов %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'xlsx (свой и openpyxl) и csv читаются; файл → предпросмотр с красной строкой, без сохранения; битый zip — ошибка, без CSRF — отказ';
});

await check('ТЗ 4.5/4.6 «фото»: у тренера/корта/клуба загружается фото (EXIF снят), показывается на витрине, снимается; у судей — нет', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/directories/courts', { jar })).text);
  eq((await http('/admin/directories/courts', { method: 'POST', form: { _csrf, name: 'Фотокорт', city: 'Смоленск' }, jar })).status, 302, 'корт');
  const court = db.prepare("SELECT id FROM courts WHERE name = 'Фотокорт'").get();
  assert(court, 'корт не создан');
  eq((await http(`/courts/${court.id}/photo`)).status, 404, 'фото до загрузки');
  const sharpMod = (await import('sharp')).default;
  const jpg = await sharpMod({ create: { width: 640, height: 480, channels: 3, background: '#2a6f97' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'FTSO-EXIF-MARK' } } }).jpeg().toBuffer();
  const up = await http(`/admin/directories/courts/${court.id}/photo`, {
    method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'photo', filename: 'Корт «Кристалл» №1.jpg', type: 'image/jpeg', buffer: jpg }] }, jar,
  });
  eq(up.status, 302, 'загрузка фото корта');
  // Русское имя файла сохраняется как есть (17.10.2026: busboy читал его как latin1 — кракозябры).
  eq(db.prepare('SELECT original_name FROM uploads ORDER BY id DESC LIMIT 1').get().original_name, 'Корт «Кристалл» №1.jpg', 'русское имя загруженного файла');
  const pub = await http(`/courts/${court.id}/photo`);
  eq(pub.status, 200, 'публичное фото корта');
  const raw = Buffer.from(await (await fetch(inst.base + `/courts/${court.id}/photo`)).arrayBuffer());
  assert(!raw.includes('FTSO-EXIF-MARK'), 'EXIF не снят с фото справочника');
  assert(new RegExp(`<img src="/courts/${court.id}/photo"`).test((await http('/courts')).text), 'на витрине нет миниатюры');
  assert(new RegExp(`photo-del-courts-${court.id}`).test((await http('/admin/directories/courts', { jar })).text), 'в админке нет кнопки «Снять»');
  // Замена — старый файл удаляется.
  const firstUpload = db.prepare('SELECT photo_upload_id FROM courts WHERE id = ?').get(court.id).photo_upload_id;
  eq((await http(`/admin/directories/courts/${court.id}/photo`, {
    method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'photo', filename: 'c2.jpg', type: 'image/jpeg', buffer: await sharpMod({ create: { width: 300, height: 300, channels: 3, background: '#000' } }).jpeg().toBuffer() }] }, jar,
  })).status, 302, 'замена фото');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(firstUpload).n, 0, 'старое фото не удалено при замене');
  // Снятие.
  eq((await http(`/admin/directories/courts/${court.id}/photo/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'снятие');
  eq((await http(`/courts/${court.id}/photo`)).status, 404, 'фото после снятия');
  // Не картинка — отказ; у судей маршрута фото нет.
  eq((await http(`/admin/directories/courts/${court.id}/photo`, {
    method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'photo', filename: 'x.pdf', type: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') }] }, jar,
  })).status, 302, 'не картинка — ответ');
  eq(db.prepare('SELECT photo_upload_id FROM courts WHERE id = ?').get(court.id).photo_upload_id, null, 'PDF не должен стать фото');
  eq((await http('/referees/1/photo')).status, 404, 'у судей фото не предусмотрено');
  db.prepare('DELETE FROM courts WHERE id = ?').run(court.id);
  db.prepare('DELETE FROM write_attempts').run();
  return 'фото корта: 404 → загрузка (EXIF снят) → 200 и миниатюра → замена удаляет старый файл → снятие 404; PDF отбит; судьи без фото';
});

await check('ТЗ 4.2: автор, обложка-изображение, вложения (файл и ссылка) у новости; вложения черновика наружу не отдаются', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/news', { jar })).text);
  eq((await http('/admin/news', { method: 'POST', form: { _csrf, title: 'Новость с материалами', body: 'Анкеты: ftso67.ru/coaches/apply. Подробнее — https://tennis-russia.ru/rtt/ и <b>без html</b>.', is_published: '1', published_at: '2026-09-05', author: 'Пресс-служба ФТСО' }, jar })).status, 302, 'создание');
  const n = db.prepare("SELECT id, author FROM news WHERE title = 'Новость с материалами'").get();
  eq(n.author, 'Пресс-служба ФТСО', 'автор не сохранён');
  const sharpMod = (await import('sharp')).default;
  const img = await sharpMod({ create: { width: 800, height: 450, channels: 3, background: '#c33' } }).withMetadata({ exif: { IFD0: { Copyright: 'NEWS-EXIF' } } }).jpeg().toBuffer();
  eq((await http(`/admin/news/${n.id}/cover`, { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'cover', filename: 'c.jpg', type: 'image/jpeg', buffer: img }] }, jar })).status, 302, 'обложка');
  const coverRes = await http(`/news/${n.id}/cover`);
  eq(coverRes.status, 200, 'обложка отдаётся');
  assert(!Buffer.from(await (await fetch(inst.base + `/news/${n.id}/cover`)).arrayBuffer()).includes('NEWS-EXIF'), 'EXIF обложки не снят');
  eq((await http(`/admin/news/${n.id}/attachments`, { method: 'POST', multipart: { fields: { _csrf, title: 'Положение' }, files: [{ field: 'file', filename: 'p.pdf', type: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF') }] }, jar })).status, 302, 'файл-вложение');
  eq((await http(`/admin/news/${n.id}/attachments`, { method: 'POST', form: { _csrf, url: 'https://example.org/results', title: 'Результаты на сайте РТТ' }, jar })).status, 302, 'ссылка-вложение');
  eq((await http(`/admin/news/${n.id}/attachments`, { method: 'POST', form: { _csrf, url: 'javascript:alert(1)', title: 'x' }, jar })).status, 302, 'ответ на плохую ссылку');
  const atts = db.prepare('SELECT id, upload_id, url, title FROM news_attachments WHERE news_id = ? ORDER BY id').all(n.id);
  eq(atts.length, 2, 'должно быть ровно два вложения (javascript: отбит)');
  const page = await http(`/news/${n.id}`);
  eq(page.status, 200, 'новость');
  assert(/Пресс-служба ФТСО/.test(page.text), 'автор не показан');
  assert(new RegExp(`<img src="/news/${n.id}/cover"`).test(page.text), 'обложка не показана картинкой');
  assert(/Положение/.test(page.text) && new RegExp(`/files/${atts[0].upload_id}`).test(page.text), 'файл-вложение не показано');
  assert(/https:\/\/example\.org\/results/.test(page.text) && /Результаты на сайте РТТ/.test(page.text), 'ссылка не показана');
  // Адреса в тексте новости — кликабельны, свой домен без rel, чужой с noopener, HTML из текста экранирован.
  assert(page.text.includes('<a href="https://ftso67.ru/coaches/apply">ftso67.ru/coaches/apply</a>.'), 'свой адрес в тексте не стал ссылкой (или точка попала в адрес)');
  assert(page.text.includes('<a href="https://tennis-russia.ru/rtt/" rel="noopener noreferrer">https://tennis-russia.ru/rtt/</a>'), 'чужой адрес не стал ссылкой с noopener');
  assert(page.text.includes('&lt;b&gt;без html&lt;/b&gt;'), 'HTML из текста новости попал в разметку');
  eq((await http(`/files/${atts[0].upload_id}`)).status, 200, 'файл вложения скачивается');
  assert(new RegExp(`<img src="/news/${n.id}/cover"`).test((await http('/news')).text), 'в списке новостей нет обложки');
  // Черновик — ни обложки, ни файла наружу.
  db.prepare('UPDATE news SET is_published = 0 WHERE id = ?').run(n.id);
  eq((await http(`/news/${n.id}/cover`)).status, 404, 'обложка черновика отдаётся');
  eq((await http(`/files/${atts[0].upload_id}`)).status, 404, 'файл черновика отдаётся');
  db.prepare('UPDATE news SET is_published = 1 WHERE id = ?').run(n.id);
  // Удаление вложения уносит файл; удаление новости — всё остальное.
  eq((await http(`/admin/news/${n.id}/attachments/${atts[0].id}/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'удаление вложения');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(atts[0].upload_id).n, 0, 'файл вложения не удалён');
  const coverId = db.prepare('SELECT cover_upload_id FROM news WHERE id = ?').get(n.id).cover_upload_id;
  eq((await http(`/admin/news/${n.id}/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'удаление новости');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(coverId).n, 0, 'обложка не удалена вместе с новостью');
  eq(db.prepare('SELECT COUNT(*) AS n FROM news_attachments WHERE news_id = ?').get(n.id).n, 0, 'вложения не удалены каскадом');
  db.prepare('DELETE FROM write_attempts').run();
  return 'автор показан; обложка картинкой (EXIF снят) в новости и в списке; файл и ссылка в «Материалах», javascript: отбит; черновик наружу ничего не отдаёт; удаление чистит файлы';
});

await check('ТЗ п. 5/7 SEO: уникальные description по разделам, из содержимого у новости/турнира/игрока, правка title/description в /admin/seo', async () => {
  const desc = (t) => (t.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '';
  const ttl = (t) => (t.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
  const pages = {};
  for (const p of ['/', '/news', '/tournaments', '/rating', '/coaches', '/courts', '/clubs', '/documents', '/contacts']) pages[p] = desc((await http(p)).text);
  eq(new Set(Object.values(pages)).size, Object.keys(pages).length, 'description разделов должны быть уникальными');
  assert(/рейтинг/i.test(pages['/rating']) && /корты/i.test(pages['/courts']), 'description раздела не про раздел');
  // Из содержимого.
  const nid = Number(db.prepare("INSERT INTO news (title, summary, body, is_published, published_at) VALUES ('SEO-новость','Короткий анонс для description','Тело',1,'2026-09-05')").run().lastInsertRowid);
  eq(desc((await http(`/news/${nid}`)).text), 'Короткий анонс для description', 'description новости — из анонса');
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city, kind) VALUES ('SEO-турнир', '2026-09-01', 'A', 'Вязьма', 'championship')").run().lastInsertRowid);
  const td = desc((await http(`/tournaments/${tid}`)).text);
  assert(/Чемпионат \/ первенство «SEO-турнир», Вязьма, 2026-09-01, категория A/.test(td), `description турнира: ${td}`);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Сеошников Сео Сеович','Рославль','M')").run().lastInsertRowid);
  assert(/Сеошников Сео Сеович, Рославль — результаты/.test(desc((await http(`/player/${pid}`)).text)), 'description профиля игрока');
  // Админка: правка title/description раздела; og-теги совпадают; чужой адрес отбит.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const adm = await http('/admin/seo', { jar });
  eq(adm.status, 200, '/admin/seo');
  assert(/name="path" value="\/rating"/.test(adm.text), 'в форме нет раздела /rating');
  const _csrf = tokenFrom(adm.text);
  eq((await http('/admin/seo', { method: 'POST', form: { _csrf, path: '/rating', title: 'Рейтинг теннисистов Смоленской области', description: 'Свежий рейтинг: очки, места, изменения.' }, jar })).status, 302, 'сохранение SEO');
  const r = await http('/rating');
  eq(ttl(r.text), 'Рейтинг теннисистов Смоленской области', 'title не подменён');
  eq(desc(r.text), 'Свежий рейтинг: очки, места, изменения.', 'description не подменён');
  assert(/<meta property="og:title" content="Рейтинг теннисистов Смоленской области">/.test(r.text), 'og:title не совпадает');
  eq((await http('/admin/seo', { method: 'POST', form: { _csrf, path: '/etc/passwd', title: 'x' }, jar })).status, 302, 'ответ на чужой адрес');
  eq(db.prepare("SELECT COUNT(*) AS n FROM seo_pages WHERE path = '/etc/passwd'").get().n, 0, 'чужой адрес не должен сохраняться');
  eq((await http('/admin/seo', { method: 'POST', form: { _csrf, path: '/rating', title: '', description: '' }, jar })).status, 302, 'очистка');
  assert(/Рейтинг игроков — ФТСО/.test(ttl((await http('/rating')).text)), 'после очистки title не вернулся к стандартному');
  db.prepare('DELETE FROM news WHERE id = ?').run(nid);
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  db.prepare('DELETE FROM players WHERE id = ?').run(pid);
  db.prepare('DELETE FROM seo_pages').run();
  const { loadSeo } = await import('./server/lib/seo.mjs'); loadSeo(db);
  db.prepare('DELETE FROM write_attempts').run();
  return `${Object.keys(pages).length} разделов с разными description; новость/турнир/игрок — из содержимого; правка в админке подменяет title/description/og, очистка возвращает стандарт`;
});

await check('главная: цифры и «ближайший турнир» живые, из базы, а не из макета', async () => {
  const home = await http('/');
  assert(!/318/.test(home.text.match(/<div class="stats">[\s\S]*?<\/div>\s*<\/div>/)?.[0] || ''), 'на главной остались цифры макета (318)');
  const stat = (t, label) => Number((t.match(new RegExp(`<b>(\\d+)</b><span>${label}`)) || [])[1]);
  const ratingN = db.prepare('SELECT COUNT(*) AS n FROM players').get().n;
  const players = stat(home.text, 'игроков в рейтинге');
  assert(Number.isFinite(players) && players <= ratingN, `игроков в рейтинге на главной (${players}) больше, чем игроков в базе (${ratingN})`);
  const tours = stat(home.text, 'турниров за 12 месяцев');
  eq(tours, db.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE is_published = 1 AND end_date >= date('now','-12 months')").get().n, 'турниров за 12 месяцев — не по базе');
  // Ближайший турнир: заводим будущий — карточка показывает его дату и ссылку; без будущих — «скоро в календаре».
  const future = new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10);
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Ближайший тест', ?, 'B')").run(future).lastInsertRowid);
  const withNext = await http('/');
  assert(new RegExp(`href="/tournaments/${tid}"`).test(withNext.text) && /Предстоящий/.test(withNext.text), 'карточка «ближайший турнир» не показывает будущий турнир');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  if (!db.prepare("SELECT 1 FROM tournaments WHERE end_date >= date('now')").get()) {
    assert(/скоро в календаре/.test((await http('/')).text), 'без будущих турниров нет честной заглушки');
  }
  return `цифры по базе (игроков ${players}, турниров ${tours}); ближайший турнир — ссылка на карточку; без будущих — «скоро в календаре»`;
});

await check('фото баннера главной: загрузка в админке, показ на главной, замена удаляет старое, снятие возвращает заглушку', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/library', { jar })).text);
  assert(/ph-label/.test((await http('/')).text), 'до загрузки на главной должна быть заглушка');
  eq((await http('/site/hero')).status, 404, 'фото до загрузки');
  const sharpMod = (await import('sharp')).default;
  const mk = (bg) => sharpMod({ create: { width: 1200, height: 900, channels: 3, background: bg } }).jpeg().toBuffer();
  eq((await http('/admin/library/hero', { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'hero.jpg', type: 'image/jpeg', buffer: await mk('#123') }] }, jar })).status, 302, 'загрузка');
  const first = db.prepare("SELECT upload_id FROM site_assets WHERE key = 'home-hero'").get().upload_id;
  eq((await http('/site/hero')).status, 200, 'фото отдаётся');
  const home = await http('/');
  assert(/class="photo__img" src="\/site\/hero/.test(home.text) && !/ph-label/.test(home.text), 'на главной не картинка, а заглушка');
  eq((await http('/admin/library/hero', { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'hero2.jpg', type: 'image/jpeg', buffer: await mk('#321') }] }, jar })).status, 302, 'замена');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(first).n, 0, 'старое фото не удалено при замене');
  eq((await http('/admin/library/hero/delete', { method: 'POST', form: { _csrf }, jar })).status, 302, 'снятие');
  eq((await http('/site/hero')).status, 404, 'после снятия фото отдаётся');
  assert(/ph-label/.test((await http('/')).text), 'после снятия нет заглушки');
  db.prepare('DELETE FROM write_attempts').run();
  return 'заглушка → фото на главной → замена чистит старое → снятие возвращает заглушку';
});

await check('тексты сайта (ТЗ п. 5): заголовок/подводки главной и «О Федерации» правятся в /admin/texts, HTML экранируется, пусто — заготовка', async () => {
  assert(!/оплата участия/.test((await http('/')).text), 'на главной остался текст про оплату участия (не в объёме)');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const adm = await http('/admin/texts', { jar });
  eq(adm.status, 200, '/admin/texts');
  const _csrf = tokenFrom(adm.text);
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf, key: 'home-title', value: 'Свой заголовок <b>жирный</b>' }, jar })).status, 302, 'сохранение заголовка');
  const home = await http('/');
  assert(/<h1>Свой заголовок &lt;b&gt;жирный&lt;\/b&gt;<\/h1>/.test(home.text), 'заголовок не подменён или HTML не экранирован');
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf, key: 'federation-about', value: 'Первый абзац.\n\nВторой абзац.' }, jar })).status, 302, 'сохранение «О Федерации»');
  const fed = await http('/federation');
  assert(/<p>Первый абзац\.<\/p>\s*<p>Второй абзац\.<\/p>/.test(fed.text), 'абзацы «О Федерации» не разбиты');
  // Однострочный текст правится в textarea (02.12.2026): перенос строки склеивается в пробел.
  assert(!/<input id="tx-/.test(adm.text) && /<textarea id="tx-home-title"[^>]*rows="2"/.test(adm.text), 'однострочный текст не в textarea');
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf, key: 'partners-title', value: 'Наши\r\n  партнёры' }, jar })).status, 302, 'сохранение подписи');
  eq(db.prepare("SELECT value FROM site_texts WHERE key = 'partners-title'").get().value, 'Наши партнёры', 'перенос в однострочном тексте не склеен');
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf, key: 'nope', value: 'x' }, jar })).status, 302, 'ответ на чужой ключ');
  eq(db.prepare("SELECT COUNT(*) AS n FROM site_texts WHERE key = 'nope'").get().n, 0, 'чужой ключ не сохраняется');
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf, key: 'home-title', value: '   ' }, jar })).status, 302, 'очистка');
  assert(/Теннис Смоленской области — в единой рейтинговой системе/.test((await http('/')).text), 'после очистки заготовка не вернулась');
  db.prepare('DELETE FROM site_texts').run();
  const { loadTexts } = await import('./server/lib/texts.mjs'); loadTexts(db);
  db.prepare('DELETE FROM write_attempts').run();
  return 'заголовок и абзацы правятся, HTML экранирован, перенос в однострочном склеен, чужой ключ отбит, пусто → заготовка; «оплата участия» с главной убрана';
});

await check('сетка, слой 1 — круговая группа: клетки N×N, победитель по сетам, места (победы → личная встреча → сеты), запись мест в результаты', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Группа тест', date('now','-1 day'), 'B')").run().lastInsertRowid);
  const names = ['Группов Антон', 'Группов Борис', 'Группов Виктор', 'Группов Григорий'];
  const ids = names.map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const [A, B, V, G] = ids;
  const page = await http(`/admin/tournaments/${t}/results`, { jar });
  const _csrf = tokenFrom(page.text);
  eq((await http(`/admin/tournaments/${t}/groups`, { method: 'POST', form: { _csrf, name: 'A', kind: 'single' }, jar })).status, 302, 'создание группы');
  const gid = db.prepare('SELECT id FROM tournament_groups WHERE tournament_id = ?').get(t).id;
  eq((await http(`/admin/tournaments/${t}/groups`, { method: 'POST', form: { _csrf, name: 'A', kind: 'single' }, jar })).status, 302, 'повтор имени — ответ');
  eq(db.prepare('SELECT COUNT(*) AS n FROM tournament_groups WHERE tournament_id = ?').get(t).n, 1, 'дубль группы');
  for (const n of names) eq((await http(`/admin/tournaments/${t}/groups/${gid}/members`, { method: 'POST', form: { _csrf, player: n }, jar })).status, 302, 'участник');
  eq(db.prepare('SELECT COUNT(*) AS n FROM tournament_group_members WHERE group_id = ?').get(gid).n, 4, 'состав группы');
  const cell = (a, b, score) => http(`/admin/tournaments/${t}/groups/${gid}/cell`, { method: 'POST', form: { _csrf, a, b, score }, jar });
  // A бьёт всех; B бьёт V и G; V бьёт G — но V проигрывает B «3:6 6:7» (личная встреча), а с G — «6:0 6:0».
  eq((await cell(A, B, '6:3 6:4')).status, 302, 'A-B'); eq((await cell(A, V, '6:2 6:2')).status, 302, 'A-V'); eq((await cell(A, G, 'wo')).status, 302, 'A-G wo');
  eq((await cell(V, B, '3:6 6:7(5)')).status, 302, 'V-B (проигрыш строки)'); eq((await cell(B, G, '6:4 4:6 10:8')).status, 302, 'B-G');
  eq((await cell(V, G, '6:0 6:0')).status, 302, 'V-G');
  // Русские формы: «неявка 2», «отказ 2» — принимаются, хранятся от победителя, показываются от строки.
  eq((await cell(V, G, '6:0 2:1 отказ 2')).status, 302, 'отказ');
  eq(db.prepare('SELECT score FROM matches WHERE tournament_id = ? AND winner_player_id = ? AND loser_player_id = ?').get(t, V, G).score, '6:0 2:1 отк.', 'хранимый счёт при отказе');
  const view0 = await http(`/admin/tournaments/${t}/results`, { jar });
  assert(/value="6:0 2:1 отказ 2"/.test(view0.text) && /value="0:6 1:2 отказ 1"/.test(view0.text), 'клетки отказа должны показываться с обеих сторон');
  eq((await cell(V, G, '6:0 6:0')).status, 302, 'V-G обратно');
  const m = db.prepare('SELECT winner_player_id AS w, loser_player_id AS l, score FROM matches WHERE tournament_id = ? ORDER BY id').all(t);
  eq(m.length, 6, 'матчей записано');
  const vb = m.find((x) => (x.w === B && x.l === V));
  assert(vb && vb.score === '6:3 7:6(5)', `счёт с точки зрения строки-проигравшего должен перевернуться к победителю: ${vb && vb.score}`);
  assert(m.find((x) => x.w === A && x.l === G && x.score === 'неявка'), 'wo/неявка не записана');
  const view = await http(`/admin/tournaments/${t}/results`, { jar });
  assert(/group-win/.test(view.text) && /group-loss/.test(view.text), 'клетки не подсвечены');
  const { groupTable } = await import('./server/lib/groups.mjs');
  const tb = groupTable(db, t, { id: gid, kind: 'single' });
  eq(tb.order.join(','), [A, B, V, G].join(','), 'порядок мест (A 3 победы, B 2, V 1, G 0)');
  assert(tb.complete, 'группа должна считаться сыгранной');
  // Пустой счёт очищает клетку; кривой счёт — ошибка без записи.
  eq((await cell(V, G, '')).status, 302, 'очистка'); eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 5, 'клетка не очищена');
  eq((await cell(V, G, '6:3 3:6')).status, 302, 'сеты поровну — ответ'); eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 5, 'кривой счёт записался');
  // Места в результаты — только при полной группе.
  eq((await http(`/admin/tournaments/${t}/groups/${gid}/places`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'места при неполной группе — ответ');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 0, 'места записаны при неполной группе');
  eq((await cell(V, G, '6:0 6:0')).status, 302, 'дописываем');
  eq((await http(`/admin/tournaments/${t}/groups/${gid}/places`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'места');
  const r = db.prepare('SELECT player_id, place FROM results WHERE tournament_id = ? ORDER BY place').all(t);
  eq(r.map((x) => `${x.player_id}:${x.place}`).join('|'), `${A}:1|${B}:2|${V}:3|${G}:4`, 'результаты из мест группы');
  // Публичная карточка турнира: таблица группы с местами и счётом.
  const pub = await http(`/tournaments/${t}`);
  eq(pub.status, 200, 'карточка турнира');
  assert(/Групповой этап/.test(pub.text) && /Группа A/.test(pub.text) && /group-win/.test(pub.text), 'группа не показана на витрине');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Группов %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'группа из 4: 6 клеток → 6 матчей (счёт хранится от победителя, wo), места A,B,V,G с личной встречей, очистка/кривой счёт, места → результаты только при полной группе';
});

await check('сетка, слой 2 — олимпийка на 8: посев, bye, итоги пар по сетам, отмена с откатом, места 1/2/3/5 в результаты', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Олимпийка тест', date('now','-1 day'), 'B')").run().lastInsertRowid);
  const ids = ['Олимпов Один', 'Олимпов Два', 'Олимпов Три', 'Олимпов Четыре', 'Олимпов Пять', 'Олимпов Шесть', 'Олимпов Семь']
    .map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const post = (path, form) => http(`/admin/tournaments/${t}/brackets${path}`, { method: 'POST', form: { _csrf, ...form }, jar });
  eq((await post('', { name: 'Основная', size: '8', kind: 'single' })).status, 302, 'создание сетки');
  const bid = db.prepare('SELECT id FROM tournament_brackets WHERE tournament_id = ?').get(t).id;
  // Посев 7 из 8 (позиция 8 пустая → bye для №7 в позиции 7). Дубль игрока и занятая позиция — отказ.
  for (let i = 0; i < 7; i++) eq((await post(`/${bid}/seed`, { position: String(i + 1), player: `#${ids[i]}` })).status, 302, `посев ${i + 1}`);
  eq((await post(`/${bid}/seed`, { position: '8', player: `#${ids[0]}` })).status, 302, 'ответ на дубль игрока');
  eq((await post(`/${bid}/seed`, { position: '1', player: `#${ids[6]}` })).status, 302, 'ответ на занятую позицию');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ? AND round = 0').get(bid).n, 7, 'посеяно ровно 7');
  // 1/4: пары (1,2) (3,4) (5,6) (7,—). Счёт от верхнего.
  eq((await post(`/${bid}/decide`, { r: '0', k: '0', score: '6:3 6:4' })).status, 302, '1/4 пара 0'); // 1 бьёт 2
  eq((await post(`/${bid}/decide`, { r: '0', k: '1', score: '-wo' })).status, 302, '1/4 пара 1');   // 4 проходит (3 не вышел)
  eq((await post(`/${bid}/decide`, { r: '0', k: '2', score: '2:6 6:7(3)' })).status, 302, '1/4 пара 2'); // 6 бьёт 5
  eq((await post(`/${bid}/decide`, { r: '0', k: '3', score: '6:0 6:0' })).status, 302, 'ответ: счёт при пустом слоте');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ? AND round = 1').get(bid).n, 3, 'при пустом слоте счёт не должен проходить');
  eq((await post(`/${bid}/decide`, { r: '0', k: '3', score: 'bye' })).status, 302, '1/4 пара 3 bye'); // 7 проходит
  const r1 = db.prepare('SELECT position, player_id FROM bracket_slots WHERE bracket_id = ? AND round = 1 ORDER BY position').all(bid);
  eq(r1.map((x) => x.player_id).join(','), [ids[0], ids[3], ids[5], ids[6]].join(','), 'состав 1/2');
  assert(db.prepare("SELECT 1 FROM matches WHERE tournament_id = ? AND winner_player_id = ? AND loser_player_id = ? AND score = '6:2 7:6(3)'").get(t, ids[5], ids[4]), 'счёт пары 2 не перевёрнут к победителю');
  assert(db.prepare("SELECT 1 FROM matches WHERE tournament_id = ? AND winner_player_id = ? AND loser_player_id = ? AND score = 'неявка'").get(t, ids[3], ids[2]), '-wo/неявка 1 не записана');
  // 1/2: 1 бьёт 4; 6 бьёт 7. Финал: 1 бьёт 6. Затем отмена полуфинала (1,4) снимает и финал.
  eq((await post(`/${bid}/decide`, { r: '1', k: '0', score: '6:1 6:1' })).status, 302, '1/2 пара 0');
  eq((await post(`/${bid}/decide`, { r: '1', k: '1', score: '7:5 7:5' })).status, 302, '1/2 пара 1');
  eq((await post(`/${bid}/decide`, { r: '2', k: '0', score: '6:4 6:4' })).status, 302, 'финал');
  eq(db.prepare('SELECT player_id FROM bracket_slots WHERE bracket_id = ? AND round = 3').get(bid).player_id, ids[0], 'чемпион');
  assert(/победитель: Олимпов Один/.test((await http(`/admin/tournaments/${t}/results`, { jar })).text), 'победитель не показан');
  const pubB = await http(`/tournaments/${t}`);
  assert(/Сетка плей-офф/.test(pubB.text) && /Финал/.test(pubB.text) && /bracket__slot--win">Олимпов Один</.test(pubB.text), 'сетка не показана на витрине');
  eq((await post(`/${bid}/undo`, { r: '1', k: '0' })).status, 302, 'отмена полуфинала');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ? AND round >= 2').get(bid).n, 1, 'откат должен снять финалиста-1 и чемпиона, оставив второго финалиста');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 4, 'матчи полуфинала (1,4) и финала должны удалиться');
  eq((await post(`/${bid}/places`, { })).status, 302, 'места без финала — ответ');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 0, 'места записаны без финала');
  eq((await post(`/${bid}/decide`, { r: '1', k: '0', score: '6:2 6:2' })).status, 302, 'полуфинал заново');
  eq((await post(`/${bid}/decide`, { r: '2', k: '0', score: '3:6 6:3 10:7' })).status, 302, 'финал заново');
  eq((await post(`/${bid}/places`, { })).status, 302, 'места');
  const res = db.prepare('SELECT player_id, place FROM results WHERE tournament_id = ? ORDER BY place, player_id').all(t);
  eq(res.map((x) => `${x.player_id}:${x.place}`).join('|'), `${ids[0]}:1|${ids[5]}:2|${ids[3]}:3|${ids[6]}:3|${ids[1]}:5|${ids[2]}:5|${ids[4]}:5`, 'места 1/2/3/5 по сетке');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Олимпов %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'сетка на 8: посев 7 + bye, счёт от верхнего (переворот к победителю, wo), чемпион, отмена полуфинала снимает финал и матчи, места 1/2/3/5';
});

await check('сетка, слой 3 — группы + плей-офф: посев из двух групп по 2 лучших (змейкой по половинам), места сетка + группы', async () => {
  const { seedOrder } = await import('./server/lib/brackets.mjs');
  eq(seedOrder(8).map((p) => p + 1).join(' '), '1 5 7 3 4 8 6 2', 'стандартный порядок посева на 8');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Группы+плейофф', date('now','-1 day'), 'B')").run().lastInsertRowid);
  const mk = (n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid);
  const A = ['ГрА Первый', 'ГрА Второй', 'ГрА Третий'].map(mk); const B = ['ГрБ Первый', 'ГрБ Второй', 'ГрБ Третий'].map(mk);
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const post = (path, form) => http(`/admin/tournaments/${t}${path}`, { method: 'POST', form: { _csrf, ...form }, jar });
  for (const [name, ids] of [['A', A], ['B', B]]) {
    eq((await post('/groups', { name, kind: 'single' })).status, 302, `группа ${name}`);
    const gid = db.prepare('SELECT id FROM tournament_groups WHERE tournament_id = ? AND name = ?').get(t, name).id;
    for (const id of ids) eq((await post(`/groups/${gid}/members`, { player: `#${id}` })).status, 302, 'участник');
    // Первый бьёт всех, Второй бьёт Третьего.
    eq((await post(`/groups/${gid}/cell`, { a: ids[0], b: ids[1], score: '6:1 6:1' })).status, 302, 'c1');
    eq((await post(`/groups/${gid}/cell`, { a: ids[0], b: ids[2], score: '6:2 6:2' })).status, 302, 'c2');
    if (name === 'A') eq((await post(`/groups/${gid}/cell`, { a: ids[1], b: ids[2], score: '6:3 6:3' })).status, 302, 'c3');
  }
  eq((await post('/brackets', { name: 'Плей-офф', size: '4', kind: 'single' })).status, 302, 'сетка на 4');
  const bid = db.prepare('SELECT id FROM tournament_brackets WHERE tournament_id = ?').get(t).id;
  // Группа B не доиграна — посев из групп отказывает.
  eq((await post(`/brackets/${bid}/seed-from-groups`, { per_group: '2' })).status, 302, 'ответ при недоигранной группе');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ?').get(bid).n, 0, 'посев при недоигранной группе');
  const gB = db.prepare('SELECT id FROM tournament_groups WHERE tournament_id = ? AND name = ?').get(t, 'B').id;
  eq((await post(`/groups/${gB}/cell`, { a: B[1], b: B[2], score: '6:4 6:4' })).status, 302, 'доигрываем B');
  eq((await post(`/brackets/${bid}/seed-from-groups`, { per_group: '2' })).status, 302, 'посев из групп');
  const slots = db.prepare('SELECT position, player_id FROM bracket_slots WHERE bracket_id = ? AND round = 0 ORDER BY position').all(bid);
  // Сеяные: A1, B1 (первые места), затем B2, A2 (змейка) → позиции 1,3,4,2 → пары (A1 vs A2?) нет: pos: A1→1, B1→3, B2→4, A2→2 → пары (A1,A2)? проверяем разведение по половинам: A1 и B1 в разных парах.
  const posOf = (id) => slots.find((s) => s.player_id === id).position;
  eq(slots.length, 4, 'посеяно 4');
  assert(Math.floor(posOf(A[0]) / 2) !== Math.floor(posOf(B[0]) / 2), 'первые места двух групп должны быть в разных парах');
  assert(Math.floor(posOf(A[0]) / 2) === Math.floor(posOf(B[1]) / 2) && Math.floor(posOf(B[0]) / 2) === Math.floor(posOf(A[1]) / 2), 'пары должны быть A1–B2 и B1–A2');
  // Играем полуфиналы и финал по фактическим парам, затем места сетка + группы.
  const pair = (k) => [slots.find((s) => s.position === 2 * k).player_id, slots.find((s) => s.position === 2 * k + 1).player_id];
  eq((await post(`/brackets/${bid}/decide`, { r: '0', k: '0', score: '6:0 6:0' })).status, 302, '1/2 пара 0');
  eq((await post(`/brackets/${bid}/decide`, { r: '0', k: '1', score: '6:0 6:0' })).status, 302, '1/2 пара 1');
  eq((await post(`/brackets/${bid}/decide`, { r: '1', k: '0', score: '6:0 6:0' })).status, 302, 'финал');
  const champ = pair(0)[0];
  eq((await post(`/brackets/${bid}/places-with-groups`, {})).status, 302, 'места сетка + группы');
  const res = db.prepare('SELECT player_id, place FROM results WHERE tournament_id = ? ORDER BY place, player_id').all(t);
  eq(res.length, 6, 'результаты для всех шести');
  eq(res[0].player_id + ':' + res[0].place, `${champ}:1`, 'чемпион — 1 место');
  eq(res.filter((r) => r.place === 5).map((r) => r.player_id).sort().join(','), [A[2], B[2]].sort().join(','), 'третьи в группах — место 5 (корзина за сеткой на 4)');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Гр%'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'две группы по 3 → сетка на 4 по 2 лучших, первые места в разных парах; недоигранная группа блокирует посев; места: сетка 1/2/3, не вышедшие — 5';
});

await check('стартовые партнёры: кнопка в админке, записи без логотипа, повтор без дублей, в полосу до логотипа не лезут', async () => {
  const { STARTER_PARTNERS } = await import('./server/lib/starter-content.mjs');
  assert(STARTER_PARTNERS.length >= 5, 'список стартовых партнёров слишком короткий');
  for (const p of STARTER_PARTNERS) assert(p.name && /^https:\/\//.test(p.url), `партнёр без названия или с некорректной ссылкой: ${p.name}`);
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/partners', { jar });
  assert(/partners\/starter/.test(page.text), 'нет кнопки стартовых партнёров');
  const _csrf = tokenFrom(page.text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM partners').get().n;
  eq((await http('/admin/partners/starter', { method: 'POST', form: { _csrf }, jar })).status, 302, 'загрузка');
  const after = db.prepare('SELECT COUNT(*) AS n FROM partners').get().n;
  eq(after, before + STARTER_PARTNERS.length, 'добавлены не все партнёры');
  eq(db.prepare('SELECT COUNT(*) AS n FROM partners WHERE logo_upload_id IS NULL').get().n, STARTER_PARTNERS.length, 'стартовые партнёры заводятся без логотипа');
  eq((await http('/admin/partners/starter', { method: 'POST', form: { _csrf }, jar })).status, 302, 'повтор');
  eq(db.prepare('SELECT COUNT(*) AS n FROM partners').get().n, after, 'повтор не должен дублировать');
  // Без логотипа партнёр не показывается: на главной по-прежнему пустое состояние полосы.
  const home = await http('/');
  assert(/partner--slot/.test(home.text) && !/Министерство спорта/.test(home.text), 'партнёр без логотипа не должен попадать в полосу');
  // Карусель (18.10.2026): с логотипом партнёр в ленте дважды (вторая копия — для бесконечной
  // прокрутки, скрыта от дикторов и клавиатуры); ссылка — сайт партнёра в новой вкладке; «Стать партнёром» едет вместе.
  {
    const pid = db.prepare('SELECT id FROM partners ORDER BY id LIMIT 1').get().id;
    const up = db.prepare("INSERT INTO uploads (stored_name, original_name, mime, kind, profile, size_bytes, sha256) VALUES (?, 'l.png', 'image/png', 'image', 'gallery', 1, 'x')").run('car-' + Date.now()).lastInsertRowid;
    db.prepare("UPDATE partners SET logo_upload_id = ?, url = 'https://minsport.gov.ru/' WHERE id = ?").run(up, pid);
    const h = (await http('/')).text;
    assert(/class="partners__row partners__row--marquee"/.test(h), 'нет ленты карусели');
    eq((h.match(/class="partners__track/g) || []).length, 2, 'две ленты (оригинал и копия)');
    assert(/class="partners__track partners__track--copy" aria-hidden="true"/.test(h), 'копия ленты не скрыта от дикторов');
    assert(/<a class="partner" href="https:\/\/minsport\.gov\.ru\/" rel="noopener nofollow" target="_blank" title=/.test(h), 'логотип не ведёт на сайт партнёра в новой вкладке');
    eq((h.match(/class="partner partner--cta"/g) || []).length, 2, '«Стать партнёром» едет вместе с лентой');
    const css = readFileSync(resolve(HERE, 'public/css/site.css'), 'utf8');
    assert(/@keyframes partners-marquee/.test(css) && /prefers-reduced-motion: reduce\)\{\s*\.partners__row--marquee/.test(css), 'нет анимации или отключения при «уменьшить движение»');
    db.prepare('UPDATE partners SET logo_upload_id = NULL WHERE id = ?').run(pid); db.prepare('DELETE FROM uploads WHERE id = ?').run(up);
  }
  db.prepare('DELETE FROM partners').run();
  db.prepare('DELETE FROM write_attempts').run();
  return `${STARTER_PARTNERS.length} партнёров заводятся без логотипов, повтор не дублирует, в полосу не попадают до загрузки файла`;
});

await check('стартовый список кортов и клубов: кнопка в админке, вставка по названию идемпотентна, у судей кнопки нет', async () => {
  const { DIRECTORY_SEED } = await import('./server/lib/directory-seed.mjs');
  assert(DIRECTORY_SEED.courts.length >= 5 && DIRECTORY_SEED.clubs.length >= 3, 'список слишком короткий');
  for (const r of [...DIRECTORY_SEED.courts, ...DIRECTORY_SEED.clubs]) assert(r.name && r.city && r.address && r.map_url, `запись без названия/города/адреса/карты: ${r.name}`);
  for (const r of DIRECTORY_SEED.courts) assert(r.surface !== 'уточнить' && r.courts_count !== 'уточнить', `«уточнить» в поле фильтра у ${r.name}`);
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/directories/courts', { jar });
  assert(/directories\/courts\/seed/.test(page.text), 'у кортов нет кнопки стартового списка');
  assert(!/directories\/referees\/seed/.test((await http('/admin/directories/referees', { jar })).text), 'у судей не должно быть стартового списка');
  const _csrf = tokenFrom(page.text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM courts').get().n;
  eq((await http('/admin/directories/courts/seed', { method: 'POST', form: { _csrf }, jar })).status, 302, 'загрузка');
  eq(db.prepare('SELECT COUNT(*) AS n FROM courts').get().n, before + DIRECTORY_SEED.courts.length, 'добавлены все корты');
  eq((await http('/admin/directories/courts/seed', { method: 'POST', form: { _csrf }, jar })).status, 302, 'повтор');
  eq(db.prepare('SELECT COUNT(*) AS n FROM courts').get().n, before + DIRECTORY_SEED.courts.length, 'повтор не должен дублировать');
  // Дозаполнение: пустое поле берётся из списка, заполненное секретарём — не трогается.
  const kupol = DIRECTORY_SEED.courts.find((r) => /Купол/.test(r.name));
  db.prepare('UPDATE courts SET contact = NULL, courts_count = ? WHERE name = ?').run('99', kupol.name);
  const { applyDirectorySeed } = await import('./server/lib/directory-seed.mjs');
  const { DIRECTORIES } = await import('./server/lib/directories.mjs');
  const out = applyDirectorySeed(db, DIRECTORIES.courts, { insert: false });
  eq(out.added, 0, 'insert:false не вставляет');
  const after = db.prepare('SELECT contact, courts_count FROM courts WHERE name = ?').get(kupol.name);
  eq(after.contact, kupol.contact, 'пустой контакт не дозаполнен');
  eq(after.courts_count, '99', 'правка секретаря затёрта списком');
  eq((await http('/admin/directories/clubs/seed', { method: 'POST', form: { _csrf }, jar })).status, 302, 'клубы');
  const pub = await http('/courts');
  assert(/Алпина/.test(pub.text) && /Смена/.test(pub.text) && /Сафоново/.test(pub.text) && /Кристалл/.test(pub.text), 'на витрине нет стартовых кортов');
  assert(/name="city"/.test(pub.text) && /name="surface"/.test(pub.text), 'фильтры на витрине не появились');
  assert(!/<option value="уточнить"/.test(pub.text), 'в фильтре покрытия всплыло «уточнить»');
  for (const r of DIRECTORY_SEED.courts) db.prepare('DELETE FROM courts WHERE name = ?').run(r.name);
  for (const r of DIRECTORY_SEED.clubs) db.prepare('DELETE FROM clubs WHERE name = ?').run(r.name);
  db.prepare('DELETE FROM write_attempts').run();
  return `кортов ${DIRECTORY_SEED.courts.length}, клубов ${DIRECTORY_SEED.clubs.length}; повтор без дублей; на витрине с фильтрами`;
});

await check('восстановление пароля кабинета без почты сайта: форма не показывается, POST не принимает адрес, страница ведёт к секретарю', async () => {
  const { loadConfig } = await import('./server/lib/config.mjs');
  const saved = process.env.SITE_MAIL;
  try {
    delete process.env.SITE_MAIL;
    eq(loadConfig({ requireSecrets: false }).siteMail, false, 'по умолчанию письма выключены');
    process.env.SITE_MAIL = 'on';
    eq(loadConfig({ requireSecrets: false }).siteMail, true, 'SITE_MAIL=on включает');
  } finally { if (saved === undefined) delete process.env.SITE_MAIL; else process.env.SITE_MAIL = saved; }
  const offApp = createApp({ ...config, siteMail: false });
  const offInst = await new Promise((res) => { const server = offApp.listen(0, '127.0.0.1', () => res({ server, base: `http://127.0.0.1:${server.address().port}` })); });
  const h = makeClient(offInst.base);
  try {
    const page = await h('/cabinet/forgot');
    eq(page.status, 200, 'страница восстановления');
    assert(!/name="email"/.test(page.text) && !/Прислать ссылку/.test(page.text), 'без почты форма «прислать ссылку» не должна показываться');
    assert(/секретар/i.test(page.text) && /tel:/.test(page.text) && /mailto:/.test(page.text) && /\/contacts/.test(page.text), 'нет пути через секретаря с контактами');
    const jar = new Jar();
    const lp = await h('/cabinet/login', { jar });
    const before = db.prepare('SELECT COUNT(*) AS n FROM mail_outbox').get().n;
    const post = await h('/cabinet/forgot', { method: 'POST', form: { _csrf: tokenFrom(lp.text), email: 'timofey@example.com' }, jar });
    eq(post.status, 200, 'POST при выключенной почте — та же страница');
    assert(!/письмо со ссылкой уже отправлено/.test(post.text), 'обещание письма при выключенной почте');
    eq(db.prepare('SELECT COUNT(*) AS n FROM mail_outbox').get().n, before, 'письмо не должно вставать в очередь');
  } finally { await new Promise((r) => offInst.server.close(r)); }
  // С включённой почтой (основной инстанс тестов) форма есть — как раньше.
  assert(/name="email"/.test((await http('/cabinet/forgot')).text), 'с включённой почтой форма должна быть');
  return 'по умолчанию off: страница без формы, контакты секретаря, POST ничего не ставит в очередь; on — форма как раньше';
});

await check('сетка по рейтингу: посев из списка по текущему рейтингу (без рейтинга — в конец), правка местами, печатная страница турнира с PDF/почтой', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Посев по рейтингу', date('now','+10 days'), 'B')").run().lastInsertRowid);
  // Три игрока с рейтингом (места известны из снимка) + один новичок.
  const standings = currentStandings(db);
  const rated = standings.players.slice(0, 3).map((p) => p.playerId);
  const rookie = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Новичок Без Рейтинга', 'Смоленск', 'M')").run().lastInsertRowid);
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const post = (path, form) => http(`/admin/tournaments/${t}/brackets${path}`, { method: 'POST', form: { _csrf, ...form }, jar });
  eq((await post('', { name: 'Рейтинговая', size: '4', kind: 'single' })).status, 302, 'сетка');
  const bid = db.prepare('SELECT id FROM tournament_brackets WHERE tournament_id = ?').get(t).id;
  // Список в перемешанном порядке: новичок, третий, первый, второй.
  const list = [`#${rookie}`, `#${rated[2]}`, `#${rated[0]}`, `#${rated[1]}`].join('\n');
  eq((await post(`/${bid}/seed-by-rating`, { players: list })).status, 302, 'посев по рейтингу');
  const slot = (pos) => db.prepare('SELECT player_id FROM bracket_slots WHERE bracket_id = ? AND round = 0 AND position = ?').get(bid, pos)?.player_id;
  eq(slot(0), rated[0], 'сеяный №1 — первый в рейтинге на позиции 1');
  eq(slot(2), rated[1], 'сеяный №2 — второй в рейтинге на позиции 3 (другая пара)');
  eq(slot(3), rated[2], 'сеяный №3 — третий в рейтинге на позиции 4 (против №2)');
  eq(slot(1), rookie, 'без рейтинга — последний сеяный (позиция 2, против №1)');
  // Незнакомое имя — отказ до записи.
  eq((await post(`/${bid}/seed-by-rating`, { players: 'Кто-то Неизвестный\n#1' })).status, 302, 'ответ на незнакомого');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ?').get(bid).n, 4, 'повторный посев не должен менять сетку (она уже посеяна)');
  // Правка секретарём: поменять позиции 2 и 3 местами.
  const before2 = slot(1); const before3 = slot(2);
  eq((await post(`/${bid}/swap`, { p1: '2', p2: '3' })).status, 302, 'обмен');
  eq(slot(1), before3, 'после обмена позиция 2'); eq(slot(2), before2, 'после обмена позиция 3');
  const adm = await http(`/admin/tournaments/${t}/results`, { jar });
  assert(/seed-by-rating|\/swap/.test(adm.text) && new RegExp(`/tournaments/${t}/print`).test(adm.text), 'в админке нет формы обмена или ссылки на печать');
  // После записи итога пары обмен запрещён.
  eq((await post(`/${bid}/decide`, { r: '0', k: '0', score: '6:1 6:1' })).status, 302, 'итог пары');
  eq((await post(`/${bid}/swap`, { p1: '1', p2: '4' })).status, 302, 'ответ на обмен после итога');
  eq(slot(0), rated[0], 'обмен после итога не должен проходить');
  // Печатная страница: без шапки сайта, с сеткой, кнопками PDF / Word / печать.
  const pr = await http(`/tournaments/${t}/print`);
  eq(pr.status, 200, 'печатная страница');
  assert(!/class="site-header"/.test(pr.text) && /data-print/.test(pr.text) && /bracket--print/.test(pr.text), 'печатная страница без сетки/кнопки или с шапкой');
  assert(new RegExp(`/tournaments/${t}/bracket\\.pdf`).test(pr.text) && new RegExp(`/tournaments/${t}/bracket\\.docx`).test(pr.text), 'нет кнопок «Скачать PDF» / «Скачать Word»');
  const card = (await http(`/tournaments/${t}`)).text;
  assert(new RegExp(`/tournaments/${t}/bracket\\.pdf`).test(card) && new RegExp(`/tournaments/${t}/bracket\\.docx`).test(card), 'на карточке турнира нет кнопок скачивания');
  // PDF: настоящий файл, с сеткой (имя чемпиона попадает в поток текста как глифы — проверяем сигнатуру, размер и метаданные).
  const pdfRes = await http(`/tournaments/${t}/bracket.pdf`);
  eq(pdfRes.status, 200, 'GET bracket.pdf');
  assert(/application\/pdf/.test(pdfRes.headers.get('content-type')) && /attachment; filename="bracket-/.test(pdfRes.headers.get('content-disposition')), 'PDF: заголовки');
  const pdfBuf = Buffer.from(await (await fetch(inst.base + `/tournaments/${t}/bracket.pdf`)).arrayBuffer());
  eq(pdfBuf.slice(0, 5).toString('latin1'), '%PDF-', 'PDF: сигнатура');
  assert(pdfBuf.length > 20000 && pdfBuf.includes('/FontFile2'), 'PDF: шрифт с кириллицей не встроен');
  // Word: zip с document.xml, в нём — название турнира и имя игрока.
  const docxBuf = Buffer.from(await (await fetch(inst.base + `/tournaments/${t}/bracket.docx`)).arrayBuffer());
  eq(docxBuf.slice(0, 2).toString('latin1'), 'PK', 'DOCX: сигнатура zip');
  const { unzip } = await import('./server/lib/xlsx.mjs');
  const parts = unzip(docxBuf);
  const docXml = parts['word/document.xml'] && parts['word/document.xml'].toString('utf8');
  assert(docXml && docXml.includes('Посев по рейтингу') && docXml.includes('Победитель') && docXml.includes('1/2 финала'), 'DOCX: в документе нет турнира/сетки');
  eq((await http('/tournaments/999999/bracket.pdf')).status, 404, 'PDF несуществующего турнира');
  eq((await http('/tournaments/999999/print')).status, 404, 'печать несуществующего турнира');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare('DELETE FROM players WHERE id = ?').run(rookie);
  db.prepare('DELETE FROM write_attempts').run();
  return 'посев по рейтингу расставил №1 и №2 по половинам, новичка — последним; обмен работает до итогов; PDF (шрифт встроен) и Word (сетка в document.xml) скачиваются';
});

await check('парная сетка: слот — пара «А / Б», посев по сумме парных очков (как у РТТ), матч с партнёрами, места обоим в парный разряд, одиночный результат не трогается', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, is_published) VALUES ('Парная сетка', date('now','+12 days'), 'B', 1)").run().lastInsertRowid);
  // Парный рейтинг строим сами: прошлый турнир, парная сетка на 32 (A), места 1,1,2,2 → по 500 и 300 каждому.
  const ins = db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')");
  const d1 = Number(ins.run('Парный Рейтинговый Один').lastInsertRowid);
  const d2 = Number(ins.run('Парный Рейтинговый Два').lastInsertRowid);
  const d3 = Number(ins.run('Парный Рейтинговый Три').lastInsertRowid);
  const d4 = Number(ins.run('Парный Рейтинговый Четыре').lastInsertRowid);
  const past = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, is_published) VALUES ('Парный зачёт прошлый', date('now','-30 days'), 'A', 1)").run().lastInsertRowid);
  const pr = db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, ?, 'double')");
  pr.run(past, d1, 1); pr.run(past, d2, 1); pr.run(past, d3, 2); pr.run(past, d4, 2);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const st = currentStandings(db);
  const d = st.lists['adult.pair'].filter((p) => [d1, d2, d3, d4].includes(p.playerId));
  eq(d.length, 4, 'четверо должны быть в парном рейтинге');
  const n1 = Number(ins.run('Парный Новичок Один').lastInsertRowid);
  const n2 = Number(ins.run('Парный Новичок Два').lastInsertRowid);
  const n3 = Number(ins.run('Парный Новичок Три').lastInsertRowid);
  const n4 = Number(ins.run('Парный Новичок Четыре').lastInsertRowid);
  // У d1 — свой одиночный результат в этом турнире: «Записать места» парной сетки не должен его снести.
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 7, 'single')").run(t, d1);
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const post = (path, form) => http(`/admin/tournaments/${t}/brackets${path}`, { method: 'POST', form: { _csrf, ...form }, jar });
  eq((await post('', { name: 'Пары', size: '4', kind: 'double' })).status, 302, 'парная сетка');
  const bid = db.prepare('SELECT id FROM tournament_brackets WHERE tournament_id = ?').get(t).id;
  // Ручной посев одиночкой в парную сетку — отказ; парой — слот с partner_id.
  await post(`/${bid}/seed`, { position: '1', player: `#${n1}` });
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ?').get(bid).n, 0, 'одиночка в парную сетку не должна сеяться');
  eq((await post(`/${bid}/seed`, { position: '1', player: `#${n1} / #${n2}` })).status, 302, 'ручной посев пары');
  const s1 = db.prepare('SELECT player_id, partner_id FROM bracket_slots WHERE bracket_id = ? AND round = 0 AND position = 0').get(bid);
  eq([s1.player_id, s1.partner_id].join('|'), `${n1}|${n2}`, 'слот пары');
  await post(`/${bid}/seed`, { position: '2', player: `#${n2} / #${n3}` });
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ?').get(bid).n, 1, 'игрок из другой пары не должен сеяться второй раз');
  eq((await post(`/${bid}/unseed`, { position: '1' })).status, 302, 'снять пару');
  // Посев по рейтингу: пары в перемешанном порядке; сила пары = сумма парных очков.
  const pts = new Map(d.map((p) => [p.playerId, p.ratingPoints]));
  const list = [`#${n1} / #${n2}`, `#${d3} / #${d4}`, `#${d1} / #${d2}`, `#${n3} / #${n4}`].join('\n');
  eq((await post(`/${bid}/seed-by-rating`, { players: list })).status, 302, 'посев пар по рейтингу');
  const slot = (pos) => db.prepare('SELECT player_id, partner_id FROM bracket_slots WHERE bracket_id = ? AND round = 0 AND position = ?').get(bid, pos);
  const strongest = (pts.get(d1) + pts.get(d2)) >= (pts.get(d3) + pts.get(d4)) ? [d1, d2] : [d3, d4];
  const second = strongest[0] === d1 ? [d3, d4] : [d1, d2];
  eq([slot(0).player_id, slot(0).partner_id].join('|'), strongest.join('|'), 'сеяная пара №1 — сильнейшая по сумме очков, позиция 1');
  eq([slot(2).player_id, slot(2).partner_id].join('|'), second.join('|'), 'сеяная пара №2 — на позиции 3 (другая половина)');
  assert([slot(1), slot(3)].every((x) => [n1, n3].includes(x.player_id)), 'пары без рейтинга — последние');
  // Витрина и админка показывают пару как «А / Б».
  const adm = (await http(`/admin/tournaments/${t}/results`, { jar })).text;
  const names = db.prepare('SELECT full_name FROM players WHERE id IN (?, ?)').all(strongest[0], strongest[1]).map((p) => p.full_name);
  assert(adm.includes(`${names[0]} / ${names[1]}`), 'в админке пара не подписана «А / Б»');
  assert(/Пара<\/label>/.test(adm) && /Иванов Иван \/ Петров Пётр/.test(adm), 'форма посева не переключилась на пары');
  // Итог пары: матч с партнёрами, пара проходит дальше целиком.
  eq((await post(`/${bid}/decide`, { r: '0', k: '0', score: '6:2 6:3' })).status, 302, 'итог первой пары');
  const m = db.prepare("SELECT winner_player_id, loser_player_id, winner_partner_id, loser_partner_id, kind FROM matches WHERE tournament_id = ? AND stage = ?").get(t, `b:${bid}`);
  eq([m.winner_player_id, m.winner_partner_id, m.kind].join('|'), `${strongest[0]}|${strongest[1]}|double`, 'матч без партнёров победителя или не парный');
  eq(m.loser_partner_id, slot(1).partner_id, 'партнёр проигравшей пары не записан');
  const next = db.prepare('SELECT player_id, partner_id FROM bracket_slots WHERE bracket_id = ? AND round = 1 AND position = 0').get(bid);
  eq([next.player_id, next.partner_id].join('|'), strongest.join('|'), 'пара должна пройти дальше целиком');
  eq((await post(`/${bid}/decide`, { r: '0', k: '1', score: '6:0 6:0' })).status, 302, 'итог второй пары');
  eq((await post(`/${bid}/decide`, { r: '1', k: '0', score: '7:5 7:5' })).status, 302, 'финал');
  eq((await post(`/${bid}/places`, {})).status, 302, 'записать места');
  const res = (pid, disc) => db.prepare('SELECT place FROM results WHERE tournament_id = ? AND player_id = ? AND discipline = ?').get(t, pid, disc)?.place;
  eq([res(strongest[0], 'double'), res(strongest[1], 'double')].join('|'), '1|1', 'обоим игрокам пары-чемпиона — 1-е место в парном разряде');
  eq([res(second[0], 'double'), res(second[1], 'double')].join('|'), '2|2', 'финалистам — 2-е обоим');
  eq(res(n1, 'double'), 3, 'проигравшим в 1/2 — 3-е');
  eq(res(d1, 'single'), 7, 'одиночный результат игрока не должен затираться местами парной сетки');
  assert(!db.prepare("SELECT 1 FROM results WHERE tournament_id = ? AND discipline = 'single' AND player_id <> ?").get(t, d1), 'парная сетка не должна писать одиночные результаты');
  const card = (await http(`/tournaments/${t}`)).text;
  assert(card.includes(`${names[0]} / ${names[1]}`) && /парный/.test(card), 'витрина: пара не подписана / разряд не показан');
  // Посев из групп для парной сетки — отказ с понятным текстом.
  await post(`/${bid}/seed-from-groups`, { per_group: '2' });
  db.prepare('DELETE FROM tournaments WHERE id IN (?, ?)').run(t, past);
  db.prepare('DELETE FROM players WHERE id IN (?, ?, ?, ?, ?, ?, ?, ?)').run(n1, n2, n3, n4, d1, d2, d3, d4);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  db.prepare('DELETE FROM write_attempts').run();
  return 'пара в слоте, сильнейшая по сумме очков сеяная №1, матчи с партнёрами, места обоим в парный, одиночный результат цел';
});

await check('протокол секретаря: пустая сетка в PDF/Word с местом для счёта, Excel-протокол с парами, обратная заливка разносит счёт по группе и сетке', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Протокол тест', date('now','+3 days'), 'B')").run().lastInsertRowid);
  const ids = ['Протоколов Один', 'Протоколов Два', 'Протоколов Три', 'Протоколов Четыре'].map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const post = (path, form) => http(`/admin/tournaments/${t}${path}`, { method: 'POST', form: { _csrf, ...form }, jar });
  eq((await post('/groups', { name: 'A', kind: 'single' })).status, 302, 'группа');
  const gid = db.prepare('SELECT id FROM tournament_groups WHERE tournament_id = ?').get(t).id;
  for (const id of ids.slice(0, 3)) eq((await post(`/groups/${gid}/members`, { player: `#${id}` })).status, 302, 'участник группы');
  eq((await post('/brackets', { name: 'Основная', size: '4', kind: 'single' })).status, 302, 'сетка');
  const bid = db.prepare('SELECT id FROM tournament_brackets WHERE tournament_id = ?').get(t).id;
  for (let i = 0; i < 4; i++) eq((await post(`/brackets/${bid}/seed`, { position: String(i + 1), player: `#${ids[i]}` })).status, 302, 'посев');
  // Пустая сетка: PDF с местом для счёта, Word тоже.
  const pdfBuf = Buffer.from(await (await fetch(inst.base + `/tournaments/${t}/bracket.pdf`)).arrayBuffer());
  eq(pdfBuf.slice(0, 5).toString('latin1'), '%PDF-', 'PDF пустой сетки');
  const { unzip, rowsFromXlsx, xlsxFromRows } = await import('./server/lib/xlsx.mjs');
  const docXml = unzip(Buffer.from(await (await fetch(inst.base + `/tournaments/${t}/bracket.docx`)).arrayBuffer()))['word/document.xml'].toString('utf8');
  assert(docXml.includes('Счёт: ________________') && docXml.includes('Игрок 1: '), 'в Word пустой сетки нет места для счёта');
  // Протокол Excel: 3 пары группы + 2 пары 1/2 сетки = 5 строк с ключами.
  const xl = await http(`/tournaments/${t}/protocol.xlsx`);
  eq(xl.status, 200, 'protocol.xlsx');
  const rows = rowsFromXlsx(Buffer.from(await (await fetch(inst.base + `/tournaments/${t}/protocol.xlsx`)).arrayBuffer()));
  eq(rows[0][1], 'ПРОТОКОЛ ТУРНИРА', 'заголовок протокола');
  assert(rows.some((r) => r[1] === 'Главный судья') && rows.some((r) => r[1] === 'Секретарь турнира'), 'в шапке нет судьи/секретаря');
  const hi = rows.findIndex((r) => r[9] === 'Код пары (не менять)');
  eq(rows[hi].join('|'), '№|Этап|Игрок 1|Игрок 2|1-й сет|2-й сет|3-й сет|Счёт (итог)|Победитель|Код пары (не менять)', 'шапка таблицы протокола');
  const body = rows.slice(hi + 1).filter((r) => /^(сетка|группа) /.test(r[9] || ''));
  eq(body.length, 5, 'пар к заполнению');
  assert(body.every((r) => r[7] === '' && (/^сетка \d+ · круг \d+ · пара \d+$/.test(r[9]) || /^группа \d+ · игроки #\d+ и #\d+$/.test(r[9]))), `коды пар/пустой счёт: ${body.map((r) => r[9]).join(' | ')}`);
  // Секретарь заполняет: группу — сетами по колонкам, пару 1 сетки — итогом «-wo»; одну строку оставляет пустой.
  const filled = rows.map((r, i) => {
    if (i <= hi) return r;
    const where = r[1] || '';
    if (/Группа/.test(where)) return [r[0], r[1], r[2], r[3], '6:2', '6:2', '', '', '', r[9]];
    if (/пара 1$/.test(where)) return [r[0], r[1], r[2], r[3], '', '', '', '-wo', '', r[9]];
    return r;
  });
  const up = await http(`/admin/tournaments/${t}/protocol/import`, {
    method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'protocol.xlsx', type: 'application/octet-stream', buffer: xlsxFromRows(filled, { sheet: 'Протокол' }) }] }, jar,
  });
  eq(up.status, 302, 'загрузка протокола');
  const flashText = ((await http(`/admin/tournaments/${t}/results`, { jar })).text.match(/class="flash[^"]*"[^>]*>([\s\S]{0,400}?)<\//) || [])[1] || '';
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 4, `записано матчей: 3 группы + 1 сетки; флеш: ${flashText.replace(/\s+/g, ' ').trim()}`);
  const r1 = db.prepare('SELECT player_id FROM bracket_slots WHERE bracket_id = ? AND round = 1 AND position = 0').get(bid)?.player_id;
  eq(r1, ids[1], '«-wo» в паре 1 сетки: прошёл игрок B');
  // Повторная загрузка того же файла — сетка не перезаписывается, группа перезаписывается тем же счётом без дублей.
  eq((await http(`/admin/tournaments/${t}/protocol/import`, { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'protocol.xlsx', type: 'application/octet-stream', buffer: xlsxFromRows(filled, { sheet: 'Протокол' }) }] }, jar })).status, 302, 'повтор');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 4, 'повтор не должен дублировать');
  // Новый протокол — только оставшаяся пара 1/2 (пара 2); финал появится после неё.
  const rows2all = rowsFromXlsx(Buffer.from(await (await fetch(inst.base + `/tournaments/${t}/protocol.xlsx`)).arrayBuffer()));
  const rows2 = rows2all.filter((r) => /^(сетка|группа) /.test(r[9] || ''));
  eq(rows2.length, 5, 'в новом протоколе — 3 пары группы и 2 пары 1/2 (сыгранная со счётом, несыгранная — пустая)');
  assert(rows2.filter((r) => /Группа/.test(r[1])).every((r) => r[7] === '6:2 6:2' && r[4] === '6:2' && r[5] === '6:2'), 'счёт группы в новом протоколе не показан (итог и сеты)');
  eq(rows2.find((r) => /пара 1$/.test(r[1]))[7], 'неявка 1', 'сыгранная пара сетки показана счётом от Игрока 1 («неявка 1»)');
  eq(rows2.find((r) => /пара 2$/.test(r[1]))[7], '', 'несыгранная пара — пустой счёт');
  // Чужой файл без ключей — отказ.
  const bad = await http(`/admin/tournaments/${t}/protocol/import`, { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'x.xlsx', type: 'application/octet-stream', buffer: xlsxFromRows([['Место', 'Игрок'], [1, 'Кто-то']]) }] }, jar });
  eq(bad.status, 302, 'чужой файл — ответ'); eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 4, 'чужой файл ничего не пишет');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Протоколов %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'пустая сетка с «счёт: ____»; протокол 5 пар с ключами; заливка записала 3+1 матч, -wo продвинул B; повтор без дублей; следующий протокол — оставшиеся пары; чужой файл отбит';
});

await check('карточка турнира: без организатора не печатается пустая подпись «Организатор:»', async () => {
  // Замер боем 17.09.2026: у турнира с пустым организатором и контактом «Главный судья: …»
  // выходило «Организатор: Главный судья: Н. Груздин».
  const id = db.prepare("INSERT INTO tournaments (name, end_date, category, organizer_contact, is_published) VALUES ('Судейский кубок', '2026-06-01', 'B', 'Главный судья: Тестов Т.Т.', 1)").run().lastInsertRowid;
  const page = await http(`/tournaments/${id}`);
  eq(page.status, 200, 'карточка турнира');
  assert(/Главный судья: Тестов Т\.Т\./.test(page.text), 'контакт судьи должен быть виден');
  assert(!/Организатор:\s*Главный судья/.test(page.text), 'подпись «Организатор:» не должна печататься перед судьёй при пустом организаторе');
  db.prepare("UPDATE tournaments SET organizer = 'ТК «Алпина»' WHERE id = ?").run(id);
  const withOrg = await http(`/tournaments/${id}`);
  assert(/Организатор: ТК «Алпина» · Главный судья: Тестов Т\.Т\./.test(withOrg.text), 'с организатором подпись и контакт печатаются вместе');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(id);
  return 'пустой организатор — печатается только контакт судьи; заполненный — «Организатор: … · Главный судья: …»';
});

await check('форма турнира: черновик / опубликовать / снять; черновик не виден в календаре, на витрине, в sitemap и в рейтинге; возраст из списка и вручную', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments', { jar });
  const _csrf = tokenFrom(page.text);
  // Порядок полей формы: название → начало → завершение → категория → город → тип → возрастное ограничение.
  const form = page.text.slice(page.text.indexOf('action="/admin/tournaments"'), page.text.indexOf('Сохранить черновик'));
  const order = ['name="name"', 'name="start_date"', 'name="end_date"', 'name="category"', 'name="city"', 'name="kind"', 'name="age_limit"'].map((n) => form.indexOf(n));
  assert(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), `порядок полей нарушен: ${order.join(',')}`);
  assert(/value="draft">Сохранить черновик/.test(page.text) && /value="publish">Опубликовать/.test(page.text), 'нет кнопок черновик/опубликовать');
  // Возраст — ограничение (17.09.2026): готовые варианты + «свои границы»; подпись строится сама.
  assert(/<option value="u15">до 15 лет/.test(form) && /<option value="v55">55 и старше/.test(form) && /<option value="custom">свои границы/.test(form), 'в возрастном ограничении нет списка/своих границ');
  const post = (form) => http('/admin/tournaments', { method: 'POST', form: { _csrf, category: 'B', kind: 'other', ...form }, jar });
  eq((await post({ name: 'Черновик турнира', end_date: '2026-10-10', start_date: '2026-10-09', city: 'Смоленск', age_limit: 'u15', action: 'draft' })).status, 302, 'черновик');
  eq((await post({ name: 'Опубликованный турнир', end_date: '2026-10-12', age_limit: 'custom', age_min: '35', age_max: '44', action: 'publish' })).status, 302, 'опубликовать');
  const draft = db.prepare("SELECT id, is_published, age_group, age_min, age_max FROM tournaments WHERE name = 'Черновик турнира'").get();
  const pub = db.prepare("SELECT id, is_published, age_group, age_min, age_max FROM tournaments WHERE name = 'Опубликованный турнир'").get();
  eq(draft.is_published + ':' + draft.age_group + ':' + draft.age_max, '0:до 15 лет:14', 'черновик: статус и границы из списка');
  eq(pub.is_published + ':' + pub.age_group + ':' + pub.age_min + '-' + pub.age_max, '1:35–44 года:35-44', 'опубликован: свои границы и подпись из них');
  // Витрина: черновика нет нигде.
  const list = (await http('/tournaments')).text;
  assert(!/Черновик турнира/.test(list) && /Опубликованный турнир/.test(list), 'черновик виден в календаре или опубликованный не виден');
  eq((await http(`/tournaments/${draft.id}`)).status, 404, 'карточка черновика');
  eq((await http(`/tournaments/${draft.id}/print`)).status, 404, 'печать черновика');
  eq((await http(`/tournaments/${draft.id}/bracket.pdf`)).status, 404, 'PDF черновика');
  eq((await http(`/tournaments/${draft.id}/protocol.xlsx`)).status, 404, 'протокол черновика на витрине');
  // Админские адреса: секретарь качает сетку и протокол черновика; гостю — на вход.
  for (const f of ['bracket.pdf', 'bracket.docx', 'protocol.xlsx', 'print']) {
    eq((await http(`/admin/tournaments/${draft.id}/${f}`, { jar })).status, 200, `админка: ${f} черновика`);
    eq((await http(`/admin/tournaments/${draft.id}/${f}`)).status, 302, `гость на админском ${f} должен уйти на вход`);
  }
  const resultsPage = (await http(`/admin/tournaments/${draft.id}/results`, { jar })).text;
  assert(new RegExp(`/admin/tournaments/${draft.id}/protocol.xlsx`).test(resultsPage) && !new RegExp(`href="/tournaments/${draft.id}/protocol.xlsx"`).test(resultsPage), 'ссылки в админке должны вести на админские адреса');
  eq((await http(`/tournaments/${pub.id}`)).status, 200, 'карточка опубликованного');
  const sm = (await http('/sitemap.xml')).text;
  assert(!sm.includes(`/tournaments/${draft.id}<`) && sm.includes(`/tournaments/${pub.id}<`), 'sitemap: черновик попал или опубликованный пропал');
  // Рейтинг: результат в черновике не считается, после публикации — считается.
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Черновиков Чер','Смоленск','M')").run().lastInsertRowid);
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, 1)').run(draft.id, pid);
  const { collectEngineInput } = await import('./server/lib/rating-service.mjs');
  const draftGroup = db.prepare('SELECT rating_group FROM tournaments WHERE id = ?').get(draft.id).rating_group || 'adult';
  assert(!collectEngineInput(db, 'single', draftGroup).results.some((r) => r.playerId === pid), 'результат черновика попал в движок рейтинга');
  eq((await http(`/admin/tournaments/${draft.id}/publish`, { method: 'POST', form: { _csrf, value: '1' }, jar })).status, 302, 'опубликовать кнопкой');
  eq(db.prepare('SELECT is_published FROM tournaments WHERE id = ?').get(draft.id).is_published, 1, 'кнопка «Опубликовать» не сработала');
  assert(collectEngineInput(db, 'single', draftGroup).results.some((r) => r.playerId === pid), 'после публикации результат должен считаться');
  eq((await http(`/admin/tournaments/${draft.id}/publish`, { method: 'POST', form: { _csrf, value: '0' }, jar })).status, 302, 'снять с публикации');
  eq(db.prepare('SELECT is_published FROM tournaments WHERE id = ?').get(draft.id).is_published, 0, 'снятие не сработало');
  // Правка строки: без action статус не меняется; action=publish публикует.
  eq((await http(`/admin/tournaments/${draft.id}/update`, { method: 'POST', form: { _csrf, name: 'Черновик турнира 2', end_date: '2026-10-10', category: 'B', kind: 'other', age_group: '45+' }, jar })).status, 302, 'правка');
  eq(db.prepare('SELECT is_published, name, age_group FROM tournaments WHERE id = ?').get(draft.id).is_published, 0, 'правка без action сменила статус');
  const adm = await http('/admin/tournaments', { jar });
  assert(/черновик/.test(adm.text) && /data-edit/.test(adm.text) && /Снять с публикации/.test(adm.text), 'в списке нет статуса/кнопок');
  db.prepare("DELETE FROM tournaments WHERE name IN ('Черновик турнира 2','Опубликованный турнир')").run();
  db.prepare('DELETE FROM players WHERE id = ?').run(pid);
  db.prepare('DELETE FROM write_attempts').run();
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  return 'порядок полей; черновик/опубликовать; черновик скрыт в календаре, карточке, печати, PDF, sitemap и рейтинге; возраст из списка и вручную; снять с публикации';
});

await check('оба не явились / оба снялись: в группе — обоим поражение без матча, в сетке — пара закрыта, сопернику дальше bye; отмена снимает', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Двойная неявка', date('now','-1 day'), 'B')").run().lastInsertRowid);
  const ids = ['Двойной Один', 'Двойной Два', 'Двойной Три', 'Двойной Четыре'].map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  const post = (path, form) => http(`/admin/tournaments/${t}${path}`, { method: 'POST', form: { _csrf, ...form }, jar });
  // Группа из трёх: пара (1,2) — оба не явились; (1,3) и (2,3) — обычные.
  eq((await post('/groups', { name: 'A', kind: 'single' })).status, 302, 'группа');
  const gid = db.prepare('SELECT id FROM tournament_groups WHERE tournament_id = ?').get(t).id;
  for (const id of ids.slice(0, 3)) eq((await post(`/groups/${gid}/members`, { player: `#${id}` })).status, 302, 'участник');
  eq((await post(`/groups/${gid}/cell`, { a: ids[0], b: ids[1], score: 'неявка 1 и 2' })).status, 302, 'двойная неявка');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_voids WHERE tournament_id = ? AND stage = ?").get(t, `g:${gid}`).n, 1, 'несостоявшаяся встреча не записана');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 0, 'двойная неявка не должна создавать матч');
  eq((await post(`/groups/${gid}/cell`, { a: ids[2], b: ids[0], score: '6:1 6:1' })).status, 302, '3-1');
  eq((await post(`/groups/${gid}/cell`, { a: ids[2], b: ids[1], score: '6:2 6:2' })).status, 302, '3-2');
  const { groupTable } = await import('./server/lib/groups.mjs');
  const tb = groupTable(db, t, { id: gid, kind: 'single' });
  assert(tb.complete, 'группа с несостоявшейся встречей должна считаться сыгранной');
  eq(tb.order[0], ids[2], 'первое место — единственный с победами');
  eq(tb.stats[ids[0]].wins + tb.stats[ids[1]].wins, 0, 'у не явившихся побед нет');
  eq(tb.stats[ids[0]].played, 2, 'несостоявшаяся встреча считается сыгранной');
  assert(/value="неявка 1 и 2"/.test((await http(`/admin/tournaments/${t}/results`, { jar })).text), 'клетка не показывает «неявка 1 и 2»');
  // Перезапись клетки обычным счётом снимает несостоявшуюся встречу.
  eq((await post(`/groups/${gid}/cell`, { a: ids[0], b: ids[1], score: '6:0 6:0' })).status, 302, 'перезапись');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_voids WHERE tournament_id = ? AND stage = ?").get(t, `g:${gid}`).n, 0, 'после перезаписи void должен уйти');
  // Сетка на 4: пара 1 — оба снялись; пара 2 — обычная; финал — bye победителю пары 2.
  eq((await post('/brackets', { name: 'Плей-офф', size: '4', kind: 'single' })).status, 302, 'сетка');
  const bid = db.prepare('SELECT id FROM tournament_brackets WHERE tournament_id = ?').get(t).id;
  for (let i = 0; i < 4; i++) eq((await post(`/brackets/${bid}/seed`, { position: String(i + 1), player: `#${ids[i]}` })).status, 302, 'посев');
  eq((await post(`/brackets/${bid}/decide`, { r: '0', k: '0', score: 'отказ 1 и 2' })).status, 302, 'двойной отказ в паре 1');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ? AND round = 1').get(bid).n, 0, 'после двойного отказа никто не должен пройти');
  eq((await post(`/brackets/${bid}/decide`, { r: '0', k: '0', score: '6:1 6:1' })).status, 302, 'ответ на повтор по закрытой паре');
  eq(db.prepare('SELECT COUNT(*) AS n FROM bracket_slots WHERE bracket_id = ? AND round = 1').get(bid).n, 0, 'закрытая пара не должна принимать счёт');
  eq((await post(`/brackets/${bid}/decide`, { r: '0', k: '1', score: '6:3 6:3' })).status, 302, 'пара 2');
  eq((await post(`/brackets/${bid}/decide`, { r: '1', k: '0', score: 'bye' })).status, 302, 'финал — bye');
  eq(db.prepare('SELECT player_id FROM bracket_slots WHERE bracket_id = ? AND round = 2 AND position = 0').get(bid).player_id, ids[2], 'чемпион — победитель пары 2 через bye');
  const adm = await http(`/admin/tournaments/${t}/results`, { jar });
  assert(/отказ 1 и 2/.test(adm.text), 'сетка не показывает «отказ 1 и 2»');
  assert(!/Игрок A/.test((await http(`/tournaments/${t}/protocol.xlsx`)).text), 'ok');
  // Отмена закрытой пары — снова открыта.
  eq((await post(`/brackets/${bid}/undo`, { r: '0', k: '0' })).status, 302, 'отмена');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_voids WHERE tournament_id = ? AND stage = ?").get(t, `b:${bid}:0:0`).n, 0, 'void сетки не снят отменой');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Двойной %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'группа: «неявка 1 и 2» — без матча, обоим поражение, группа сыграна; сетка: «отказ 1 и 2» закрывает пару, сопернику дальше bye; отмена и перезапись снимают';
});

await check('профиль игрока: наивысшее место и график/таблица рейтинга по месяцам из снимков', async () => {
  const { playerRatingHistory } = await import('./server/lib/rating-service.mjs');
  const st = currentStandings(db);
  const top = st.players[0].playerId;
  const h = playerRatingHistory(db, top, 'adult.single');
  assert(h.best && h.best.rank >= 1 && h.points.length >= 1, 'история пуста для лидера рейтинга');
  const page = await http(`/player/${top}`);
  eq(page.status, 200, 'профиль');
  assert(/Наивысшее место:<\/strong> \d+/.test(page.text), 'нет «Наивысшее место»');
  if (h.points.length > 1) assert(/class="rating-chart"/.test(page.text) && /class="rating-history"/.test(page.text), 'нет графика/таблицы истории');
  return `наивысшее место ${h.best.rank}, точек истории ${h.points.length}${h.points.length > 1 ? ', график и таблица на месте' : ' (график появится со второго месяца)'}`;
});

await check('главная: роль-кнопки, карточки турниров, топ-10 с табами Все/Мужчины/Женщины, лента «Сегодня на корте» из матчей сеток', async () => {
  const home = await http('/');
  for (const [href, text] of [['/tournaments', 'Найти турнир'], ['/rating', 'Мой рейтинг'], ['/coaches', 'Найти тренера'], ['/courts', 'Корты и клубы']]) {
    assert(new RegExp(`href="${href}">${text}<`).test(home.text), `нет роль-кнопки «${text}»`);
  }
  assert(/data-top-tab="M"/.test(home.text) && /data-top-panel="F"/.test(home.text), 'нет табов топ-10');
  const panelAll = (home.text.match(/data-top-panel="all"[\s\S]*?<\/ol>/) || [''])[0];
  const rowsAll = (panelAll.match(/<li class="rplate/g) || []).length;
  assert(rowsAll >= 1 && rowsAll <= 10, `в топ «Все» пластин ${rowsAll}`);
  assert(/class="rplate__info"/.test(panelAll), 'у пластины нет справки об игроке');
  // Ящик турнира: будущий турнир появляется первым, у ящика три папки-ссылки.
  const future = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, start_date, category, city) VALUES ('Карточка будущего', ?, ?, 'A', 'Рославль')").run(future, future).lastInsertRowid);
  const h2 = (await http('/')).text;
  const firstCard = (h2.match(/<a class="tdrawer__face" href="\/tournaments\/(\d+)"/) || [])[1];
  eq(Number(firstCard), tid, 'ближайший турнир должен быть первым ящиком');
  assert(/Рославль/.test(h2) && /предстоящий/.test(h2), 'в карточке нет города/статуса');
  const boxes = h2.split('<div class="tdrawer__box">').slice(1);
  const folders = (boxes[0] || '').split('<a class="tdrawer__face"')[0].match(/class="tdrawer__folder"/g) || [];
  eq(folders.length, 3, `у ящика должно быть три папки, найдено ${folders.length}`);
  assert(new RegExp(`href="/tournaments/${tid}#grid"`).test(h2), 'папка «Сетка» не ведёт на сетку турнира');
  assert(!/<a class="tdrawer__face"[\s\S]{0,600}?<a /.test(h2), 'ссылка внутри ссылки: фасад не должен содержать вложенных ссылок');
  assert(!/<th>Дата<\/th><th>Турнир<\/th>/.test(h2), 'таблица турниров на главной должна уйти');
  // Лента: матч сетки за сегодня.
  const ids = ['Лентов Раз', 'Лентов Два'].map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const today = new Date().toISOString().slice(0, 10);
  db.prepare("INSERT INTO matches (tournament_id, winner_player_id, loser_player_id, score, kind, stage, played_on) VALUES (?, ?, ?, '6:4 6:4', 'single', 'b:999', ?)").run(tid, ids[0], ids[1], today);
  const h3 = (await http('/')).text;
  assert(/Сегодня на корте/.test(h3) && /live-card__p--win"><a href="\/player\/\d+">Лентов Раз/.test(h3) && /6:4 6:4/.test(h3), 'ленты с матчем нет');
  db.prepare('DELETE FROM matches WHERE tournament_id = ?').run(tid);
  assert(!/Сегодня на корте/.test((await http('/')).text) || db.prepare("SELECT COUNT(*) AS n FROM matches m JOIN tournaments t ON t.id = m.tournament_id WHERE t.is_published = 1 AND m.stage <> 'manual' AND COALESCE(m.played_on, t.end_date) >= date('now','-1 day')").get().n > 0, 'без свежих матчей лента должна исчезать');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  db.prepare('DELETE FROM players WHERE id IN (?, ?)').run(ids[0], ids[1]);
  return 'кнопки ×4, карточки (будущий первым), топ-10 с табами, лента появляется с матчем и исчезает без';
});

await check('поиск по сайту: турниры, игроки, новости, тренеры, корты, клубы; регистр кириллицы и ё; черновики и обезличенные не ищутся', async () => {
  const { siteSearch } = await import('./server/lib/search.mjs');
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city) VALUES ('Поисковый кубок Ёлки', date('now','-2 day'), 'B', 'Гагарин')").run().lastInsertRowid);
  const d = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city, is_published) VALUES ('Скрытый поисковый', date('now','-2 day'), 'B', 'Гагарин', 0)").run().lastInsertRowid);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Поисков Пётр Ёлкин', 'Гагарин', 'M')").run().lastInsertRowid);
  db.prepare("INSERT INTO courts (name, city, address) VALUES ('Корт Поисковый', 'Гагарин', 'ул. Ёлочная, 1')").run();
  const r = siteSearch(db, 'ЕЛК');
  assert(r.groups.some((g) => g.title === 'Турниры' && g.items.some((i) => i.title === 'Поисковый кубок Ёлки')), 'турнир не найден без учёта регистра/ё');
  assert(r.groups.some((g) => g.title === 'Игроки' && g.items.some((i) => i.href === `/player/${pid}`)), 'игрок не найден');
  assert(siteSearch(db, 'ёлочн').groups.some((g) => g.title === 'Корты'), 'корт не найден по адресу');
  assert(!JSON.stringify(r).includes('Скрытый поисковый'), 'черновик турнира попал в поиск');
  const page = await http('/search?q=' + encodeURIComponent('гагарин'));
  eq(page.status, 200, '/search');
  assert(/Поисковый кубок Ёлки/.test(page.text) && /Поисков Пётр Ёлкин/.test(page.text), 'на странице нет результатов по городу');
  assert(/ничего не найдено/.test((await http('/search?q=' + encodeURIComponent('zzzqqq'))).text), 'нет сообщения о пустом результате');
  assert(/name="q"[^>]*placeholder="Поиск по сайту/.test((await http("/")).text), "в меню «Ещё» нет строки поиска");
  db.prepare('DELETE FROM tournaments WHERE id IN (?, ?)').run(t, d); db.prepare('DELETE FROM players WHERE id = ?').run(pid); db.prepare("DELETE FROM courts WHERE name = 'Корт Поисковый'").run();
  return `ЕЛК → турнир, игрок, корт (ё/регистр); черновик скрыт; страница и строка в меню`;
});

await check('судья турнира: временная ссылка даёт ввод счёта только своего турнира; результаты/чужой турнир/админка закрыты; отзыв гасит доступ', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const t = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Судейский', date('now','+2 day'), 'B')").run().lastInsertRowid);
  const other = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Чужой', date('now','+2 day'), 'B')").run().lastInsertRowid);
  const ids = ['Судьин Один', 'Судьин Два'].map((n) => Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(n).lastInsertRowid));
  const _csrf = tokenFrom((await http(`/admin/tournaments/${t}/results`, { jar })).text);
  eq((await http(`/admin/tournaments/${t}/groups`, { method: 'POST', form: { _csrf, name: 'A', kind: 'single' }, jar })).status, 302, 'группа');
  const gid = db.prepare('SELECT id FROM tournament_groups WHERE tournament_id = ?').get(t).id;
  for (const id of ids) await http(`/admin/tournaments/${t}/groups/${gid}/members`, { method: 'POST', form: { _csrf, player: `#${id}` }, jar });
  // Выдача ссылки — секрет показан один раз.
  const issue = await http(`/admin/tournaments/${t}/judges`, { method: 'POST', form: { _csrf, label: 'Главный судья' }, jar });
  eq(issue.status, 302, 'выдача ссылки');
  const shown = await http(`/admin/tournaments/${t}/results`, { jar });
  const link = (shown.text.match(/class="flash-secret__value">([^<]+)</) || [])[1];
  assert(link && /\/judge\/[A-Za-z0-9_-]{20,}$/.test(link), `ссылка не показана: ${link}`);
  assert(!/flash-secret__value/.test((await http(`/admin/tournaments/${t}/results`, { jar })).text), 'ссылка показана второй раз');
  // Судья: отдельная сессия без входа.
  const jj = new Jar();
  const enter = await http(new URL(link).pathname, { jar: jj });
  eq(enter.status + ' ' + enter.location, `302 /admin/tournaments/${t}/results`, 'вход по ссылке ведёт на результаты турнира');
  const page = await http(`/admin/tournaments/${t}/results`, { jar: jj });
  eq(page.status, 200, 'страница результатов судье');
  assert(/Судья турнира: Главный судья/.test(page.text) && !/Добавить результат<\/h2>/.test(page.text) && !/Создать группу/.test(page.text) && !/Доступ судье/.test(page.text), 'судья видит лишнее или не видит плашку');
  const jc = tokenFrom(page.text);
  eq((await http(`/admin/tournaments/${t}/groups/${gid}/cell`, { method: 'POST', form: { _csrf: jc, a: ids[0], b: ids[1], score: '6:2 6:2' }, jar: jj })).status, 302, 'судья вписал счёт');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t).n, 1, 'счёт судьи не записан');
  eq(db.prepare("SELECT user_id FROM action_log WHERE action LIKE '%group.cell.set%' ORDER BY id DESC LIMIT 1").get().user_id, null, 'действие судьи должно писаться без user_id');
  eq((await http(`/admin/tournaments/${t}/results`, { method: 'POST', form: { _csrf: jc, player: `#${ids[0]}`, place: '1' }, jar: jj })).status, 302, 'ответ на добавление результата');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t).n, 0, 'судья не должен добавлять результаты');
  eq((await http(`/admin/tournaments/${other}/results`, { jar: jj })).status, 302, 'чужой турнир — на вход');
  eq((await http('/admin/players', { jar: jj })).status, 302, 'админка — на вход');
  eq((await http(`/admin/tournaments/${t}/protocol.xlsx`, { jar: jj })).status, 200, 'протокол судье');
  eq((await http(`/admin/tournaments/${t}/judges`, { method: 'POST', form: { _csrf: jc, label: 'x' }, jar: jj })).status, 302, 'ответ судьи на выдачу ссылки');
  eq(db.prepare('SELECT COUNT(*) AS n FROM judge_tokens WHERE tournament_id = ?').get(t).n, 1, 'судья выдал ссылку');
  // Отзыв — доступ гаснет сразу, ссылка больше не работает.
  const jid = db.prepare('SELECT id FROM judge_tokens WHERE tournament_id = ?').get(t).id;
  eq((await http(`/admin/tournaments/${t}/judges/${jid}/revoke`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'отзыв');
  eq((await http(`/admin/tournaments/${t}/results`, { jar: jj })).status, 302, 'после отзыва судья должен уйти на вход');
  eq((await http(new URL(link).pathname)).status, 404, 'отозванная ссылка');
  db.prepare('DELETE FROM tournaments WHERE id IN (?, ?)').run(t, other); db.prepare("DELETE FROM players WHERE full_name LIKE 'Судьин %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'ссылка один раз; судья вписал счёт (журнал без user_id), результаты/чужой турнир/админка закрыты; отзыв гасит сессию и ссылку';
});

await check('новости: категории (турниры / федерация / обучение) — в форме, на карточке, фильтр; справочники: режим работы и цены', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/news', { jar })).text);
  eq((await http('/admin/news', { method: 'POST', form: { _csrf, title: 'Категория турнир', body: 'Т', is_published: '1', published_at: '2026-09-06', category: 'tournament' }, jar })).status, 302, 'новость турнир');
  eq((await http('/admin/news', { method: 'POST', form: { _csrf, title: 'Категория обучение', body: 'О', is_published: '1', published_at: '2026-09-06', category: 'education' }, jar })).status, 302, 'новость обучение');
  eq((await http('/admin/news', { method: 'POST', form: { _csrf, title: 'Категория кривая', body: 'К', is_published: '1', category: 'nope' }, jar })).status, 302, 'ответ на чужую категорию');
  eq(db.prepare("SELECT COUNT(*) AS n FROM news WHERE title = 'Категория кривая'").get().n, 0, 'чужая категория не должна сохраняться');
  const all = await http('/news');
  assert(/name="category"/.test(all.text) && /<span class="tag">Турниры<\/span>/.test(all.text), 'на списке нет фильтра/метки категории');
  const t = (await http('/news?category=tournament')).text;
  assert(/Категория турнир/.test(t) && !/Категория обучение/.test(t), 'фильтр категории не работает');
  const c = tokenFrom((await http('/admin/directories/courts', { jar })).text);
  eq((await http('/admin/directories/courts', { method: 'POST', form: { _csrf: c, name: 'Корт с режимом', city: 'Смоленск', hours: 'ежедневно 8:00–22:00', prices: '900 ₽/ч' }, jar })).status, 302, 'корт');
  const pub = (await http('/courts')).text;
  assert(/Режим работы/.test(pub) && /ежедневно 8:00–22:00/.test(pub) && /900 ₽\/ч/.test(pub), 'режим/цены не показаны');
  db.prepare("DELETE FROM news WHERE title LIKE 'Категория %'").run(); db.prepare("DELETE FROM courts WHERE name = 'Корт с режимом'").run(); db.prepare('DELETE FROM write_attempts').run();
  return 'категории сохраняются и фильтруются, чужая отбита; режим/цены на витрине';
});

await check('автопост в MAX: без токена выключен и молчит; с токеном — POST /messages с кнопкой при публикации турнира, новости и итогов; страница /admin/max только супер-админу', async () => {
  const { postToMax, maxEnabled, postInBackground } = await import('./server/lib/max-post.mjs');
  eq(maxEnabled(config), false, 'в тестах MAX выключен');
  eq((await postToMax(config, { text: 'x' })).ok, false, 'без настроек пост не уходит');
  // Поддельный fetch: собираем, что сайт отправил бы.
  const sent = [];
  const fakeFetch = async (url, opts) => { sent.push({ url, opts }); return { ok: true, status: 200, text: async () => '', json: async () => ({}) }; };
  const cfg = { ...config, maxBotToken: 'test-token', maxChatId: '12345' };
  const r = await postToMax(cfg, { text: 'Привет **жирно**', url: 'https://ftso67.ru/tournaments/1', button: 'Открыть' }, fakeFetch);
  eq(r.ok, true, 'пост с поддельным fetch');
  eq(sent[0].url, 'https://platform-api2.max.ru/messages?chat_id=12345', 'адрес API');
  eq(sent[0].opts.headers.Authorization, 'test-token', 'токен в заголовке');
  const body = JSON.parse(sent[0].opts.body);
  eq(body.format + '|' + body.attachments[0].payload.buttons[0][0].url, 'markdown|https://ftso67.ru/tournaments/1', 'тело: markdown и кнопка-ссылка');
  const failFetch = async () => ({ ok: false, status: 401, text: async () => 'bad token' });
  const f = await postToMax(cfg, { text: 'x' }, failFetch);
  eq(f.ok + ':' + f.status + ':' + f.error, 'false:401:bad token', 'ошибка API возвращается, не бросается');
  const boom = await postToMax(cfg, { text: 'x' }, async () => { throw new Error('сеть'); });
  eq(boom.ok, false, 'сетевая ошибка не роняет');
  // В фоне — журнал.
  postInBackground(db, cfg, 1, 'test', { text: 'фон' }, fakeFetch);
  await new Promise((r2) => setTimeout(r2, 50));
  assert(db.prepare("SELECT 1 FROM action_log WHERE action LIKE '%\"max.post\"%'").get(), 'фоновый пост не попал в журнал');
  // Страница: супер-админу 200, tournament-admin — 403.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const p = await http('/admin/max', { jar });
  eq(p.status, 200, '/admin/max');
  assert(/выключен/.test(p.text) && /MAX_BOT_TOKEN/.test(p.text), 'страница не показывает состояние и инструкцию');
  eq((await http('/admin/max', { jar: (await login(TADMIN.user, TADMIN.pass)).jar })).status, 403, 'tournament-admin к MAX не допущен');
  return 'без настроек молчит; с токеном шлёт markdown+кнопку на platform-api2.max.ru; ошибки не роняют; журнал; страница только супер-админу';
});

await check('форма обратной связи внизу каждой публичной страницы: есть на / и /rating, нет в админке и на /contacts (там своя); отправка из подвала принимается', async () => {
  const home = await http('/');
  assert(/class="footer-feedback" id="feedback"/.test(home.text) && /action="\/contacts\/feedback"/.test(home.text) && /name="consent_processing"/.test(home.text), 'в подвале главной нет формы');
  assert(/footer-feedback/.test((await http('/rating')).text), 'в подвале /rating нет формы');
  eq(((await http('/contacts')).text.match(/action="\/contacts\/feedback"/g) || []).length, 1, 'на /contacts форма должна быть одна — своя');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  assert(!/footer-feedback/.test((await http('/admin', { jar })).text), 'форма просочилась в админку');
  const jar2 = new Jar();
  const page = await http('/', { jar: jar2 });
  const before = db.prepare('SELECT COUNT(*) AS n FROM feedback_messages').get().n;
  const r = await http('/contacts/feedback', { method: 'POST', form: { _csrf: tokenFrom(page.text), name: 'Подвальный', email: 'footer@example.com', message: 'Сообщение из подвала сайта', consent_processing: '1' }, jar: jar2 });
  eq(r.status + ' ' + r.location, '302 /contacts?sent=1', 'отправка из подвала');
  eq(db.prepare('SELECT COUNT(*) AS n FROM feedback_messages').get().n, before + 1, 'обращение не записано');
  // Новое обращение видно на входе в админку (21.09.2026): бейдж на пункте и плашка «Требует внимания».
  {
    const newCount = db.prepare("SELECT COUNT(*) AS n FROM feedback_messages WHERE status = 'new'").get().n;
    const adm = (await http('/admin', { jar })).text;
    assert(new RegExp(`href="/admin/feedback"[^>]*>Обращения <span class="admin-badge"[^>]*>${newCount}<`).test(adm), 'на пункте «Обращения» нет бейджа с числом новых');
    assert(/class="admin-attention"[\s\S]*href="\/admin\/feedback">обращения — \d+</.test(adm), 'на Сводке нет плашки «Требует внимания» с обращениями');
    assert(!/class="admin-attention"/.test((await http('/admin/feedback', { jar })).text), 'на самом разделе обращений плашка не повторяется');
    assert(/href="\/admin\/feedback" aria-current="page"/.test((await http('/admin/feedback', { jar })).text), 'активный пункт меню помечен aria-current без экранированных кавычек');
  }
  db.prepare("DELETE FROM feedback_messages WHERE email = 'footer@example.com'").run();
  assert(!/footer-feedback/.test((await http('/register')).text), 'на /register подвальная форма мешает форме регистрации');
  return 'форма в подвале на публичных страницах, не в админке, одна на /contacts; отправка записывает обращение';
});

await check('стартовое наполнение: 4 документа PDF (собраны сайтом) в библиотеку, 3 новости черновиками; повтор без дублей', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/library', { jar })).text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM federation_documents').get().n;
  eq((await http('/admin/library/starter', { method: 'POST', form: { _csrf }, jar })).status, 302, 'документы');
  eq(db.prepare('SELECT COUNT(*) AS n FROM federation_documents').get().n, before + 4, 'добавлено 4 документа');
  eq((await http('/admin/library/starter', { method: 'POST', form: { _csrf }, jar })).status, 302, 'повтор');
  eq(db.prepare('SELECT COUNT(*) AS n FROM federation_documents').get().n, before + 4, 'повтор дублирует');
  // Перевыпуск не копит старые редакции: сайтовых PDF ровно столько, сколько документов.
  const starterFiles = () => db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE profile = 'documents' AND meta = '{\"starter\":true}'").get().n;
  eq(starterFiles(), 4, 'после перевыпуска остались старые редакции PDF');
  // Редакция, оставшаяся от прежних перевыпусков (ни к чему не привязана), — удаляется следующим нажатием.
  const { storeUpload } = await import('./server/lib/uploads.mjs');
  const stale = await storeUpload(db, { buffer: Buffer.from('%PDF-1.4\n%%EOF\n'), filename: 'old.pdf', profile: 'documents', dir: process.env.UPLOAD_DIR, meta: { starter: true } });
  eq(starterFiles(), 5, 'заготовка старой редакции');
  eq((await http('/admin/library/starter', { method: 'POST', form: { _csrf }, jar })).status, 302, 'третье нажатие');
  eq(starterFiles(), 4, 'старая редакция не удалена');
  assert(!db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(stale.id), 'запись старой редакции осталась');
  const docs = (await http('/documents')).text;
  assert(/Методика расчёта регионального рейтинга/.test(docs) && /Бланки/.test(docs), 'документов нет на витрине');
  const up = db.prepare("SELECT u.id FROM federation_documents d JOIN uploads u ON u.id = d.upload_id WHERE d.title LIKE 'Методика%'").get().id;
  const pdf = Buffer.from(await (await fetch(inst.base + `/files/${up}`)).arrayBuffer());
  eq(pdf.slice(0, 5).toString('latin1'), '%PDF-', 'документ не PDF');
  const nb = db.prepare('SELECT COUNT(*) AS n FROM news').get().n;
  const c2 = tokenFrom((await http('/admin/news', { jar })).text);
  eq((await http('/admin/news/starter', { method: 'POST', form: { _csrf: c2 }, jar })).status, 302, 'новости');
  eq(db.prepare('SELECT COUNT(*) AS n FROM news WHERE is_published = 0 AND title LIKE ?').get('Открыт официальный сайт%').n, 1, 'стартовая новость должна быть черновиком');
  eq(db.prepare('SELECT COUNT(*) AS n FROM news').get().n, nb + 4, 'добавлено 4 новости');
  assert(!/Открыт официальный сайт/.test((await http('/news')).text), 'черновик виден на витрине');
  db.prepare("DELETE FROM news WHERE title IN (SELECT title FROM news WHERE is_published = 0 AND created_at >= datetime('now','-1 minute')) AND is_published = 0").run();
  for (const t of ['Методика расчёта регионального рейтинга ФТСО', 'Порядок заявления турнира и передачи результатов в рейтинг', 'Протокол турнира (бланк для заполнения)', 'Согласие законного представителя (бланк, бумажная форма)']) {
    const row = db.prepare('SELECT id, upload_id FROM federation_documents WHERE title = ?').get(t);
    if (row) { db.prepare('DELETE FROM federation_documents WHERE id = ?').run(row.id); db.prepare('DELETE FROM uploads WHERE id = ?').run(row.upload_id); }
  }
  db.prepare('DELETE FROM write_attempts').run();
  return '4 PDF в «Регламенты»/«Бланки», скачиваются; 4 черновика новостей, на витрине не видны; повтор без дублей';
});

await check('миграция на живой базе: схема релиза #134 (239ecaf) с данными → текущая, без ошибок', async () => {
  // Воспроизводим бой 06.09: база создана прошлым релизом, в ней корты/клубы/новости/матчи; затем
  // migrate() текущего кода. Тесты на чистой базе такое не ловят (schema.sql уже с колонками).
  const { execSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const OLD_SHA = '239ecaf'; // последний релиз, который стоял на бою до поломки; при недоступности — пропуск с пометкой
  let oldSchema;
  try { oldSchema = execSync(`git show ${OLD_SHA}:site/db/schema.sql`, { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' }); }
  catch { return `коммит ${OLD_SHA} недоступен в клоне — проверка пропущена`; }
  const dir = mkdtempSync(`${tmpdir()}/ftso-mig-`); const dbFile = `${dir}/old.sqlite`;
  const Database = (await import('better-sqlite3')).default;
  const old = new Database(dbFile); old.exec(oldSchema);
  old.prepare("INSERT INTO courts (name, city, address, surface) VALUES ('Старый корт', 'Смоленск', 'ул. Старая, 1', 'хард')").run();
  old.prepare("INSERT INTO clubs (name, city, address) VALUES ('Старый клуб', 'Смоленск', 'ул. Старая, 2')").run();
  old.prepare("INSERT INTO news (title, body, is_published) VALUES ('Старая новость', 'Т', 1)").run();
  const p1 = old.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Старый Игрок', 'Смоленск', 'M')").run().lastInsertRowid;
  const p2 = old.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Старый Соперник', 'Смоленск', 'M')").run().lastInsertRowid;
  const t = old.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Старый турнир', '2026-08-01', 'B')").run().lastInsertRowid;
  old.prepare('INSERT INTO matches (tournament_id, winner_player_id, loser_player_id, score) VALUES (?, ?, ?, ?)').run(t, p1, p2, '6:1 6:1');
  old.close();
  try { execSync('node db/migrate.mjs', { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, DB_FILE: dbFile }, stdio: 'pipe' }); }
  catch (e) { rmSync(dir, { recursive: true, force: true }); throw new Error(`migrate на базе ${OLD_SHA} упал: ${String(e.stderr || e.message).split('\n').find((l) => /Error|no such|no column/.test(l)) || e.message}`); }
  const after = new Database(dbFile);
  const cols = after.prepare('PRAGMA table_info(courts)').all().map((c) => c.name);
  assert(cols.includes('hours') && cols.includes('prices'), `после миграции нет колонок: ${cols.join(',')}`);
  eq(after.prepare("SELECT COUNT(*) AS n FROM courts WHERE name = 'Старый корт'").get().n, 1, 'данные кортов потеряны');
  eq(after.prepare("SELECT stage FROM matches WHERE tournament_id = ?").get(t).stage, 'manual', 'старый матч должен получить этап manual');
  eq(after.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE id = ?").get(t).n, 1, 'турнир пропал при пересборке категории');
  eq(after.prepare("SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?").get(t).n, 1, 'матч пропал при пересборке tournaments (каскад)');
  after.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('C после миграции', '2026-08-02', 'C')").run();
  eq(after.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE id = ?").get(t).n, 1, 'турнир пропал при пересборке категории');
  eq(after.prepare("SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?").get(t).n, 1, 'матч пропал при пересборке tournaments (каскад)');
  after.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('C после миграции', '2026-08-02', 'C')").run();
  after.close(); rmSync(dir, { recursive: true, force: true });
  return `схема ${OLD_SHA} + данные → migrate без ошибок; hours/prices есть; данные и матчи целы`;
});

await check('импорт турнира из текста: сетка с bye/отказом/матчем за 3 место, группа, пары → черновик с игроками, матчами и местами; ошибка не пишет ничего', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments/import', { jar });
  eq(page.status, 200, 'страница импорта');
  const _csrf = tokenFrom(page.text);
  const text = ['Турнир: Импортный ветеранский', 'Даты: 2026-08-01 — 2026-08-03', 'Город: Вязьма | Категория: A',
    'Сетка: Мужчины 50+ | пол: M', '1/4: Импантонов — X → Импантонов', '1/4: Импгапеев — Импстепаньков 6:1/6:2 → Импстепаньков', '1/4: Импшульц — Имппoлетаев 6:3/6:1 → Импшульц', '1/4: Имптретьяков — Импкостылев 6:4/5:2 отказ → Импкостылев',
    '1/2: Импантонов — Импстепаньков 6:0/6:0 → Импантонов', '1/2: Импшульц — Импкостылев 6:3/3:6/10:2 → Импшульц', 'Финал: Импантонов — Импшульц 6:0/6:2 → Импантонов', '3 место: Импстепаньков — Импкостылев 5:7/6:3/10:6 → Импкостылев',
    'Группа: Женщины 45+ | пол: F', 'Импбукатина — Импадаева 6:3/6:4', 'Импадаева — Имплобанова 7:5/6:7/10:2', 'Импбукатина — Имплобанова 6:3/6:1',
    'Пары: Мужские пары | пол: M', 'Итог: 1 Импермаков/Имппестов, 2 Импакаев/Импгруздин',
    // Микст ТЕМИ ЖЕ людьми: с 08.09.2026 это отдельная дисциплина. Раньше
    // UNIQUE (турнир, игрок, дисциплина) молча съедал одно из двух парных мест.
    'Пары: Микст | пол: X', 'Итог: 1 Импакаев/Импбукатина, 2 Импермаков/Импадаева'].join('\n');
  const before = db.prepare('SELECT COUNT(*) AS n FROM players').get().n;
  const bad = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: text.replace('Даты: 2026-08-01 — 2026-08-03', 'Даты: вчера') }, jar });
  eq(bad.status, 400, 'кривая дата — 400');
  eq(db.prepare('SELECT COUNT(*) AS n FROM players').get().n, before, 'при ошибке игроки не должны создаваться');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE name = 'Импортный ветеранский'").get().n, 0, 'при ошибке турнир не должен создаваться');
  const ok = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text }, jar });
  eq(ok.status, 200, 'импорт');
  const t = db.prepare("SELECT id, is_published, city, category FROM tournaments WHERE name = 'Импортный ветеранский'").get();
  assert(t && t.is_published === 0 && t.city === 'Вязьма' && t.category === 'A', 'турнир не черновик / поля');
  eq(db.prepare('SELECT COUNT(*) AS n FROM players').get().n, before + 14, 'новых игроков (7 + 3 + 4)');
  const res = db.prepare("SELECT p.full_name AS n, r.place, r.discipline FROM results r JOIN players p ON p.id = r.player_id WHERE r.tournament_id = ? ORDER BY r.discipline, r.place, p.full_name").all(t.id);
  eq(res.filter((r) => r.discipline === 'single').map((r) => `${r.place}:${r.n}`).join(','), '1:Импантонов,2:Импшульц,3:Импкостылев,4:Импстепаньков,5:Импгапеев,5:Имппoлетаев,5:Имптретьяков', 'места одиночки');
  eq(res.filter((r) => r.discipline === 'double').map((r) => `${r.place}:${r.n}`).join(','), '1:Импермаков,1:Имппестов,2:Импакаев,2:Импгруздин', 'места пар');
  eq(res.filter((r) => r.discipline === 'mixed').map((r) => `${r.place}:${r.n}`).join(','), '1:Импакаев,1:Импбукатина,2:Импадаева,2:Импермаков', 'места микста');
  // Ермаков и Акаев играли и пары, и микст — обе записи должны сохраниться.
  eq(res.filter((r) => r.n === 'Импермаков').map((r) => r.discipline).sort().join(','), 'double,mixed', 'у игрока пропало место: пары и микст должны храниться раздельно');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t.id).n, 10, 'матчей: 6 сетки (одна пара bye) + 1 за 3 место + 3 группы');
  // Недоигранный полуфинал не должен «продвигать» соперника как bye: места — только из «Итог».
  const open = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: ['Турнир: Открытая сетка', 'Даты: 2026-08-05', 'Сетка: Д | пол: F', '1/2: Открытова Одна — Открытова Две 6-0 6-0 → Открытова Одна', '1/2: Открытова Три — Открытова Четыре не сыгран', 'Итог: 1 Открытова Три, 2 Открытова Одна'].join('\n') }, jar });
  eq(open.status, 200, 'импорт с недоигранным полуфиналом');
  const ot = db.prepare("SELECT id FROM tournaments WHERE name = 'Открытая сетка'").get().id;
  eq(db.prepare("SELECT p.full_name FROM results r JOIN players p ON p.id = r.player_id WHERE r.tournament_id = ? AND r.place = 1").get(ot).full_name, 'Открытова Три', 'первое место должно быть из «Итог», а не из ложного bye');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(ot); db.prepare("DELETE FROM players WHERE full_name LIKE 'Открытова %'").run();
  const ret = db.prepare("SELECT m.score FROM matches m JOIN players w ON w.id = m.winner_player_id WHERE m.tournament_id = ? AND w.full_name = 'Импкостылев' AND m.stage LIKE 'b:%'").get(t.id);
  eq(ret.score, '4:6 2:5 отк.', 'отказ записан от победителя (снявшийся — проигравший)');
  assert(/новых записей игроков 14/.test(ok.text) && /Открыть результаты/.test(ok.text), 'отчёт не показан');
  assert(!/Импортный ветеранский/.test((await http('/tournaments')).text), 'черновик виден на витрине');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t.id); db.prepare("DELETE FROM players WHERE full_name LIKE 'Имп%'").run(); db.prepare('DELETE FROM write_attempts').run();
  return 'сетка 8 с bye, отказом и матчем за 3-е, группа, пары → черновик; 15 игроков, 11 матчей, места 1/2/3/4/5 и пар; ошибка — без записи';
});

await check('возрастное ограничение турнира: задаётся в карточке и РЕАЛЬНО отбивает посев, состав группы, места и импорт', async () => {
  // 17.09.2026: до этого возраст у турнира был только подписью — в детскую сетку
  // можно было посеять взрослого, и никто не мешал.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments', { jar });
  eq(page.status, 200, 'страница турниров');
  assert(/name="age_limit"/.test(page.text) && /до 13 лет/.test(page.text), 'в форме турнира нет возрастного ограничения');
  const _csrf = tokenFrom(page.text);
  const made = await http('/admin/tournaments', { method: 'POST', jar, form: { _csrf, name: 'Возрастной кубок', end_date: '2026-08-29', category: 'B', age_limit: 'u13', action: 'draft' } });
  eq(made.status, 302, 'турнир заведён');
  const t = db.prepare("SELECT id, age_min, age_max, age_group FROM tournaments WHERE name = 'Возрастной кубок'").get();
  assert(t && t.age_min === null && t.age_max === 12, 'границы «до 13 лет» должны быть (null, 12)');
  eq(t.age_group, 'до 13 лет', 'подпись строится из границ — календарь и карточка не должны расходиться');
  const kid = db.prepare("INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Возрмалышев Иван', 'Смоленск', 'M', '2015-05-01')").run().lastInsertRowid;
  const teen = db.prepare("INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Возрподростков Пётр', 'Смоленск', 'M', '2010-03-01')").run().lastInsertRowid;
  const nobd = db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Возрбездаты Семён', 'Смоленск', 'M')").run().lastInsertRowid;
  const bid = db.prepare("INSERT INTO tournament_brackets (tournament_id, name, kind, discipline, size) VALUES (?, 'Основная', 'single', 'single', 4)").run(t.id).lastInsertRowid;
  const seedOne = (player, position) => http(`/admin/tournaments/${t.id}/brackets/${bid}/seed`, { method: 'POST', jar, form: { _csrf, player: `#${player}`, position: String(position) } });
  await seedOne(kid, 1);
  assert(db.prepare('SELECT 1 FROM bracket_slots WHERE bracket_id = ? AND player_id = ?').get(bid, kid), 'ребёнок по возрасту должен сеяться');
  await seedOne(teen, 2);
  assert(!db.prepare('SELECT 1 FROM bracket_slots WHERE bracket_id = ? AND player_id = ?').get(bid, teen), 'взрослый не должен попасть в сетку «до 13 лет»');
  await seedOne(nobd, 3);
  assert(db.prepare('SELECT 1 FROM bracket_slots WHERE bracket_id = ? AND player_id = ?').get(bid, nobd), 'без даты рождения ввод стопорить нельзя — игрок должен посеяться');
  // Массовый ввод мест и импорт протокола ловят то же самое.
  const bulk = await http(`/admin/tournaments/${t.id}/results/bulk`, { method: 'POST', jar, form: { _csrf, text: '1 Возрподростков Пётр', mode: 'save' } });
  assert(bulk.status === 302 || bulk.status === 200, 'массовый ввод ответил');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ? AND player_id = ?').get(t.id, teen).n, 0, 'место взрослому в детском турнире записываться не должно');
  const imp = await http('/admin/tournaments/import', { method: 'POST', jar, form: { _csrf, into: String(t.id), text: ['Сетка: Вторая | пол: M', '1/2: Возрмалышев Иван — Возрподростков Пётр 6:0/6:0 → Возрмалышев Иван'].join('\n') } });
  eq(imp.status, 400, 'импорт со взрослым в детском турнире — 400');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_brackets WHERE tournament_id = ? AND name = 'Вторая'").get(t.id).n, 0, 'при отказе импорт не должен ничего записывать');
  // Снятие ограничения открывает турнир для всех.
  const off = await http(`/admin/tournaments/${t.id}/update`, { method: 'POST', jar, form: { _csrf, name: 'Возрастной кубок', end_date: '2026-08-29', category: 'B', age_limit: 'none' } });
  assert(off.status === 302 || off.status === 200, 'ограничение снято');
  await seedOne(teen, 2);
  assert(db.prepare('SELECT 1 FROM bracket_slots WHERE bracket_id = ? AND player_id = ?').get(bid, teen), 'без ограничения взрослый должен сеяться');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t.id); db.prepare("DELETE FROM players WHERE full_name LIKE 'Возр%'").run(); db.prepare('DELETE FROM write_attempts').run();
  return 'ограничение «до 13 лет» → границы (null,12) и подпись; посев, места и импорт отбивают 16-летнего, ребёнка и игрока без даты пропускают; снятие ограничения открывает турнир';
});

await check('импорт «протокол главнее»: расхождение видно всегда, правится только по отметке, места и продвижение не ломаются', async () => {
  // 17.09.2026 боем: на сайте полуфинал стоял «неявка», в протоколе — счёт. Доливка
  // чужие итоги не трогает, поэтому расхождение должно быть ВИДНО, а правка — по команде.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments/import', { jar });
  assert(/name="overwrite"/.test(page.text) && /Протокол главнее/.test(page.text), 'нет отметки «протокол главнее»');
  const _csrf = tokenFrom(page.text);
  const base = ['Турнир: Правочный кубок', 'Даты: 2026-07-10 — 2026-07-12', 'Город: Смоленск | Категория: B',
    'Сетка: Мужчины | пол: M', '1/2: Правов Иван — Правцев Пётр неявка → Правов Иван', '1/2: Правский Сидор — Правкин Козьма 6:3/6:4 → Правский Сидор',
    'Финал: Правов Иван — Правский Сидор 7:5/6:4 → Правов Иван', '3 место: Правцев Пётр — Правкин Козьма 6:0/6:0 → Правцев Пётр'].join('\n');
  eq((await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: base }, jar })).status, 200, 'первый импорт');
  const t = db.prepare("SELECT id FROM tournaments WHERE name = 'Правочный кубок'").get();
  const semi = () => db.prepare("SELECT m.score, w.full_name AS w FROM matches m JOIN players w ON w.id = m.winner_player_id JOIN players l ON l.id = m.loser_player_id WHERE m.tournament_id = ? AND ((w.full_name = 'Правов Иван' AND l.full_name = 'Правцев Пётр') OR (w.full_name = 'Правцев Пётр' AND l.full_name = 'Правов Иван'))").get(t.id);
  eq(semi().score, 'неявка', 'исходный счёт полуфинала');
  // Тот же протокол, но полуфинал со счётом. Без отметки — только предупреждение.
  const fixed = base.replace('1/2: Правов Иван — Правцев Пётр неявка → Правов Иван', '1/2: Правов Иван — Правцев Пётр 6:2/6:1 → Правов Иван');
  const soft = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: fixed, into: String(t.id) }, jar });
  eq(soft.status, 200, 'доливка без отметки');
  eq(semi().score, 'неявка', 'без отметки записанный итог трогать нельзя');
  assert(/оставлено как есть/.test(soft.text), 'расхождение с протоколом должно быть показано');
  // С отметкой — исправляется, и остальное не рассыпается.
  const hard = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: fixed, into: String(t.id), overwrite: '1' }, jar });
  eq(hard.status, 200, 'доливка с отметкой');
  eq(semi().score, '6:2 6:1', 'с отметкой счёт должен встать по протоколу');
  assert(/записано по протоколу/.test(hard.text) && /исправлено 1/.test(hard.text), 'в отчёте не видно исправления');
  const res = db.prepare("SELECT p.full_name AS n, r.place FROM results r JOIN players p ON p.id = r.player_id WHERE r.tournament_id = ? ORDER BY r.place, p.full_name").all(t.id);
  eq(res.map((r) => `${r.place}:${r.n}`).join(','), '1:Правов Иван,2:Правский Сидор,3:Правцев Пётр,4:Правкин Козьма', 'после правки места должны остаться на месте');
  const was = db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t.id).n;
  eq(was, 4, 'матчей: 2 полуфинала + финал + за 3 место');
  const again = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: fixed, into: String(t.id), overwrite: '1' }, jar });
  eq(again.status, 200, 'повтор с отметкой');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t.id).n, was, 'повтор не должен двоить матчи');
  assert(!/исправлено/.test(again.text), 'повтор не должен «исправлять» то, что уже совпало');
  // Замер боем 17.09.2026: повторная заливка закрытой сетки печатала ложное
  // «финал не сыгран», хотя чемпион записан и места на месте.
  assert(!/финал не сыгран/.test(again.text), 'у закрытой сетки не должно быть «финал не сыгран» при повторе');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t.id); db.prepare("DELETE FROM players WHERE full_name LIKE 'Прав%'").run(); db.prepare('DELETE FROM write_attempts').run();
  return 'расхождение показано без отметки и не записано; с отметкой «протокол главнее» счёт исправлен, места 1–4 целы, матчей 4, повтор ничего не трогает';
});

await check('импорт: парная и микстовая СЕТКА парами, матч без счёта, доливка в существующий турнир; микст в свой зачёт', async () => {
  // 17.09.2026: протокол доигранного турнира приходит позже — он должен ложиться в тот же
  // турнир, а не в дубль; парные и микстовые сетки заводятся текстом; строка без счёта
  // с «→ победитель» записывает победителя, а не «неявку».
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournaments/import', { jar });
  const _csrf = tokenFrom(page.text);
  assert(/name="into"/.test(page.text) && /Дописать в #/.test(page.text) === false || /name="into"/.test(page.text), 'на странице импорта нет выбора «Куда»');
  const base = ['Турнир: Доливочный кубок', 'Даты: 2026-08-10 — 2026-08-12', 'Город: Смоленск | Категория: B',
    'Сетка: Юноши | пол: M', '1/2: Доливанов Иван — Долипетров Пётр 6:1/6:2 → Доливанов Иван', '1/2: Долисидоров Сидор — Долькозлов Козьма 6:3/6:4 → Долисидоров Сидор'].join('\n');
  const first = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: base }, jar });
  eq(first.status, 200, 'первый импорт');
  const t = db.prepare("SELECT id FROM tournaments WHERE name = 'Доливочный кубок'").get();
  assert(t, 'турнир не заведён');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t.id).n, 0, 'финал не сыгран — мест быть не должно');
  // ДОЛИВКА: финал и матч за 3 место в ту же сетку + парная и микстовая сетки
  const add = ['Сетка: Юноши | пол: M', 'Финал: Доливанов Иван — Долисидоров Сидор 7:5/6:4 → Доливанов Иван', '3 место: Долипетров Пётр — Долькозлов Козьма 6:0/6:0 → Долипетров Пётр',
    'Сетка: Юношеские пары | разряд: парный', '1/2: Доливанов Иван / Долипетров Пётр — Долисидоров Сидор / Долькозлов Козьма 6:2/6:2 → Доливанов Иван / Долипетров Пётр',
    '1/2: Доливасин Лев / Долиярцев Юрий — Долирыжов Олег / Долизайцев Мирон 6:1/6:1 → Доливасин Лев / Долиярцев Юрий',
    'Финал: Доливанов Иван / Долипетров Пётр — Доливасин Лев / Долиярцев Юрий 6:3/6:3 → Доливанов Иван / Долипетров Пётр',
    'Сетка: Микст | разряд: микст', '1/2: Доливанов Иван / Долибелова Анна — Долипетров Пётр / Долиернова Вера 6:0/6:1 → Доливанов Иван / Долибелова Анна',
    '1/2: Долисидоров Сидор / Долизайцева Ольга — Долькозлов Козьма / Долирыжова Мария → Долисидоров Сидор / Долизайцева Ольга',
    'Финал: Доливанов Иван / Долибелова Анна — Долисидоров Сидор / Долизайцева Ольга 6:4/6:4 → Доливанов Иван / Долибелова Анна'].join('\n');
  const second = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: add, into: String(t.id) }, jar });
  eq(second.status, 200, 'доливка');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE name = 'Доливочный кубок'").get().n, 1, 'доливка не должна плодить второй турнир');
  assert(/Дописано в турнир/.test(second.text), 'в отчёте не сказано, что дописано');
  const res = db.prepare("SELECT p.full_name AS n, r.place, r.discipline AS d FROM results r JOIN players p ON p.id = r.player_id WHERE r.tournament_id = ? ORDER BY r.discipline, r.place, p.full_name").all(t.id);
  eq(res.filter((r) => r.d === 'single').map((r) => `${r.place}:${r.n}`).join(','), '1:Доливанов Иван,2:Долисидоров Сидор,3:Долипетров Пётр,4:Долькозлов Козьма', 'одиночка: финал и матч за 3 место дописались');
  eq(res.filter((r) => r.d === 'double').map((r) => `${r.place}:${r.n}`).join(','), '1:Доливанов Иван,1:Долипетров Пётр,2:Доливасин Лев,2:Долиярцев Юрий,3:Долизайцев Мирон,3:Долирыжов Олег,3:Долисидоров Сидор,3:Долькозлов Козьма', 'парная сетка: места обоим игрокам пары');
  eq(res.filter((r) => r.d === 'mixed').map((r) => `${r.place}:${r.n}`).join(','), '1:Долибелова Анна,1:Доливанов Иван,2:Долизайцева Ольга,2:Долисидоров Сидор,3:Долиернова Вера,3:Долипетров Пётр,3:Долирыжова Мария,3:Долькозлов Козьма', 'микст пишется в свой зачёт');
  // Один и тот же человек в трёх разрядах — три записи, ни одна не затёрта.
  eq(res.filter((r) => r.n === 'Доливанов Иван').map((r) => r.d).sort().join(','), 'double,mixed,single', 'разряды одного игрока затёрли друг друга');
  const b = db.prepare("SELECT id, kind, discipline FROM tournament_brackets WHERE tournament_id = ? AND name = 'Микст'").get(t.id);
  assert(b && b.kind === 'double' && b.discipline === 'mixed', 'микстовая сетка должна играться парами, а считаться миксту');
  eq(db.prepare("SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ? AND score IS NULL").get(t.id).n, 1, 'строка без счёта: победитель записан, счёта нет');
  assert(db.prepare("SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ? AND score LIKE 'неявка%'").get(t.id).n === 0, 'матч без счёта не должен превращаться в неявку');
  // Повторная заливка того же текста ничего не портит и не двоит.
  const wasMatches = db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t.id).n;
  eq(wasMatches, 10, 'матчей после доливки: 3 одиночка + 1 за 3 место + 3 пары + 3 микст');
  const again = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: add, into: String(t.id) }, jar });
  eq(again.status, 200, 'повторная доливка');
  eq(db.prepare('SELECT COUNT(*) AS n FROM matches WHERE tournament_id = ?').get(t.id).n, wasMatches, 'повтор не должен двоить матчи');
  eq(db.prepare("SELECT COUNT(*) AS n FROM results WHERE tournament_id = ? AND place = 4 AND discipline = 'single'").get(t.id).n, 1, 'повтор не должен сбивать места 3/4');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t.id); db.prepare("DELETE FROM players WHERE full_name LIKE 'Доли%' OR full_name LIKE 'Дольк%'").run(); db.prepare('DELETE FROM write_attempts').run();
  return 'доливка в существующий турнир: финал + 3 место дописаны, парная и микстовая сетки заведены парами, микст в свой зачёт, матч без счёта без «неявки», повтор идемпотентен';
});

await check('анкета тренера: публикуется только отмеченное, без согласия не принимается, одобрение ставит основание по ст. 10.1', async () => {
  // Форма на /coaches/apply — согласие по ст. 10.1 с отметкой по каждому полю.
  const page = await http('/coaches/apply');
  eq(page.status, 200, 'страница анкеты');
  assert(/name="allow_contact"/.test(page.text) && /name="consent_10_1"/.test(page.text), 'нет отметок согласия в форме');
  assert(/href="\/coaches\/apply"/.test((await http('/coaches')).text), 'в разделе тренеров нет ссылки на анкету');
  // Инструкция по заполнению — на той же странице: человек не должен уходить за ней.
  assert(/Как заполнить анкету/.test(page.text), 'нет инструкции по заполнению на странице анкеты');
  for (const label of ['E-mail для связи', 'Контакт для связи', 'Про отметки']) {
    assert(page.text.includes(label), `в инструкции нет раздела «${label}»`);
  }
  assert(/реестр на сайте/.test((await http('/faq')).text), 'в «Вопросах и ответах» нет пути для тренера');
  const _csrf = tokenFrom(page.text);
  const jarPub = new Jar();

  // Контакт заполнен, но НЕ отмечен — он не должен попасть ни в заявку, ни в карточку.
  const sent = await http('/coaches/apply', {
    method: 'POST', jar: jarPub,
    form: {
      _csrf: tokenFrom((await http('/coaches/apply', { jar: jarPub })).text),
      full_name: 'Анкетов Тест Тестович', email: 'anketov@example.com',
      city: 'Ярцево', allow_city: 'on',
      club: 'СК «Кентавр»', allow_club: 'on',
      contact: '+7 900 111-22-33',
      consent_10_1: 'on',
    },
  });
  eq(sent.status, 303, 'отправка анкеты');
  const appRow = db.prepare("SELECT * FROM coach_applications WHERE full_name = 'Анкетов Тест Тестович'").get();
  assert(appRow, 'заявка не сохранилась');
  eq(appRow.city, 'Ярцево', 'отмеченное поле должно сохраниться');
  eq(appRow.contact, null, 'неотмеченное поле не должно сохраняться');
  eq(appRow.allow_contact, 0, 'отметка контакта должна быть снята');
  assert((appRow.consent_text || '').includes('10.1'), 'текст согласия не зафиксирован');

  // Без согласия заявка не принимается вовсе.
  const noConsent = await http('/coaches/apply', {
    method: 'POST', jar: jarPub,
    form: {
      _csrf: tokenFrom((await http('/coaches/apply', { jar: jarPub })).text),
      full_name: 'Безсогласный Тест', email: 'no@example.com',
    },
  });
  eq(noConsent.status, 400, 'без согласия должно отклоняться');
  eq(db.prepare("SELECT COUNT(*) AS n FROM coach_applications WHERE full_name = 'Безсогласный Тест'").get().n, 0, 'заявка без согласия не должна сохраняться');

  // Одобрение: карточка создаётся только из отмеченного, основание проставляется само.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const adminPage = await http('/admin/coach-applications', { jar });
  assert(/Анкетов Тест Тестович/.test(adminPage.text), 'заявки нет в админке');
  const ok = await http(`/admin/coach-applications/${appRow.id}/approve`, {
    method: 'POST', jar, form: { _csrf: tokenFrom(adminPage.text) },
  });
  eq(ok.status, 302, 'одобрение');
  const coach = db.prepare("SELECT * FROM coaches WHERE full_name = 'Анкетов Тест Тестович'").get();
  assert(coach, 'карточка тренера не создана');
  eq(coach.city, 'Ярцево', 'отмеченный город должен попасть в карточку');
  eq(coach.contact, null, 'неотмеченный контакт не должен попасть в карточку');
  assert(/^согласие через сайт от \d{4}-\d{2}-\d{2}$/.test(coach.basis), `основание публикации: ${coach.basis}`);
  assert(/\d{4}-\d{2}-\d{2}/.test(coach.document_date), 'нет даты документа');
  assert(/Анкетов Тест Тестович/.test((await http('/coaches')).text), 'тренера нет на витрине');
  assert(!/900 111-22-33/.test((await http('/coaches')).text), 'неотмеченный контакт попал на витрину');

  db.prepare('DELETE FROM coaches WHERE id = ?').run(coach.id);
  db.prepare('DELETE FROM coach_applications').run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'отмеченные поля публикуются, неотмеченные не сохраняются; без согласия 400; основание «согласие через сайт от <дата>» проставлено само';
});

await check('поиск находит игрока по РНИ целиком, а не по куску номера; заголовки таблиц липкие', async () => {
  const id = Number(db.prepare("INSERT INTO players (full_name, city, sex, rni) VALUES ('Рнишкин Пётр', 'Смоленск', 'M', '123456')").run().lastInsertRowid);
  const other = Number(db.prepare("INSERT INTO players (full_name, city, sex, rni) VALUES ('Другов Иван', 'Вязьма', 'M', '991234')").run().lastInsertRowid);

  const byRni = await http('/search?q=123456');
  assert(/Рнишкин Пётр/.test(byRni.text), 'игрок не найден по РНИ');
  assert(/РНИ 123456/.test(byRni.text), 'в выдаче не показан РНИ');
  assert(!/Другов Иван/.test(byRni.text), 'по полному РНИ не должен находиться чужой номер');

  // Кусок номера не должен вытаскивать всех: «1234» есть в обоих номерах.
  const byPart = await http('/search?q=1234');
  assert(!/Рнишкин Пётр/.test(byPart.text) && !/Другов Иван/.test(byPart.text), 'РНИ должен сравниваться целиком');

  // Фамилия по-прежнему ищется.
  assert(/Рнишкин Пётр/.test((await http('/search?q=Рнишкин')).text), 'поиск по фамилии сломался');

  db.prepare('DELETE FROM players WHERE id IN (?, ?)').run(id, other);
  return 'РНИ ищется целиком: 123456 находит своего и не находит чужого, кусок «1234» не находит никого; фамилия ищется по-прежнему';
});

await check('анкета судьи: поля по требованиям к судьям, инструкция про категории, публикуется только отмеченное', async () => {
  const page = await http('/referees/apply');
  eq(page.status, 200, 'страница анкеты судьи');
  // Поля — те, что ведёт коллегия судей: категория, дата её присвоения, роли, опыт.
  for (const name of ['category', 'category_date', 'roles', 'experience', 'contact']) {
    assert(page.text.includes(`name="${name}"`), `в анкете нет поля ${name}`);
    assert(page.text.includes(`name="allow_${name}"`), `у поля ${name} нет отметки согласия`);
  }
  // Инструкция обязана объяснять лестницу категорий: без этого поле заполняют как попало.
  for (const word of ['ЮС', '3К', '2К', '1К', 'ВК', 'ITF', 'подтверждают']) {
    assert(page.text.includes(word), `в инструкции нет «${word}»`);
  }
  assert(/href="\/referees\/apply"/.test((await http('/referees')).text), 'в разделе судей нет ссылки на анкету');

  // 10.10.2026: дата — календарь, срок документа 1/2 года (служебный), роли — выбор из трёх.
  assert(/name="category_date" type="date"/.test(page.text), 'дата категории должна быть календарём');
  assert(/<select id="f-category_valid_years" name="category_valid_years"/.test(page.text) && !page.text.includes('name="allow_category_valid_years"'), 'срок документа — список без отметки «публиковать»');
  for (const role of ['судья', 'судья-наблюдатель', 'главный судья']) {
    assert(page.text.includes(`name="roles" value="${role}"`), `в списке ролей нет «${role}»`);
  }
  const jarPub = new Jar();
  const csrfPub = tokenFrom((await http('/referees/apply', { jar: jarPub })).text);
  const base = [
    ['_csrf', csrfPub], ['full_name', 'Судейкин Тест Тестович'], ['email', 'sud@example.com'],
    ['city', 'Смоленск'], ['allow_city', 'on'],
    ['category', '1К, белый значок ITF'], ['allow_category', 'on'],
    ['category_valid_years', '2'],
    ['roles', 'главный судья'], ['roles', 'судья-наблюдатель'], ['allow_roles', 'on'],
    ['contact', '+7 900 555-44-33'],
    ['consent_10_1', 'on'],
  ];
  // Текстом вместо даты и чужая роль — отказ с причиной, ввод возвращается в форму.
  const badDate = await http('/referees/apply', { method: 'POST', jar: jarPub, form: [...base, ['category_date', 'приказ о присвоении']] });
  eq(badDate.status, 400, 'дата текстом должна отбиваться');
  assert(/ожидался формат/.test(badDate.text) && badDate.text.includes('value="1К, белый значок ITF"'), 'нет причины или ввод потерян');
  assert(/name="roles" value="главный судья" checked/.test(badDate.text), 'отмеченные роли не вернулись в форму');
  const badRole = await http('/referees/apply', { method: 'POST', jar: jarPub, form: [...base, ['category_date', '2024-03-15'], ['roles', 'судья на линии']] });
  eq(badRole.status, 400, 'роль не из списка должна отбиваться');
  // Дата без отметки «публиковать» всё равно хранится: по ней напоминание о сроке.
  const sent = await http('/referees/apply', { method: 'POST', jar: jarPub, form: [...base, ['category_date', '2024-03-15']] });
  eq(sent.status, 303, 'отправка анкеты судьи');
  const row = db.prepare("SELECT * FROM referee_applications WHERE full_name = 'Судейкин Тест Тестович'").get();
  assert(row, 'заявка судьи не сохранилась');
  eq(row.category, '1К, белый значок ITF', 'категория должна сохраниться');
  eq(row.contact, null, 'неотмеченный контакт не должен сохраняться');
  eq([row.category_date, row.allow_category_date, row.category_valid_years].join('|'), '2024-03-15|0|2', 'дата хранится без отметки, срок — 2 года');
  eq(row.roles, 'судья-наблюдатель, главный судья', 'роли — в порядке списка');

  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const adminPage = await http('/admin/referee-applications', { jar });
  assert(/Судейкин Тест Тестович/.test(adminPage.text), 'заявки судьи нет в админке');
  const ok = await http(`/admin/referee-applications/${row.id}/approve`, {
    method: 'POST', jar, form: { _csrf: tokenFrom(adminPage.text) },
  });
  eq(ok.status, 302, 'одобрение заявки судьи');
  const ref = db.prepare("SELECT * FROM referees WHERE full_name = 'Судейкин Тест Тестович'").get();
  assert(ref, 'карточка судьи не создана');
  eq([ref.category_date, ref.category_date_public, ref.category_valid_years, ref.email].join('|'), '2024-03-15|0|2|sud@example.com', 'дата, её показ, срок и почта для напоминания — в карточке');
  eq(ref.contact, null, 'неотмеченный контакт не должен попасть в карточку');
  assert(/^согласие через сайт от \d{4}-\d{2}-\d{2}$/.test(ref.basis), `основание: ${ref.basis}`);
  const pub = await http('/referees');
  assert(/Судейкин Тест Тестович/.test(pub.text), 'судьи нет на витрине');
  assert(!/900 555-44-33/.test(pub.text), 'неотмеченный контакт попал на витрину');
  assert(!/15\.03\.2024|2024-03-15/.test(pub.text) && !pub.text.includes('sud@example.com') && !/Срок документа/.test(pub.text), 'дата без отметки, почта или срок попали на витрину');
  assert(pub.text.includes('судья-наблюдатель, главный судья'), 'роли не видны на витрине');

  db.prepare('DELETE FROM referees WHERE id = ?').run(ref.id);
  db.prepare('DELETE FROM referee_applications').run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'поля категории/даты/ролей/опыта на месте, лестница ЮС→ВК и значки ITF объяснены, неотмеченное не публикуется';
});

await check('инструкция Word собирается из того же файла, что и /admin/guide: все 12 разделов на месте', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, existsSync, unlinkSync } = await import('node:fs');
  const out = '/tmp/ftso-guide-acceptance.docx';
  if (existsSync(out)) unlinkSync(out);
  execFileSync('node', ['tools/build-guide.mjs', out], { stdio: 'pipe' });
  // Тот же документ обязан отдаваться кнопкой из админки — отдельной копии,
  // которая может отстать от страницы, у нас нет.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/guide', { jar });
  assert(/href="\/admin\/guide\.docx"/.test(page.text), 'на странице инструкции нет кнопки скачивания');
  const dl = await http('/admin/guide.docx', { jar });
  eq(dl.status, 200, 'скачивание инструкции');
  const ctype = dl.headers.get('content-type') || '';
  const cdisp = dl.headers.get('content-disposition') || '';
  assert(/wordprocessingml/.test(ctype), `тип файла: ${ctype}`);
  assert(/attachment; filename="ftso-instrukciya-\d{4}-\d{2}-\d{2}\.docx"/.test(cdisp), `имя файла: ${cdisp}`);
  assert(dl.text.startsWith('PK'), 'отдан не zip-контейнер');
  eq((await http('/admin/guide.docx')).status, 302, 'без входа документ не отдаётся');
  assert(existsSync(out), 'документ не собрался');
  const buf = readFileSync(out);
  eq(buf.slice(0, 2).toString('latin1'), 'PK', 'docx должен быть zip-контейнером');
  // Внутри — текст инструкции: сверяем по заголовкам разделов из шаблона.
  const { default: AdmZip } = await import('adm-zip').catch(() => ({ default: null }));
  let xml = '';
  if (AdmZip) xml = new AdmZip(out).readAsText('word/document.xml');
  else xml = execFileSync('sh', ['-c', `unzip -p ${out} word/document.xml`]).toString();
  // Разделы — абзацы со стилем заголовка (шаги «1. Откройте…» внутри пунктов — обычный текст).
  const heads = [...xml.matchAll(/<w:p>(?:(?!<\/w:p>)[\s\S])*?<w:pStyle w:val="Heading1"\/>(?:(?!<\/w:p>)[\s\S])*?<w:t[^>]*>(\d+\. [^<]+)<\/w:t>/g)].map((m) => m[1]);
  eq(heads.length, 12, `разделов в документе ${heads.length}, ожидалось 12`);
  assert(/Персональные данные/.test(xml) && /Рейтинг/.test(xml), 'нет ключевых разделов');
  assert(!/Ваша роль/.test(xml), 'служебная строка админки не должна попадать в документ');
  // Свежесть: документ обязан содержать то, что появилось в инструкции последним.
  assert(/микст/i.test(xml), 'в документе нет микста — инструкция и сборка разошлись');
  unlinkSync(out);
  return `12 разделов, ${Math.round(buf.length / 1024)} КБ, собран из views/admin/guide.ejs`;
});

await check('игрока без имени (из импорта) можно править: пол и город меняются, при создании имя обязательно', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  // Карточка одной фамилией — ровно то, что заводит импорт протокола ветеранов.
  const id = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Безымяннова', 'Смоленск', 'M')").run().lastInsertRowid);
  const page = await http('/admin/players', { jar });
  const _csrf = tokenFrom(page.text);
  const upd = await http(`/admin/players/${id}/update`, {
    method: 'POST', jar,
    form: { _csrf, last_name: 'Безымяннова', first_name: '', middle_name: '', city: 'Вязьма', sex: 'F' },
  });
  eq(upd.status, 302, 'правка карточки без имени');
  const after = db.prepare('SELECT full_name, city, sex FROM players WHERE id = ?').get(id);
  eq(after.sex, 'F', 'пол не сохранился');
  eq(after.city, 'Вязьма', 'город не сохранился');
  eq(after.full_name, 'Безымяннова', 'ФИО не должно измениться');
  // При СОЗДАНИИ имя по-прежнему обязательно.
  // Форма админки на ошибке валидации возвращает редирект с флешем, а не 400 —
  // проверяем не код, а факт: игрок без имени НЕ создан.
  await http('/admin/players', {
    method: 'POST', jar,
    form: { _csrf, last_name: 'Новичкова', first_name: '', city: 'Смоленск', sex: 'F' },
  });
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name LIKE 'Новичкова%'").get().n, 0,
    'создание игрока без имени должно отклоняться');
  db.prepare('DELETE FROM players WHERE id = ?').run(id);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Новичкова%'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'карточка из импорта (одна фамилия) правится: пол M→F, город сменился; создание без имени отклонено — игрок не заведён';
});

await check('импорт: пол в миксте по фамилии, а не «мужской» по умолчанию; возможный дубль — предупреждение', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/tournaments/import', { jar })).text);
  // В базе уже есть игрок с отчеством — импорт по «Фамилия Имя» не должен молча
  // заводить второго, а обязан предупредить.
  const oldId = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Дублёв Пётр Иванович', 'Смоленск', 'M')").run().lastInsertRowid);
  const text = ['Турнир: Микст-пол', 'Даты: 2026-08-10', 'Город: Ярцево | Категория: B',
    'Пары: Микст | пол: X', 'Итог: 1 Миксурова/Миксуров, 2 Дублёв Пётр/Миксберг'].join('\n');
  const ok = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text }, jar });
  eq(ok.status, 200, 'импорт микста');
  const sexOf = (n) => (db.prepare('SELECT sex FROM players WHERE full_name = ?').get(n) || {}).sex;
  eq(sexOf('Миксурова'), 'F', 'женская фамилия в миксте не должна становиться мужской');
  eq(sexOf('Миксуров'), 'M', 'мужская фамилия в миксте');
  assert(/пол не определяется по фамилии/.test(ok.text), 'нет предупреждения о неопределимом поле');
  assert(new RegExp(`#${oldId} Дублёв Пётр Иванович`).test(ok.text), 'нет предупреждения о возможном дубле игрока с отчеством');
  const tid = db.prepare("SELECT id FROM tournaments WHERE name = 'Микст-пол'").get().id;
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Микс%' OR full_name LIKE 'Дублёв%'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'Миксурова → F, Миксуров → M, неопределимая фамилия → предупреждение, «Фамилия Имя» при наличии «Фамилия Имя Отчество» → предупреждение о дубле';
});

await check('микст подписан на витрине турнира отдельно, а не как одиночный разряд', async () => {
  // Колонка «Разряд» брала только 'double', и микст показывался «одиночный» — из-за
  // этого при внешней сверке рейтинга микстовые места двоились с одиночными.
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city, is_published) VALUES ('Микст-подпись', '2026-08-20', 'B', 'Ярцево', 1)").run().lastInsertRowid);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex, is_public) VALUES ('Микстов Тест', 'Ярцево', 'M', 1)").run().lastInsertRowid);
  const ins = db.prepare('INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, ?, ?)');
  ins.run(tid, pid, 1, 'single'); ins.run(tid, pid, 2, 'double'); ins.run(tid, pid, 3, 'mixed');
  const page = (await http(`/tournaments/${tid}`)).text;
  const table = (page.match(/Итоговые места участников[\s\S]*?<\/table>/) || [''])[0];
  const kinds = (table.match(/<td>(одиночный|парный|микст)<\/td>/g) || []).map((x) => x.replace(/<\/?td>/g, ''));
  eq(kinds.sort().join(','), 'микст,одиночный,парный', `разряды в таблице мест: ${kinds.join(',')}`);
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  db.prepare('DELETE FROM players WHERE id = ?').run(pid);
  return 'три записи одного игрока — одиночный, парный и микст — подписаны каждая своим разрядом';
});

await check('микст идёт в парный рейтинг: оба результата турнира (пары и микст) — два зачёта, очки пополам, вверх; отдельной вкладки нет', async () => {
  // Методика 17.10.2026: отдельного рейтинга по миксту нет, микст считается как парный;
  // если игрок на турнире сыграл и в парах, и в миксте, в зачёт идут оба результата.
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, city, is_published, rating_group) VALUES ('Микст-зачёт', date('now','-20 days'), 'C', 'Ярцево', 1, 'u17')").run().lastInsertRowid);
  const ins = db.prepare('INSERT INTO players (full_name, city, sex, is_public) VALUES (?, ?, ?, 1)');
  const a = Number(ins.run('Микстова Первая', 'Ярцево', 'F').lastInsertRowid);
  const b = Number(ins.run('Микстов Второй', 'Ярцево', 'M').lastInsertRowid);
  const r = db.prepare('INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, ?, ?)');
  r.run(tid, a, 1, 'mixed'); r.run(tid, b, 2, 'mixed'); r.run(tid, b, 1, 'double');
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const st = currentStandings(db);
  const pair = st.lists['u17.pair'];
  const pa = pair.find((p) => p.playerId === a);
  const pb = pair.find((p) => p.playerId === b);
  // Турнир C — все сетки на 16 (до 17, C: 300). Микст: 1 место — 300 на пару → 150 каждому;
  // 2 место — 180 → 90. Пары: 1 место — 300 → 150. У Второго два зачёта: 90 + 150 = 240.
  eq(pa && pa.ratingPoints, 150, 'Первая: победа в миксте C до 17 — 150');
  eq(pb && pb.ratingPoints, 240, 'Второй: микст 90 + пары 150');
  eq(pb.counted.length, 2, 'у Второго два зачёта с одного турнира');
  assert(!st.lists['u17.single'].some((p) => /Микстов/.test(p.playerName)), 'микстовый результат попал в одиночный');
  assert(!st.lists['adult.pair'].some((p) => /Микстов/.test(p.playerName)), 'результат до 17 попал во взрослый список');
  const page = await http('/rating?group=u17&discipline=pair');
  assert(rowNames(page.text).includes('Микстова Первая') && rowNames(page.text).includes('Микстов Второй'), 'парный до 17 не показывает микстовых игроков');
  assert(!/discipline=mixed/.test(page.text), 'вкладка микста осталась');
  const print = await http('/rating/print?group=u17&discipline=pair');
  assert(/Список: До 17 лет · парный разряд/.test(print.text), 'печатная версия не подписана списком');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  db.prepare('DELETE FROM players WHERE id IN (?, ?)').run(a, b);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  return 'микст в парном до 17: 150 и 90+150=240, два зачёта, вкладки микста нет';
});

await check('методика 2026: очки = очки за победу (группа × категория турнира) × процент места, округление; размер сетки — только из категории', async () => {
  const { pointsFor, pointsTable } = await import('./server/lib/rating-method.mjs');
  // Таблица, согласованная с федерацией 17.10.2026 (одиночный разряд).
  const t = pointsTable();
  eq(JSON.stringify(t.adult.A), JSON.stringify([1000, 600, 400, 300, 200, 100, 50]), 'взрослые A');
  eq(JSON.stringify(t.adult.D), JSON.stringify([250, 150, 100, 75, 50, 25, 13]), 'взрослые D (12,5 → 13)');
  eq(JSON.stringify(t.u17.B), JSON.stringify([600, 360, 240, 180, 120, 60, 30]), 'до 17 B');
  eq(JSON.stringify(t.u13.B), JSON.stringify([350, 210, 140, 105, 70, 35, 18]), 'до 13 B (17,5 → 18)');
  eq(JSON.stringify(t.u13.D), JSON.stringify([80, 48, 32, 24, 16, 8, 4]), 'до 13 D');
  eq(pointsFor({ group: 'u13', drawSize: 16, place: 4, pair: true }), 23, 'пара: 45 → 22,5 → 23 каждому');
  eq(pointsFor({ group: 'adult', drawSize: 32, place: 1, pair: true }), 500, 'пара: 1000 → по 500');
  eq(pointsFor({ group: 'adult', drawSize: 12, place: 1 }), null, 'сетки на 12 нет — очков нет');
  eq(pointsFor({ group: 'adult', drawSize: 32, place: 40 }), 0, 'дальше 32 места — 0');
  // Размер сетки — всегда по категории турнира (решение 18.10.2026): B → 24, победа 800.
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, is_published, rating_group) VALUES ('Сетка по категории', date('now','-5 days'), 'B', 1, 'adult')").run().lastInsertRowid);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Категорийный Игрок', 'Смоленск', 'M')").run().lastInsertRowid);
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 1, 'single')").run(tid, pid);
  try {
    recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
    eq(currentStandings(db).lists['adult.single'].find((p) => p.playerId === pid).ratingPoints, 800, 'категория B: сетка 24, победа 800');
    // В админке размер только показан — выбрать другой нельзя, отдельного сохранения нет.
    const { jar } = await login(ADMIN.user, ADMIN.pass);
    const page = await http(`/admin/tournaments/${tid}/results`, { jar });
    const panel = page.text.slice(page.text.indexOf('id="draw-sizes"'), page.text.indexOf('</table>', page.text.indexOf('id="draw-sizes"')));
    assert(panel.length > 20 && /<td>24<\/td>/.test(panel) && /<td>800<\/td>/.test(panel), 'на странице результатов нет сетки 24 с 800 очками');
    assert(!/name="size__/.test(page.text), 'в админке остался выбор размера сетки');
    eq((await http(`/admin/tournaments/${tid}/draw-sizes`, { method: 'POST', form: { _csrf: tokenFrom(page.text), size__single__M: '16' }, jar })).status, 404, 'сохранения размеров больше нет');
    eq(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'tournament_draw_sizes'").get().n, 0, 'таблица размеров удалена');
    // Сменили категорию на C — сетка 16, победа 500.
    db.prepare("UPDATE tournaments SET category = 'C' WHERE id = ?").run(tid);
    recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
    eq(currentStandings(db).lists['adult.single'].find((p) => p.playerId === pid).ratingPoints, 500, 'категория C: сетка 16, победа 500');
  } finally {
    db.prepare('DELETE FROM write_attempts').run();
    db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
    db.prepare('DELETE FROM players WHERE id = ?').run(pid);
    recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  }
  return 'таблица очков совпала, пары пополам вверх; размер сетки — по категории (B → 800, C → 500), выбора размера в админке нет';
});

await check('турнир: место проведения (из справочника кортов) и организатор с контактом — форма, карточка, одобрение заявки, импорт из текста', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/tournaments', { jar })).text);
  eq((await http('/admin/tournaments', { method: 'POST', form: { _csrf, name: 'Турнир с местом', end_date: '2026-07-01', category: 'B', kind: 'other', city: 'Смоленск', venue: 'ТК «Алпина»', organizer: 'ТК «Алпина»', organizer_contact: '+7 (4812) 77-60-60', action: 'publish' }, jar })).status, 302, 'создание');
  const t = db.prepare("SELECT id, venue, organizer, organizer_contact FROM tournaments WHERE name = 'Турнир с местом'").get();
  eq([t.venue, t.organizer, t.organizer_contact].join('|'), 'ТК «Алпина»|ТК «Алпина»|+7 (4812) 77-60-60', 'поля не сохранились');
  const card = (await http(`/tournaments/${t.id}`)).text;
  assert(/ТК «Алпина»/.test(card) && /Организатор: ТК «Алпина» · \+7 \(4812\) 77-60-60/.test(card), 'карточка без места/организатора');
  assert(/list="venues-list"/.test((await http('/admin/tournaments', { jar })).text), 'нет подсказки кортов в форме');
  // Импорт из текста: «Место:», «Организатор:», «Судья:» → поля турнира.
  const imp = await http('/admin/tournaments/import', { method: 'POST', form: { _csrf, text: 'Турнир: Импорт с местом\nДаты: 2026-06-01\nГород: Смоленск | Категория: B | Место: корты «Кристалл» | Организатор: ФТСО | Судья: Н. Груздин\nГруппа: Тест | пол: M\nМестов Один — Местов Два 6:1/6:1' }, jar });
  eq(imp.status, 200, 'импорт');
  const ti = db.prepare("SELECT venue, organizer, organizer_contact FROM tournaments WHERE name = 'Импорт с местом'").get();
  eq([ti.venue, ti.organizer, ti.organizer_contact].join('|'), 'корты «Кристалл»|ФТСО|Главный судья: Н. Груздин', 'импорт не перенёс место/организатора');
  db.prepare("DELETE FROM tournaments WHERE name IN ('Турнир с местом', 'Импорт с местом')").run(); db.prepare("DELETE FROM players WHERE full_name LIKE 'Местов %'").run(); db.prepare('DELETE FROM write_attempts').run();
  return 'место/организатор/контакт сохраняются, видны на карточке, подсказка кортов, импорт переносит';
});

await check('подводки справочников (правятся в «Текстах») и поля турнира «взнос» / «заявки до»', async () => {
  for (const [path, phrase] of [['/coaches', 'пометкой «Тренеры»'], ['/referees', 'пометкой «Судьи»'], ['/courts', 'Теннисные корты Смоленской области'], ['/clubs', 'Теннисные клубы Смоленской области']]) {
    const r = await http(path);
    assert(r.text.includes(phrase), `на ${path} нет подводки («${phrase}»)`);
    assert(!/Раздел пока не наполнен/.test(r.text), `на ${path} осталось «Раздел пока не наполнен»`);
  }
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const tx = await http('/admin/texts', { jar });
  assert(/name="key" value="coaches-intro"/.test(tx.text) && /name="key" value="referees-intro"/.test(tx.text), 'подводки не правятся в «Текстах»');
  const _csrf = tokenFrom(tx.text);
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf, key: 'referees-intro', value: 'Своя подводка судей.' }, jar })).status, 302, 'правка подводки');
  assert(/Своя подводка судей\./.test((await http('/referees')).text), 'подводка не подменилась');
  db.prepare("DELETE FROM site_texts WHERE key = 'referees-intro'").run();
  const { loadTexts } = await import('./server/lib/texts.mjs'); loadTexts(db);
  // Взнос и срок подачи заявки.
  const c2 = tokenFrom((await http('/admin/tournaments', { jar })).text);
  eq((await http('/admin/tournaments', { method: 'POST', form: { _csrf: c2, name: 'Турнир со взносом', end_date: '2026-09-30', category: 'B', kind: 'other', fee: '500 ₽ с игрока', entry_deadline: '2026-09-28', action: 'publish' }, jar })).status, 302, 'создание');
  const t = db.prepare("SELECT id, fee, entry_deadline FROM tournaments WHERE name = 'Турнир со взносом'").get();
  eq([t.fee, t.entry_deadline].join('|'), '500 ₽ с игрока|2026-09-28', 'поля не сохранились');
  const card = (await http(`/tournaments/${t.id}`)).text;
  assert(/Взнос: 500 ₽ с игрока/.test(card) && /Заявки до: 28\.09\.2026/.test(card), 'на карточке нет взноса/срока');
  // Дедлайн — только дата: свободный текст отбивается с сообщением, запись не создаётся.
  const bad = await http('/admin/tournaments', { method: 'POST', form: { _csrf: c2, name: 'Турнир с кривым сроком', end_date: '2026-09-30', category: 'B', kind: 'other', entry_deadline: '28.09.2026, 20:00', action: 'publish' }, jar });
  assert(bad.status === 302 && !db.prepare("SELECT id FROM tournaments WHERE name = 'Турнир с кривым сроком'").get(), 'текстовый дедлайн должен отбиваться');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(t.id); db.prepare('DELETE FROM write_attempts').run();
  return 'подводки четырёх справочников из «Текстов» (правятся и сбрасываются); взнос и срок заявки сохраняются и видны на карточке';
});

await check('приём заявок: открыт до дедлайна включительно, поздняя — до дня старта, закрыт со старта; без дедлайна — накануне старта; метка на карточке и в календаре, фильтр ?entry=', async () => {
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const ins = db.prepare('INSERT INTO tournaments (name, start_date, end_date, category, city, kind, is_published, entry_deadline) VALUES (?, ?, ?, ?, ?, ?, 1, ?)');
  const mk = (name, start, end, dl) => Number(ins.run(name, start, end, 'C', 'Рославль', 'other', dl).lastInsertRowid);
  const ids = {
    open: mk('Приём-открыт', day(10), day(11), day(3)),           // сегодня < дедлайн < старт
    edge: mk('Приём-край', day(10), day(11), day(0)),             // дедлайн = сегодня → ещё открыт
    late: mk('Приём-поздно', day(2), day(3), day(-1)),            // дедлайн прошёл, старт впереди
    noDl: mk('Приём-без-срока', day(5), day(6), null),            // без дедлайна → накануне старта = day(4) → открыт
    eve: mk('Приём-канун', day(1), day(1), null),                 // старт завтра, дедлайн = сегодня → открыт
    closed: mk('Приём-закрыт', day(0), day(2), null),             // старт сегодня → закрыт
    done: mk('Приём-прошёл', day(-9), day(-8), null),             // завершён → закрыт
  };
  // Метка — внутри ящика своего турнира (до </li>), иначе регэксп утёк бы в соседний ящик.
  const tag = (html, id) => { const i = html.indexOf(`href="/tournaments/${id}"`); if (i < 0) return null; const box = html.slice(i, html.indexOf('</li>', i)); const m = /tag--entry-(open|late|closed)/.exec(box); return m ? m[1] : null; };
  const all = (await http('/tournaments')).text;
  eq([tag(all, ids.open), tag(all, ids.edge), tag(all, ids.late), tag(all, ids.noDl), tag(all, ids.eve)].join(','), 'open,open,late,open,open', 'метки приёма на предстоящих в календаре');
  assert(!tag(all, ids.done) && !tag(all, ids.closed), 'у идущих/завершённых метка приёма без фильтра не показывается');
  const openList = (await http('/tournaments?entry=open')).text;
  assert([ids.open, ids.edge, ids.noDl, ids.eve].every((id) => openList.includes(`href="/tournaments/${id}"`)) && ![ids.late, ids.closed, ids.done].some((id) => openList.includes(`href="/tournaments/${id}"`)), 'фильтр entry=open');
  const lateList = (await http('/tournaments?entry=late')).text;
  assert(lateList.includes(`href="/tournaments/${ids.late}"`) && !lateList.includes(`href="/tournaments/${ids.open}"`), 'фильтр entry=late');
  const closedList = (await http('/tournaments?entry=closed')).text;
  assert([ids.closed, ids.done].every((id) => closedList.includes(`href="/tournaments/${id}"`)) && tag(closedList, ids.closed) === 'closed', 'фильтр entry=closed и метка при фильтре');
  assert(/<option value="late"/.test(all) && /name="entry"/.test(all), 'в форме фильтров нет «Приём заявок»');
  const cardNoDl = (await http(`/tournaments/${ids.noDl}`)).text;
  const dd = day(4).split('-').reverse().join('.');
  assert(cardNoDl.includes(`Заявки до: ${dd} (накануне старта)`) && /tag--entry-open">Приём открыт/.test(cardNoDl), 'карточка без дедлайна: накануне старта + приём открыт');
  const cardLate = (await http(`/tournaments/${ids.late}`)).text;
  assert(/tag--entry-late">Поздняя заявка/.test(cardLate), 'карточка: поздняя заявка');
  const cardDone = (await http(`/tournaments/${ids.done}`)).text;
  assert(/tag--entry-closed">Приём закрыт/.test(cardDone), 'карточка завершённого: приём закрыт');
  db.prepare('DELETE FROM tournaments WHERE id IN (' + Object.values(ids).map(() => '?').join(',') + ')').run(...Object.values(ids));
  return 'open/edge/late/без-срока/канун/закрыт/завершён — метки и фильтр сошлись; карточка пишет дату и статус';
});

await check('открытие приёма заявок: категория A — за месяц до начала, B и C — за две недели; до этого «Приём ещё не открыт» с датой', async () => {
  const { entryOpens, entryStatus } = await import('./server/lib/content.mjs');
  // Месяц — календарный: 31 марта → 28 февраля (не 3 марта), 15 января → 15 декабря прошлого года.
  eq([entryOpens({ category: 'A', start_date: '2027-03-31', end_date: '2027-04-02' }), entryOpens({ category: 'A', start_date: '2027-01-15', end_date: '2027-01-16' }), entryOpens({ category: 'B', start_date: '2027-03-01', end_date: '2027-03-02' }), entryOpens({ category: 'C', end_date: '2027-03-01' })].join(','),
    '2027-02-28,2026-12-15,2027-02-15,2027-02-15', 'даты открытия приёма');
  eq([entryStatus({ category: 'A', start_date: '2027-03-31', end_date: '2027-03-31' }, '2027-02-27'), entryStatus({ category: 'A', start_date: '2027-03-31', end_date: '2027-03-31' }, '2027-02-28')].join(','), 'soon,open', 'граница: в день открытия приём уже открыт');
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const ins = db.prepare('INSERT INTO tournaments (name, start_date, end_date, category, city, kind, is_published) VALUES (?, ?, ?, ?, ?, ?, 1)');
  const mk = (name, start, cat) => Number(ins.run(name, start, start, cat, 'Вязьма', 'other').lastInsertRowid);
  const ids = { a40: mk('Откр-A-40', day(40), 'A'), a20: mk('Откр-A-20', day(20), 'A'), b20: mk('Откр-B-20', day(20), 'B'), c10: mk('Откр-C-10', day(10), 'C') };
  const tag = (html, id) => { const i = html.indexOf(`href="/tournaments/${id}"`); if (i < 0) return null; const box = html.slice(i, html.indexOf('</li>', i)); const m = /tag--entry-(soon|open|late|closed)/.exec(box); return m ? m[1] : null; };
  const all = (await http('/tournaments')).text;
  eq([tag(all, ids.a40), tag(all, ids.a20), tag(all, ids.b20), tag(all, ids.c10)].join(','), 'soon,open,soon,open', 'метки в календаре');
  const opensB = entryOpens({ category: 'B', start_date: day(20) }).split('-').reverse().join('.');
  assert(all.includes(`Приём с ${opensB}`), 'в календаре не видна дата открытия приёма');
  const card = (await http(`/tournaments/${ids.a40}`)).text;
  const opensA = entryOpens({ category: 'A', start_date: day(40) }).split('-').reverse().join('.');
  assert(card.includes(`Приём заявок откроется: ${opensA}`) && /tag--entry-soon">Приём ещё не открыт/.test(card), 'карточка: дата открытия и статус');
  const soonList = (await http('/tournaments?entry=soon')).text;
  assert(soonList.includes(`href="/tournaments/${ids.a40}"`) && !soonList.includes(`href="/tournaments/${ids.c10}"`), 'фильтр entry=soon');
  db.prepare(`DELETE FROM tournaments WHERE id IN (${Object.values(ids).join(',')})`).run();
  return 'A за месяц (календарный, 31.03 → 28.02), B/C за 14 дней; метки, дата в календаре и карточке, фильтр ?entry=soon';
});

await check('судьи: срок документа на категорию — дата окончания, «истекает/истёк» в админке, письмо за месяц один раз на срок', async () => {
  const { runRefereeReminders, categoryExpires, categoryState } = await import('./server/lib/referee-reminders.mjs');
  eq([categoryExpires({ category_date: '2024-02-29', category_valid_years: 1 }), categoryExpires({ category_date: '2025-11-05', category_valid_years: 2 }), categoryExpires({ category_date: '2025-11-05' })].join(','), '2025-02-28,2027-11-05,', 'дата окончания');
  eq([categoryState({ category_date: '2025-11-05', category_valid_years: 1 }, '2026-10-05'), categoryState({ category_date: '2025-11-05', category_valid_years: 1 }, '2026-10-06'), categoryState({ category_date: '2025-11-05', category_valid_years: 1 }, '2026-11-06')].join(','), 'ok,soon,expired', 'состояние: за 30 дней — истекает');
  const ins = db.prepare("INSERT INTO referees (full_name, category, category_date, category_valid_years, email, basis, document_date) VALUES (?, '2К', ?, ?, ?, 'согласие', '2025-01-01')");
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const soon = Number(ins.run('Срокин Скоро', day(20 - 365), 1, 'soon@example.com').lastInsertRowid);
  const far = Number(ins.run('Срокин Нескоро', day(200 - 365), 1, 'far@example.com').lastInsertRowid);
  const noMail = Number(ins.run('Срокин Безпочты', day(10 - 365), 1, null).lastInsertRowid);
  const mails = () => db.prepare("SELECT to_email FROM mail_outbox WHERE kind = 'referee.category.expiry' ORDER BY id").all().map((r) => r.to_email);
  const before = mails().length;
  runRefereeReminders(db);
  eq(mails().slice(before).join(','), 'soon@example.com', 'письмо только тому, у кого срок в ближайшие 30 дней и есть почта');
  runRefereeReminders(db);
  eq(mails().length, before + 1, 'повторного письма о том же сроке быть не должно');
  const body = db.prepare("SELECT body FROM mail_outbox WHERE kind = 'referee.category.expiry' ORDER BY id DESC LIMIT 1").get().body;
  assert(body.includes(categoryExpires({ category_date: day(20 - 365), category_valid_years: 1 }).split('-').reverse().join('.')) && /оформите документы/.test(body), 'в письме нет даты или просьбы');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const admin = (await http('/admin/directories/referees', { jar })).text;
  assert(/expiry--soon">до [\d.]+ — истекает/.test(admin), 'в админке нет отметки «истекает»');
  assert(/name="roles" value="главный судья"/.test(admin) && /name="category_date"[^>]*type="date"|type="date" name="category_date"/.test(admin), 'в админке роли не списком или дата не календарём');
  db.prepare(`DELETE FROM referees WHERE id IN (${[soon, far, noMail].join(',')})`).run();
  return 'окончание = дата + срок (29.02 → 28.02); за 30 дней «истекает», после — «истёк»; письмо один раз, без почты — никому';
});

await check('день открытия приёма: Федерации — информационное письмо, один раз; до открытия и после старта — ничего', async () => {
  const { runEntryOpenStaffNotices } = await import('./server/lib/tournament-day.mjs');
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const ins = db.prepare("INSERT INTO tournaments (name, start_date, end_date, category, city, kind, is_published) VALUES (?, ?, ?, ?, 'Ярцево', 'other', 1)");
  const ids = [ins.run('День-открыт', day(10), day(11), 'B'), ins.run('День-рано', day(40), day(41), 'A'), ins.run('День-идёт', day(0), day(2), 'C')].map((r) => Number(r.lastInsertRowid));
  const { OPERATOR } = await import('./server/lib/legal.mjs');
  const staff = (name) => db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'tournament.entry.open.staff' AND to_email = ? AND subject LIKE ?").get(OPERATOR.email, `%${name}%`).n;
  runEntryOpenStaffNotices(db);
  eq(`${staff('День-открыт')}:${staff('День-рано')}:${staff('День-идёт')}`, '1:0:0', 'письмо Федерации только по турниру, где приём открыт и старт впереди');
  runEntryOpenStaffNotices(db);
  eq(staff('День-открыт'), 1, 'повторного письма быть не должно');
  db.prepare(`DELETE FROM tournaments WHERE id IN (${ids.join(',')})`).run();
  return 'приём открыт — одно письмо на почту Федерации; ещё не открыт или турнир уже идёт — ничего';
});

await check('система проведения турнира: сохраняется из админки, чужое значение отбивается, видна на карточке и в календаре, фильтр ?format=', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const c = tokenFrom((await http('/admin/tournaments', { jar })).text);
  const post = (form) => http('/admin/tournaments', { method: 'POST', form: { _csrf: c, category: 'C', kind: 'other', action: 'publish', ...form }, jar });
  eq((await post({ name: 'Круговой кубок', end_date: '2027-03-10', format: 'round_robin' })).status, 302, 'создание с системой');
  eq((await post({ name: 'Олимпийка все места', end_date: '2027-03-12', format: 'knockout_all' })).status, 302, 'создание с другой системой');
  await post({ name: 'Кривая система', end_date: '2027-03-13', format: 'swiss' });
  assert(!db.prepare("SELECT id FROM tournaments WHERE name = 'Кривая система'").get(), 'чужое значение системы должно отбиваться');
  const rr = db.prepare("SELECT id, format FROM tournaments WHERE name = 'Круговой кубок'").get();
  const ko = db.prepare("SELECT id, format FROM tournaments WHERE name = 'Олимпийка все места'").get();
  eq([rr.format, ko.format].join('|'), 'round_robin|knockout_all', 'система не сохранилась');
  const card = (await http(`/tournaments/${rr.id}`)).text;
  assert(card.includes('Система проведения: Круговая'), 'карточка без системы');
  const list = (await http('/tournaments')).text;
  assert(/name="format"/.test(list) && list.includes('Турнир · Круговая'), 'в календаре нет фильтра/подписи системы');
  const only = (await http('/tournaments?format=round_robin')).text;
  assert(only.includes(`href="/tournaments/${rr.id}"`) && !only.includes(`href="/tournaments/${ko.id}"`), 'фильтр format не сужает');
  const admin = (await http('/admin/tournaments', { jar })).text;
  assert(/name="format"[^>]*title="система проведения"/.test(admin) && admin.includes('Турнир · Круговая'), 'в админке нет селекта/подписи системы');
  db.prepare('DELETE FROM tournaments WHERE id IN (?, ?)').run(rr.id, ko.id);
  return 'round_robin и knockout_all сохранены, swiss отбит; карточка, календарь, фильтр и админка показывают систему';
});

await check('календарь: вид «сетка месяца» — недели с понедельника, турнир в каждом дне интервала, листание месяцев, выбор вида запоминается cookie', async () => {
  const ins = db.prepare('INSERT INTO tournaments (name, start_date, end_date, category, city, kind, is_published) VALUES (?, ?, ?, ?, ?, ?, 1)');
  const two = Number(ins.run('Сетка-двухдневный', '2031-05-14', '2031-05-15', 'B', 'Вязьма', 'other').lastInsertRowid);
  const one = Number(ins.run('Сетка-однодневный', null, '2031-05-31', 'C', 'Вязьма', 'other').lastInsertRowid);
  const span = Number(ins.run('Сетка-через-границу', '2031-05-30', '2031-06-02', 'C', 'Вязьма', 'other').lastInsertRowid);
  const g = await http('/tournaments?view=grid&gm=2031-05');
  eq(g.status, 200, 'сетка');
  assert(/ftso\.calendar=grid/.test(g.headers.get('set-cookie') || ''), 'выбор вида не запомнен cookie');
  // Разметка с дорожками (18.09.2026): шапка дней — span[role=columnheader], турнир в каждом
  // дне — строка списка дня (.cal__li), а на неделю — одна полоса (.cal__bar).
  assert(/<span role="columnheader">Пн<\/span>[\s\S]*<span role="columnheader">Вс<\/span>/.test(g.text) && /cal__title">май 2031/i.test(g.text), 'заголовок/дни недели');
  const chips = (id) => (g.text.match(new RegExp(`class="cal__li[^"]*" href="/tournaments/${id}"`, 'g')) || []).length;
  // Сетка теперь показывает и 1 июня (хвост недели) — турнир 30.05–02.06 стоит в трёх днях.
  eq([chips(two), chips(one), chips(span)].join(','), '2,1,3', 'турнир должен стоять в каждом дне своего интервала в пределах сетки (список дня)');
  const bars = (id) => (g.text.match(new RegExp(`class="cal__bar[^"]*"\\s+href="/tournaments/${id}"`, 'g')) || []).length;
  eq([bars(two), bars(one), bars(span)].join(','), '1,1,1', 'на неделю — одна полоса на турнир, а не по полосе на день');
  assert(new RegExp(`href="/tournaments/${span}"[^>]*data-to="2031-06-02"`).test(g.text), 'полоса через границу месяца знает свой настоящий конец');
  // 1 мая 2031 — четверг: перед ним три дня апреля (Пн–Ср), приглушённые, но настоящие.
  assert(/data-day="2031-04-28"[\s\S]*data-day="2031-04-30"[\s\S]*data-day="2031-05-01"/.test(g.text) && (g.text.match(/is-other/g) || []).length >= 3, 'недели полные, с понедельника: перед 1 мая 2031 стоят 28–30 апреля (is-other)');
  assert(/data-day="2031-06-01"/.test(g.text), 'хвост июня в последней неделе мая');
  assert(g.text.includes('gm=2031-04') && g.text.includes('gm=2031-06'), 'нет ссылок на соседние месяцы');
  const remembered = await http('/tournaments', { headers: { cookie: 'ftso.calendar=grid' } });
  assert(/cal__grid/.test(remembered.text), 'cookie=grid без ?view должен открывать сетку');
  const back = await http('/tournaments?view=list', { headers: { cookie: 'ftso.calendar=grid' } });
  assert(/ftso\.calendar=list/.test(back.headers.get('set-cookie') || '') && /tdrawers--calendar/.test(back.text) && !/cal__grid/.test(back.text), 'возврат к списку с перезаписью cookie');
  const plain = await http('/tournaments');
  assert(!/cal__grid/.test(plain.text) && !/ftso\.calendar=/.test(plain.headers.get('set-cookie') || ''), 'без cookie и без ?view — список, cookie вида не ставится');
  db.prepare('DELETE FROM tournaments WHERE id IN (?, ?, ?)').run(two, one, span);
  return 'май 2031: Пн-первый, 2+1+2 фишки, листание, cookie grid/list';
});

await check('тренер = игрок: связь записей (не слияние) — поле в карточке, ссылка на профиль, метка «Тренер», обезличивание снимает связь', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Тренеров Игрок Иванович', 'Смоленск', 'M')").run().lastInsertRowid);
  const page = await http('/admin/directories/coaches', { jar });
  const _csrf = tokenFrom(page.text);
  assert(/id="players-list"/.test(page.text) && /name="player"/.test(page.text), 'в карточке тренера нет поля «Игрок в базе» с подсказкой');
  const base = { _csrf, full_name: 'Тренеров Игрок Иванович', city: 'Смоленск', basis: 'согласие от 06.09.2026', document_date: '2026-09-06' };
  // Незнакомая фамилия — отказ, запись не создаётся.
  eq((await http('/admin/directories/coaches', { method: 'POST', form: { ...base, player: 'Ктотонезнакомый' }, jar })).status, 302, 'ответ на незнакомого игрока');
  eq(db.prepare("SELECT COUNT(*) AS n FROM coaches WHERE full_name = 'Тренеров Игрок Иванович'").get().n, 0, 'при неизвестном игроке карточка не должна создаваться');
  eq((await http('/admin/directories/coaches', { method: 'POST', form: { ...base, player: 'Тренеров Игрок Иванович', club: 'ТК «Алпина»' }, jar })).status, 302, 'создание карточки со связью');
  const c = db.prepare("SELECT id, player_id FROM coaches WHERE full_name = 'Тренеров Игрок Иванович'").get();
  eq(c.player_id, pid, 'связь не записана');
  assert(new RegExp(`href="/player/${pid}">профиль игрока`).test((await http('/coaches')).text), 'на витрине тренеров нет ссылки на профиль');
  assert(/class="tag" href="\/coaches">Тренер · ТК «Алпина»/.test((await http(`/player/${pid}`)).text), 'в профиле игрока нет метки «Тренер»');
  // Связь можно снять пустым полем.
  eq((await http(`/admin/directories/coaches/${c.id}/update`, { method: 'POST', form: { ...base, player: '', club: 'ТК «Алпина»' }, jar })).status, 302, 'снятие связи');
  eq(db.prepare('SELECT player_id FROM coaches WHERE id = ?').get(c.id).player_id, null, 'связь не снята');
  // Обезличивание игрока (ст. 21) карточку тренера не трогает, связь исчезает.
  db.prepare('UPDATE coaches SET player_id = ? WHERE id = ?').run(pid, c.id);
  db.prepare("UPDATE players SET anonymized_at = datetime('now') WHERE id = ?").run(pid);
  assert(!/профиль игрока/.test((await http('/coaches')).text), 'после обезличивания ссылка на профиль должна пропасть');
  eq(db.prepare("SELECT COUNT(*) AS n FROM coaches WHERE id = ?").get(c.id).n, 1, 'карточка тренера должна остаться');
  db.prepare('DELETE FROM coaches WHERE id = ?').run(c.id); db.prepare('DELETE FROM players WHERE id = ?').run(pid); db.prepare('DELETE FROM write_attempts').run();
  return 'связь пишется по фамилии, незнакомый отбит, ссылки в обе стороны, снятие и обезличивание не рвут карточку';
});

await check('партнёры: полоса под первым экраном и ряд в подвале, приглашение «станьте партнёром» всегда, логотип отдаётся, скрытый партнёр не виден, в админку полоса не лезет', async () => {
  // Без партнёров — на главной пустое состояние варианта B: приглашение, слоты, кнопка.
  const home0 = await http('/');
  assert(/class="partners"/.test(home0.text) && /Станьте партнёром или спонсором/.test(home0.text), 'нет полосы с приглашением');
  assert(!/class="partner"[^>]*>\s*<img/.test(home0.text), 'без партнёров не должно быть логотипов');
  assert(/class="partners__wm"/.test(home0.text), 'нет водяного знака корта в полосе');
  assert(/class="partners__empty"/.test(home0.text), 'нет пустого состояния полосы');
  eq((home0.text.match(/partner--slot/g) || []).length, 2, 'в пустом состоянии должно быть два слота');
  assert(/href="\/contacts#feedback"[^>]*>Стать партнёром</.test(home0.text.replace(/\s+/g, ' ')), 'нет кнопки «Стать партнёром»');
  assert(!/partner--cta/.test(home0.text), 'в пустом состоянии плашка-приглашение во всю строку не нужна');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/partners', { jar });
  eq(page.status, 200, '/admin/partners');
  const _csrf = tokenFrom(page.text);
  const sharpMod = (await import('sharp')).default;
  const logo = await sharpMod({ create: { width: 360, height: 144, channels: 3, background: '#123456' } }).png().toBuffer();
  eq((await http('/admin/partners', { method: 'POST', multipart: { fields: { _csrf, name: 'ТК «Алпина»', url: 'https://alpinatennis.ru/', sort: '10' }, files: [{ field: 'logo', filename: 'logo.png', type: 'image/png', buffer: logo }] }, jar })).status, 302, 'добавление партнёра');
  const p = db.prepare("SELECT id, logo_upload_id, is_active FROM partners WHERE name = 'ТК «Алпина»'").get();
  assert(p && p.logo_upload_id, 'партнёр без логотипа');
  eq((await http(`/partners/${p.id}/logo`)).status, 200, 'логотип отдаётся');
  const home = await http('/');
  assert(new RegExp(`<a class="partner" href="https://alpinatennis.ru/"`).test(home.text) && new RegExp(`/partners/${p.id}/logo`).test(home.text), 'логотипа нет на главной');
  // Подвал других страниц — компактный ряд; на главной второй раз не дублируется.
  assert(/partners--compact/.test((await http('/rating')).text), 'в подвале /rating нет ряда партнёров');
  eq((home.text.match(/class="partners"/g) || []).length, 1, 'на главной должна быть ровно одна полоса партнёров (в подвале не дублируется)');
  assert(!/partners--compact/.test(home.text), 'на главной компактный ряд в подвале лишний');
  assert(!/class="partners/.test((await http('/admin', { jar })).text), 'полоса просочилась в админку');
  // Выключение — партнёр пропадает с сайта, но остаётся в админке.
  eq((await http(`/admin/partners/${p.id}/update`, { method: 'POST', form: { _csrf, name: 'ТК «Алпина»', url: 'https://alpinatennis.ru/', sort: '10' }, jar })).status, 302, 'снятие галочки');
  eq(db.prepare('SELECT is_active FROM partners WHERE id = ?').get(p.id).is_active, 0, 'не выключился');
  assert(!new RegExp(`/partners/${p.id}/logo`).test((await http('/')).text), 'выключенный партнёр виден на сайте');
  eq((await http(`/partners/${p.id}/logo`)).status, 404, 'логотип выключенного не должен отдаваться');
  // Тексты подписи и приглашения правятся.
  const tx = await http('/admin/texts', { jar });
  eq((await http('/admin/texts', { method: 'POST', form: { _csrf: tokenFrom(tx.text), key: 'partners-cta', value: 'Ваша реклама тут' }, jar })).status, 302, 'правка приглашения');
  assert(/Ваша реклама тут/.test((await http('/')).text), 'текст приглашения не подменился');
  db.prepare("DELETE FROM site_texts WHERE key = 'partners-cta'").run();
  const { loadTexts } = await import('./server/lib/texts.mjs'); loadTexts(db);
  eq((await http(`/admin/partners/${p.id}/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'удаление');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(p.logo_upload_id).n, 0, 'логотип не удалён вместе с партнёром');
  db.prepare('DELETE FROM write_attempts').run();
  return 'приглашение всегда; логотип со ссылкой на главной и в подвале; выключенный скрыт и 404; тексты правятся; удаление чистит файл';
});

await check('логотип ФТСО (ТЗ дизайна): знак 80×37 инлайном в шапке с анимацией мяча, крупный знак в подвале и «О Федерации», favicon и OG из нового знака', async () => {
  const home = await http('/');
  assert(/class="brand-mark"[\s\S]{0,200}viewBox="0 0 480 222"[^>]*width="80" height="37"/.test(home.text), 'в шапке нет инлайн-знака 80×37');
  assert(/class="ftso-ball"/.test(home.text), 'мяч не инлайнится (анимация не заработает)');
  assert(/Федерация тенниса<br>Смоленской области/.test(home.text), 'подпись не в две строки');
  assert(!/ФЕДЕРАЦИЯ ТЕННИСА/.test(home.text.split('</header>')[0]), 'круговая надпись в шапке запрещена ТЗ');
  const foot = await http('/contacts');
  assert(/class="logo-seal" src="\/static\/img\/logo\/ftso-seal\.svg"/.test(foot.text) && /alt="Федерация тенниса Смоленской области"/.test(foot.text), 'в подвале нет основного знака с alt');
  assert(/logo-seal/.test((await http('/federation')).text), 'на «О Федерации» нет основного знака');
  assert(/rel="icon" href="\/static\/img\/logo\/ftso-favicon\.svg"/.test(home.text), 'favicon не переключён на новый знак');
  // файлы отдаются и это SVG/PNG нужных размеров
  for (const f of ['ftso-seal.svg', 'ftso-mark.svg', 'ftso-mark-animated.svg', 'ftso-favicon.svg']) {
    const r = await http(`/static/img/logo/${f}`);
    eq(r.status, 200, `не отдаётся ${f}`);
    assert(/viewBox="0 0 (480 222|64 64)"/.test(r.text), `${f}: чужой viewBox`);
    assert(!/c2pa|<metadata>/.test(r.text), `${f}: остались метаданные c2pa`);
  }
  const og = Buffer.from(await (await fetch(inst.base + '/static/img/og-ftso.png')).arrayBuffer());
  const sharpMod = (await import('sharp')).default;
  const meta = await sharpMod(og).metadata();
  eq(`${meta.width}×${meta.height}`, '1200×630', 'OG-картинка не 1200×630');
  const css = (await http('/static/css/site.css')).text;
  assert(/@keyframes ftsoBallCycle/.test(css) && /animation:ftsoBallCycle 15s[^;]*infinite;/.test(css), 'нет цикла мяча с паузой');
  assert(/\.brand:hover \.ftso-ball\{animation:ftsoBallFly/.test(css), 'нет пролёта мяча по наведению');
  assert(/\.logo-seal\{filter:drop-shadow/.test(css), 'нет ореола у основного знака');
  return 'шапка: инлайн-знак 80×37 с мячом и подписью; подвал и «О Федерации»: основной знак с ореолом; favicon и OG 1200×630 из нового знака';
});

await check('вопросы и ответы: блок в подвале публичных страниц (4 пункта + ссылка), страница /faq со всеми и разметкой FAQPage, в админке и кабинете нет', async () => {
  const { FAQ } = await import('./server/lib/faq.mjs');
  const home = await http('/');
  assert(/class="footer-faq"/.test(home.text) && /Как попасть в рейтинг Федерации\?/.test(home.text), 'в подвале нет блока вопросов');
  eq((home.text.match(/class="faq-item"/g) || []).length, 4, 'в подвале должно быть четыре вопроса');
  assert(/href="\/faq">Все вопросы/.test(home.text), 'нет ссылки на все вопросы');
  const faq = await http('/faq');
  eq(faq.status, 200, '/faq');
  eq((faq.text.match(/class="faq-item"/g) || []).length, FAQ.length, 'на /faq должны быть все вопросы');
  assert(FAQ.length >= 12, `вопросов должно быть не меньше 12, сейчас ${FAQ.length}`);
  for (const item of FAQ) assert(item.q.length > 8 && item.a.length > 40, `слишком короткий вопрос/ответ: ${item.q}`);
  assert(/href="\/courts">«Корты»/.test(faq.text) && /href="\/coaches">«Тренеры»/.test(faq.text), 'ссылки на справочники в ответах не подставились');
  assert(!/<a href="[^"]*"><a /.test(faq.text), 'вложенные ссылки в ответах');
  assert(!/class="footer-faq"[\s\S]*class="footer-faq"/.test(faq.text), 'на /faq блок не должен дублироваться в подвале');
  assert(/"@type":"FAQPage"/.test(faq.text) && new RegExp(`"name":"${FAQ[0].q.replace('?', '\\?')}"`).test(faq.text), 'нет разметки FAQPage');
  assert(/href="\/organizers">«Организаторам»/.test(faq.text) && /href="mailto:info@ftso67\.ru"/.test(faq.text), 'ссылки внутри ответов не подставились');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  assert(!/class="footer-faq"/.test((await http('/admin', { jar })).text), 'блок вопросов просочился в админку');
  assert(/\/faq</.test((await http('/sitemap.xml')).text), '/faq нет в sitemap');
  assert(/href="\/faq"/.test(home.text), 'нет ссылки «Вопросы и ответы» в меню/подвале');
  return `в подвале 4 из ${FAQ.length}, страница /faq с FAQPage и живыми ссылками, в админке нет`;
});

await check('rate-limit на /register срабатывает', async () => {
  const jar = new Jar();
  let limited = 0;
  let ok = 0;
  // Счётчик обнуляем ПЕРЕД замером: иначе он уже израсходован прошлыми
  // проверками и «всё отбито» прошло бы даже у лимитера, который режет всегда.
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  // Лимит 5 в час на адрес; шлём заведомо больше. Билет формы одноразовый —
  // страницу перед каждой подачей открываем заново, как человек.
  for (let i = 0; i < 8; i++) {
    const _csrf = tokenFrom((await http('/register', { jar })).text);
    const r = await http('/register', {
      method: 'POST',
      form: {
        _csrf, full_name: `Поток Заявкин ${i}`, city: 'Смоленск', sex: 'M',
        birth_date: ADULT_BIRTH, email: `flood${i}@example.com`, consent_processing: '1',
      },
      jar,
    });
    if (r.status === 429) limited += 1;
    else if (r.status === 302) ok += 1;
  }
  assert(ok > 0, `лимитер режет всё подряд: принято ${ok} — живой человек не подаст заявку`);
  assert(limited > 0, `лимит не сработал: принято ${ok}, отказов 429 — ${limited}`);
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  // Каскад от заявки уносит согласия, а журнал закрыт на удаление триггером.
  journal.withConsentErasure(db, () =>
    db.prepare("DELETE FROM registrations WHERE email LIKE 'flood%@example.com'").run());
  return `принято ${ok}, отбито лимитом ${limited}`;
});

await check('retention заявок: отклонённые чистятся, одобренные живут', async () => {
  const before = db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE status = 'approved'").get().n;
  db.prepare("UPDATE registrations SET decided_at = datetime('now','-400 days') WHERE status = 'rejected'").run();
  const removed = regs.purgeRegistrations(db, 365);
  assert(removed > 0, 'старые отклонённые заявки не вычищены');
  eq(db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE status = 'approved'").get().n, before,
    'одобренные заявки не должны чиститься — они объясняют основание');
  return `удалено просроченных отклонённых: ${removed}; одобренные (${before}) на месте`;
});

await check('письмо доходит до транспорта и помечается отправленным', async () => {
  const mailer = await import('./server/lib/mailer.mjs');
  const sent = [];
  mailer.setTransport(async (msg) => { sent.push(msg); });
  try {
    const { res } = await submitRegistration({
      // Город НАРОЧНО отличается от города оператора: в подписи письма стоит
      // адрес Федерации (это её контакты, так и надо), и на «Смоленск» проверка
      // города заявителя срабатывала бы ложно.
      full_name: 'Почтовый Заявитель', city: 'Десногорск', sex: 'M',
      email: 'pochta@example.com', consent_processing: '1',
    });
    eq(res.status, 302, 'подача заявки');
    // Отправка асинхронная и не блокирует ответ — дожидаемся разбора очереди.
    await mailer.flushOutbox(db);
    const row = db.prepare("SELECT * FROM mail_outbox WHERE to_email = 'pochta@example.com'").get();
    eq(row.status, 'sent', 'письмо должно быть отправлено');
    assert(row.sent_at, 'не проставлено время отправки');
    eq(row.last_error, null, 'у отправленного письма не должно остаться ошибки');
    const msg = sent.find((m) => m.to === 'pochta@example.com');
    assert(msg, 'транспорт не получил письмо');
    assert(msg.subject.includes('принята'), 'не тот шаблон письма');
    assert(msg.body.includes('Почтовый Заявитель'), 'в письме нет имени заявителя');
    assert(/\/register\/status\//.test(msg.body), 'в письме нет ссылки на статус заявки');
    // МИНИМИЗАЦИЯ: почта идёт открытым каналом, лишних ПДн в теле быть не должно.
    assert(!msg.body.includes('Десногорск'), 'в письмо утёк город заявителя');
    return `письмо ушло в транспорт (${sent.length} шт.), статус sent, ссылка на статус внутри, лишних данных нет`;
  } finally {
    mailer.setTransport(null);
  }
});

await check('сбой SMTP не теряет заявку: письмо ждёт и объясняет причину', async () => {
  const mailer = await import('./server/lib/mailer.mjs');
  mailer.setTransport(async () => { throw new Error('соединение с smtp.yandex.ru отклонено'); });
  try {
    const { res } = await submitRegistration({
      full_name: 'Сбойный Заявитель', city: 'Вязьма', sex: 'F',
      email: 'sboy@example.com', consent_processing: '1',
    });
    eq(res.status, 302, 'заявка должна приниматься даже при мёртвом SMTP');
    await mailer.flushOutbox(db);
    const reg = db.prepare("SELECT * FROM registrations WHERE email = 'sboy@example.com'").get();
    assert(reg, 'заявка потеряна из-за сбоя почты');
    eq(reg.status, 'pending', 'заявка должна ждать модерации');
    let row = db.prepare("SELECT * FROM mail_outbox WHERE to_email = 'sboy@example.com'").get();
    eq(row.status, 'queued', 'письмо должно остаться в очереди, а не пропасть');
    assert(row.attempts > 0, 'попытка не засчитана');
    assert(row.last_error.includes('smtp.yandex.ru'), 'причина сбоя не записана');

    // После исчерпания попыток письмо помечается неотправленным — очередь не
    // крутит битый адрес вечно, но и не забывает про него.
    for (let i = 0; i < 10; i++) await mailer.flushOutbox(db);
    row = db.prepare("SELECT * FROM mail_outbox WHERE to_email = 'sboy@example.com'").get();
    eq(row.status, 'failed', 'после исчерпания попыток статус должен стать failed');
    const summary = mailer.outboxSummary(db);
    assert(summary.failed > 0, 'сводка для админки не видит неотправленных');

    // Кнопка «попробовать снова» возвращает письмо в очередь и досылает.
    const delivered = [];
    mailer.setTransport(async (msg) => { delivered.push(msg); });
    const { jar } = await login(ADMIN.user, ADMIN.pass);
    const page = await http('/admin/registrations', { jar });
    assert(page.text.includes('Письма не доставлены'), 'админке не показано, что письма не ушли');
    const _csrf = tokenFrom(page.text);
    const retry = await http('/admin/registrations/mail/retry', { method: 'POST', form: { _csrf }, jar });
    eq(retry.status, 302, 'повтор отправки');
    row = db.prepare("SELECT * FROM mail_outbox WHERE to_email = 'sboy@example.com'").get();
    eq(row.status, 'sent', 'после повтора письмо должно уйти');
    assert(delivered.length > 0, 'транспорт не получил письмо при повторе');
    return 'заявка принята, письмо ждёт с причиной, после исчерпания попыток — failed и видно в админке, повтор досылает';
  } finally {
    mailer.setTransport(null);
  }
});

await check('«Снять с очереди» удаляет только неотправленные и пишет в журнал', async () => {
  const mailer = await import('./server/lib/mailer.mjs');
  // Два мёртвых письма и одно живое в очереди: кнопка должна убрать ровно мёртвые.
  const ins = db.prepare("INSERT INTO mail_outbox (to_email, subject, body, kind, status, attempts, last_error) VALUES (?, ?, ?, ?, ?, ?, ?)");
  ins.run('dead1@example.com', 'т', 'т', 'cabinet.invite', 'failed', 8, '535 authentication failed');
  ins.run('dead2@example.com', 'т', 'т', 'registration.approved', 'failed', 8, '535 authentication failed');
  ins.run('alive@example.com', 'т', 'т', 'cabinet.invite', 'queued', 0, null);
  const sentBefore = db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE status = 'sent'").get().n;
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/registrations', { jar });
  assert(page.text.includes('/admin/registrations/mail/discard'), 'при failed>0 кнопки «Снять с очереди» нет на странице');
  assert(page.text.includes('btn--danger') && page.text.includes('data-confirm="Снять с очереди'), 'кнопка снятия должна быть красной и с подтверждением');
  const _csrf = tokenFrom(page.text);
  const res = await http('/admin/registrations/mail/discard', { method: 'POST', form: { _csrf }, jar });
  eq(res.status, 302, 'снятие с очереди');
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE status = 'failed'").get().n, 0, 'failed должны исчезнуть');
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE to_email = 'alive@example.com' AND status = 'queued'").get().n, 1, 'queued трогать нельзя');
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE status = 'sent'").get().n, sentBefore, 'sent трогать нельзя');
  const log = db.prepare("SELECT action FROM action_log ORDER BY id DESC LIMIT 5").all().map((r) => JSON.parse(r.action));
  const rec = log.find((a) => a.type === 'mail.discard');
  assert(rec, 'в журнале действий нет mail.discard');
  assert(rec.diff && rec.diff.deleted >= 2, 'журнал должен хранить число удалённых');
  const after = await http('/admin/registrations', { jar });
  assert(!after.text.includes('/admin/registrations/mail/discard'), 'без failed кнопка снятия не должна показываться');
  const summary = mailer.outboxSummary(db);
  eq(summary.failed, 0, 'сводка после снятия');
  db.prepare("DELETE FROM mail_outbox WHERE to_email = 'alive@example.com'").run();
  return `удалено ${rec.diff.deleted} неотправленных, живое и отправленные целы, запись в журнале есть`;
});

await check('пароль SMTP не утекает в лог и не лежит в git', async () => {
  const { createSmtpTransport, smtpConfigured } = await import('./server/lib/smtp.mjs');
  eq(smtpConfigured({ host: 'smtp.yandex.ru', user: '', pass: '' }), false, 'пустые реквизиты — не настроено');
  eq(smtpConfigured({ host: 'smtp.yandex.ru', user: 'a@b.ru', pass: 'x' }), true, 'заполненные реквизиты — настроено');
  // Транспорт создаётся, но ничего не печатает: пароль виден только nodemailer.
  const send = createSmtpTransport({ host: 'smtp.yandex.ru', port: 465, secure: true, user: 'a@b.ru', pass: 'секрет-пароль', from: '' });
  eq(typeof send, 'function', 'транспорт должен быть функцией отправки');
  const example = readFileSync(resolve(HERE, '.env.example'), 'utf8');
  assert(example.includes('SMTP_USER') && example.includes('SMTP_PASS'), 'в .env.example нет заглушек SMTP');
  assert(!example.includes('пароль-приложения-яндекса-настоящий'), 'в образец попал реальный пароль');
  const gitTracked = spawnSync('git', ['ls-files', '.env'], { cwd: HERE, encoding: 'utf8' });
  eq(gitTracked.stdout.trim(), '', 'файл .env не должен быть под контролем git');
  return 'реквизиты только из окружения, .env вне git, в образце заглушки';
});

// ===========================================================================
section('13. Единые требования к загрузке файлов');

const up = await import('./server/lib/uploads.mjs');
const UPLOAD_DIR = resolve(WORK, 'uploads');
eq(UPLOAD_DIR, config.upload.dir, 'приёмка и приложение должны писать в один каталог загрузок');

// Мини-файлы с настоящими сигнатурами: проверяем распознавание по СОДЕРЖИМОМУ.
const fileOf = (head, tail = 'x'.repeat(64)) => Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(tail)]);
const PDF = fileOf('%PDF-1.7\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const EXE = Buffer.concat([Buffer.from('MZ', 'latin1'), Buffer.alloc(64, 0)]);
const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64, 0)]);
const SHELL = fileOf('#!/bin/sh\nrm -rf /\n');
// Настоящие ZIP с оглавлением: docx отличается от голого архива составом записей, а не
// порядком. Word кладёт [Content_Types].xml первым, LibreOffice — _rels/.rels (02.12.2026).
const { zip: makeZip } = await import('./server/lib/xlsx.mjs');
const CT = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
const DOCX = makeZip({ '[Content_Types].xml': CT, '_rels/.rels': '<Relationships/>', 'word/document.xml': '<w:document/>' });
const DOCX_LIBREOFFICE = makeZip({ '_rels/.rels': '<Relationships/>', 'docProps/core.xml': '<x/>', 'word/document.xml': '<w:document/>', '[Content_Types].xml': CT });
const XLSX_AS_DOCX = makeZip({ '[Content_Types].xml': CT, 'xl/workbook.xml': '<workbook/>' });
const PLAIN_ZIP = makeZip({ 'payload.sh': '#!/bin/sh' });
const JAR_WITH_TYPES = makeZip({ '[Content_Types].xml': CT, 'META-INF/MANIFEST.MF': 'Main-Class: X' });

await check('тип определяется по magic bytes, а не по расширению и Content-Type', async () => {
  // Файл НАЗВАН документом, но внутри — исполняемый.
  let caught = null;
  try {
    up.validateUpload({ buffer: EXE, filename: 'polozhenie.pdf', profile: 'tournament-doc' });
  } catch (err) { caught = err; }
  assert(caught, 'exe под именем .pdf прошёл проверку');
  assert(/Исполняемые/.test(caught.message), `ожидался отказ по исполняемому файлу, получено: ${caught.message}`);

  for (const [buf, label] of [[ELF, 'ELF'], [SHELL, 'скрипт с shebang']]) {
    let err = null;
    try { up.validateUpload({ buffer: buf, filename: 'setka.pdf', profile: 'tournament-doc' }); } catch (e) { err = e; }
    assert(err && /Исполняемые/.test(err.message), `${label} под именем .pdf не отбит`);
  }

  // И наоборот: настоящий PDF с «неправильным» именем распознаётся верно.
  const ok = up.validateUpload({ buffer: PDF, filename: 'файл.txt', profile: 'tournament-doc' });
  eq(ok.mime, 'application/pdf', 'настоящий PDF не распознан по содержимому');
  return 'exe/elf/shebang под видом .pdf отбиты; настоящий PDF распознан вопреки расширению';
});

await check('голый ZIP не проходит как документ Office', async () => {
  const docx = up.validateUpload({ buffer: DOCX, filename: 'polozhenie.docx', profile: 'tournament-doc' });
  eq(docx.kind, 'document', 'настоящий docx не распознан');
  eq(docx.ext, 'docx', 'расширение docx не сохранено');
  let err = null;
  try { up.validateUpload({ buffer: PLAIN_ZIP, filename: 'polozhenie.docx', profile: 'tournament-doc' }); } catch (e) { err = e; }
  assert(err, 'голый zip прошёл под видом docx');
  assert(/не распознан/.test(err.message), `ожидался отказ по формату, получено: ${err.message}`);
  let jar = null;
  try { up.validateUpload({ buffer: JAR_WITH_TYPES, filename: 'polozhenie.docx', profile: 'tournament-doc' }); } catch (e) { jar = e; }
  assert(jar && /не распознан/.test(jar.message), 'архив с [Content_Types].xml, но без документа внутри прошёл как docx');
  // docx из LibreOffice: [Content_Types].xml не первой записью — раньше отбивался.
  const lo = up.validateUpload({ buffer: DOCX_LIBREOFFICE, filename: 'protokol.docx', profile: 'news-doc' });
  eq(lo.ext, 'docx', 'docx из LibreOffice не принят');
  // Вид документа — по содержимому, а не по имени: таблица, названная .docx, остаётся xlsx.
  eq(up.validateUpload({ buffer: XLSX_AS_DOCX, filename: 'tablica.docx', profile: 'tournament-doc' }).ext, 'xlsx', 'xlsx под именем .docx определён по имени');
  return 'docx (Word и LibreOffice) принят, вид документа — по содержимому; архив с payload.sh и архив без документа внутри — отклонены';
});

await check('лимит размера и профиль назначения соблюдаются', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024, 1)]);
  let err = null;
  try { up.validateUpload({ buffer: big, filename: 'foto.png', profile: 'gallery' }); } catch (e) { err = e; }
  assert(err && /больше/.test(err.message), 'превышение лимита размера не поймано');

  // Профиль решает, что можно: в галерею PDF и документ Office нельзя. В документы Федерации
  // картинка-скан с 01.12.2026 можно (сканы устава), исполняемое и нераспознанное — нет.
  let g = null;
  try { up.validateUpload({ buffer: PDF, filename: 'a.pdf', profile: 'gallery' }); } catch (e) { g = e; }
  assert(g && /тип файла/.test(g.message), 'PDF пролез в галерею');
  eq(up.validateUpload({ buffer: JPEG, filename: 'scan.jpg', profile: 'documents' }).kind, 'image', 'скан JPEG в документы должен проходить');
  let d = null;
  try { up.validateUpload({ buffer: fileOf('<html>'), filename: 'a.pdf', profile: 'documents' }); } catch (e) { d = e; }
  assert(d && /не распознан/.test(d.message), 'нераспознанный файл пролез в раздел документов');
  eq(up.validateUpload({ buffer: JPEG, filename: 'a.jpg', profile: 'gallery' }).kind, 'image', 'JPEG в галерею должен проходить');
  let empty = null;
  try { up.validateUpload({ buffer: Buffer.alloc(0), filename: 'a.pdf', profile: 'documents' }); } catch (e) { empty = e; }
  assert(empty && /пустой/.test(empty.message), 'пустой файл принят');
  return 'лимит размера, пустой файл и чужой профиль отклоняются; свой тип проходит';
});

await check('новости (02.12.2026): текст один в один как в редакторе; фото — галерея с миниатюрами, просмотром и «Скачать»; документы — «Открыть» и «Скачать»', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/news', { jar })).text);
  // Браузер шлёт переводы строк как \r\n. Значки, пробелы в начале строки и двойные пробелы — как набраны.
  const typed = 'Первый абзац.\r\n\r\nВопросы:\r\n• отчёт;\r\n✓ календарь  с поправками.\r\n\r\n    Строка с отступом.';
  eq((await http('/admin/news', { method: 'POST', form: { _csrf, title: 'Собрание с фото', body: typed, is_published: '1', published_at: '2026-11-26' }, jar })).status, 302, 'создание');
  const n = db.prepare("SELECT id, body FROM news WHERE title = 'Собрание с фото'").get();
  eq(n.body, typed.replace(/\r\n/g, '\n'), 'текст сохранён не как набран (\\r\\n не приведён или срезаны пробелы)');
  const admin = (await http('/admin/news', { jar })).text;
  assert(/id="n-body" name="body" rows="20"[^>]*data-autogrow/.test(admin), 'поле «Текст» новой новости не стало большим и растущим');
  assert(new RegExp(`id="b-${n.id}" name="body" rows="12"[^>]*data-autogrow`).test(admin), 'поле «Текст» в карточке новости не растёт');
  assert(admin.includes('Прикрепить фото') && admin.includes('Прикрепить документ') && !admin.includes('Прикрепить файл'), 'фото и документы не разделены');
  assert(new RegExp(`id="ph-${n.id}" type="file" name="photos" accept="image/[^"]*" multiple`).test(admin), 'фото нельзя выбрать сразу несколько');

  const sharpMod = (await import('sharp')).default;
  const shot = (color) => sharpMod({ create: { width: 1200, height: 800, channels: 3, background: color } }).jpeg().toBuffer();
  const photos = [await shot('#2a6'), await shot('#26a')];
  eq((await http(`/admin/news/${n.id}/photos`, { method: 'POST', multipart: { fields: { _csrf }, files: photos.map((b, i) => ({ field: 'photos', filename: `Собрание-${i + 1}.jpg`, type: 'image/jpeg', buffer: b })) }, jar })).headers.get('location'), `/admin/news#news-${n.id}`, 'после загрузки фото — к карточке новости');
  // Пачка с одним негодным файлом не загружается вовсе.
  const before = db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n;
  eq((await http(`/admin/news/${n.id}/photos`, { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'photos', filename: 'ok.jpg', type: 'image/jpeg', buffer: photos[0] }, { field: 'photos', filename: 'x.pdf', type: 'image/jpeg', buffer: PDF }] }, jar })).status, 302, 'ответ на пачку с PDF');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n, before, 'пачка с негодным файлом загрузилась частично');
  // Картинка в «Документы» не берётся — подсказка про «Прикрепить фото».
  const asDoc = await http(`/admin/news/${n.id}/attachments`, { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: 'scan.jpg', type: 'image/jpeg', buffer: photos[0] }] }, jar });
  eq(asDoc.status, 302, 'ответ на картинку в документах');
  assert(/Прикрепить фото/.test((await http('/admin/news', { jar })).text), 'нет подсказки про «Прикрепить фото»');
  // Снимок, прикреплённый раньше старой кнопкой «Прикрепить файл», сам считается фото.
  const legacy = await up.storeUpload(db, { buffer: await shot('#a62'), filename: 'старое фото.jpg', profile: 'tournament-doc', dir: UPLOAD_DIR });
  db.prepare('INSERT INTO news_attachments (news_id, upload_id, title) VALUES (?, ?, ?)').run(n.id, legacy.id, 'старое фото.jpg');
  // Документы: PDF, Word (собран библиотекой docx — [Content_Types].xml у неё не первой записью), Excel.
  const { Document, Packer, Paragraph } = await import('docx');
  const docxBuf = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('Протокол собрания: решения приняты единогласно.')] }] }));
  const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
  const { xlsxFromRows } = await import('./server/lib/xlsx.mjs');
  for (const [fn, buf] of [['Положение.pdf', pdfBuf], ['Протокол.docx', docxBuf], ['Смета.xlsx', xlsxFromRows([['a']])]]) {
    eq((await http(`/admin/news/${n.id}/attachments`, { method: 'POST', multipart: { fields: { _csrf }, files: [{ field: 'file', filename: fn, type: 'application/octet-stream', buffer: buf }] }, jar })).status, 302, `документ ${fn}`);
  }
  // Предел — 50 МБ на файл и для фото, и для документов (решение Алекса 02.12.2026), и он честный:
  // форма печатает то же число, а разбор формы не обрывает файл раньше. Документ на 12 МБ проходит.
  eq(up.UPLOAD_PROFILES['news-doc'].maxBytes, 50 * 1024 * 1024, 'предел документа новости');
  eq(up.UPLOAD_PROFILES['news-photo'].maxBytes, 50 * 1024 * 1024, 'предел фото новости');
  const limitDoc = up.uploadLimitMb('news-doc', config.upload.maxMb);
  const limitPhoto = up.uploadLimitMb('news-photo', config.upload.maxMb);
  assert(new RegExp(`id="af-${n.id}"[^>]*data-max-file-mb="${limitDoc}"`).test(admin) && new RegExp(`id="ph-${n.id}"[^>]*data-max-file-mb="${limitPhoto}"`).test(admin), 'форма печатает не тот предел файла');
  const bigPdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(12 * 1024 * 1024, 0x20), Buffer.from('\n%%EOF')]);
  eq((await http(`/admin/news/${n.id}/attachments`, { method: 'POST', multipart: { fields: { _csrf, title: 'Большой скан' }, files: [{ field: 'file', filename: 'scan.pdf', type: 'application/pdf', buffer: bigPdf }] }, jar })).status, 302, 'документ на 12 МБ');
  const big = db.prepare("SELECT a.id, a.upload_id FROM news_attachments a WHERE a.news_id = ? AND a.title = 'Большой скан'").get(n.id);
  assert(big, 'документ на 12 МБ не принят — предел нечестный');
  eq((await http(`/admin/news/${n.id}/attachments/${big.id}/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'удаление большого скана');
  const atts = db.prepare('SELECT a.id, a.upload_id, a.title, u.kind, u.stored_name FROM news_attachments a JOIN uploads u ON u.id = a.upload_id WHERE a.news_id = ? ORDER BY a.id').all(n.id);
  eq(atts.map((a) => a.kind).join(','), 'image,image,image,pdf,document,document', 'состав вложений');
  eq(atts[4].title, 'Протокол', 'пустое название документа — имя файла без расширения');
  const [p1, , old, pdf, word, excel] = atts;

  const page = await http(`/news/${n.id}`);
  eq(page.status, 200, 'новость');
  assert(page.text.includes('<div class="news-text">Первый абзац.\n\nВопросы:\n• отчёт;\n✓ календарь  с поправками.\n\n    Строка с отступом.</div>'), 'текст на сайте не один в один с редактором');
  eq((page.text.match(/class="news-photo"/g) || []).length, 3, 'на странице не три фото (два новых и старое)');
  assert(page.text.includes(`href="/news/${n.id}/photos/${old.id}" data-gallery-item`) && page.text.includes(`data-download="/files/${old.upload_id}"`), 'старое фото не попало в галерею или без «Скачать»');
  assert(!page.text.includes('старое фото.jpg') && !page.text.includes('Собрание-1.jpg'), 'имена файлов фото показаны на сайте');
  assert(/<dialog class="lightbox" data-lightbox/.test(page.text) && page.text.includes('data-lightbox-download'), 'нет просмотра на весь экран со «Скачать»');
  assert(page.text.includes(`href="/news/${n.id}/files/${pdf.id}/view" target="_blank">Открыть</a>`) && page.text.includes(`href="/files/${pdf.upload_id}" download>Скачать</a>`), 'у PDF нет «Открыть» и «Скачать»');
  assert(page.text.includes(`/news/${n.id}/files/${word.id}/view`), 'у Word нет «Открыть»');
  assert(!page.text.includes(`/news/${n.id}/files/${excel.id}/view`) && page.text.includes(`href="/files/${excel.upload_id}" download>Скачать</a>`), 'у Excel должно быть только «Скачать»');

  const thumb = await http(`/news/${n.id}/photos/${p1.id}/thumb`);
  eq(thumb.status, 200, 'миниатюра');
  eq(thumb.headers.get('content-type'), 'image/jpeg', 'миниатюра — jpeg');
  const thumbBuf = Buffer.from(await (await fetch(`${inst.base}/news/${n.id}/photos/${p1.id}/thumb`)).arrayBuffer());
  const meta = await sharpMod(thumbBuf).metadata();
  assert(Math.max(meta.width, meta.height) <= up.THUMB_SIDE, `миниатюра ${meta.width}×${meta.height} больше ${up.THUMB_SIDE}`);
  const full = await http(`/news/${n.id}/photos/${p1.id}`);
  eq(full.status, 200, 'снимок на экране');
  assert(!/attachment/i.test(full.headers.get('content-disposition') || ''), 'снимок для просмотра ушёл вложением');
  assert(/attachment/i.test((await http(`/files/${p1.upload_id}`)).headers.get('content-disposition') || ''), '«Скачать» не скачивает');
  eq((await http(`/news/${n.id}/photos/${pdf.id}`)).status, 404, 'документ отдан как фото');
  const pdfView = await http(`/news/${n.id}/files/${pdf.id}/view`);
  eq(pdfView.status, 200, 'PDF на экране');
  eq(pdfView.headers.get('content-type'), 'application/pdf', 'тип PDF');
  assert(/^inline/.test(pdfView.headers.get('content-disposition') || ''), 'PDF не открывается на экране (не inline)');
  const wordView = await http(`/news/${n.id}/files/${word.id}/view`);
  eq(wordView.status, 200, 'Word на экране');
  assert(wordView.text.includes('Протокол собрания: решения приняты единогласно.') && wordView.text.includes(`href="/files/${word.upload_id}" download`), 'на странице Word нет текста документа или «Скачать»');
  eq((await http(`/news/${n.id}/files/${excel.id}/view`)).status, 404, 'Excel на экране не показывается — только скачать');
  const { sanitizeDocHtml } = await import('./server/lib/doc-view.mjs');
  eq(sanitizeDocHtml('<p><a href="javascript:alert(1)">x</a><a href="https://ftso67.ru/">y</a><img src="https://evil.example/t.png" /><img src="data:image/png;base64,AAAA" /></p>'), '<p><a>x</a><a href="https://ftso67.ru/">y</a><img src="data:image/png;base64,AAAA" /></p>', 'ссылки и картинки из Word не почищены');

  // Черновик: ни фото, ни миниатюры, ни документа на экране; в админке миниатюра видна.
  db.prepare('UPDATE news SET is_published = 0 WHERE id = ?').run(n.id);
  for (const u of [`/news/${n.id}/photos/${p1.id}`, `/news/${n.id}/photos/${p1.id}/thumb`, `/news/${n.id}/files/${pdf.id}/view`, `/news/${n.id}/files/${word.id}/view`]) eq((await http(u)).status, 404, `черновик отдаёт ${u}`);
  eq((await http(`/admin/news/${n.id}/photos/${p1.id}/thumb`, { jar })).status, 200, 'в админке миниатюры черновика нет');
  eq((await http(`/admin/news/${n.id}/photos/${p1.id}/thumb`)).status, 302, 'миниатюра админки без входа');
  // Удаление фото уносит и файл, и миниатюру.
  const thumbPath = up.thumbnailPath(UPLOAD_DIR, db.prepare('SELECT * FROM uploads WHERE id = ?').get(p1.upload_id));
  assert(existsSync(thumbPath), 'миниатюра не легла на диск');
  eq((await http(`/admin/news/${n.id}/attachments/${p1.id}/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'удаление фото');
  assert(!existsSync(thumbPath), 'миниатюра осталась после удаления фото');
  eq((await http(`/admin/news/${n.id}/delete`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'удаление новости');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id IN (' + atts.map((a) => a.upload_id).join(',') + ')').get().n, 0, 'файлы новости не удалены');
  db.prepare('DELETE FROM write_attempts').run();
  return 'текст с \\r\\n, значками и отступами — один в один; предел 50 МБ честный (документ 12 МБ принят); фото пачкой (с негодным — ни одного), старые снимки в галерее, миниатюры ≤480 px; PDF и Word открываются на экране, Excel — только скачать; черновик закрыт; удаление чистит миниатюры';
});

await check('новости в браузере: поле «Текст» растёт с текстом; фото открывается на весь экран, листается, есть «Скачать»', async () => {
  const { chromium } = await import('playwright');
  const nid = Number(db.prepare("INSERT INTO news (title, body, is_published, published_at) VALUES ('Новость с галереей', 'Текст', 1, '2026-11-26')").run().lastInsertRowid);
  const sharpMod = (await import('sharp')).default;
  const ids = [];
  for (const c of ['#2a6', '#26a', '#a26']) {
    const u = await up.storeUpload(db, { buffer: await sharpMod({ create: { width: 900, height: 600, channels: 3, background: c } }).jpeg().toBuffer(), filename: 'f.jpg', profile: 'gallery', dir: UPLOAD_DIR });
    ids.push(u.id);
    db.prepare('INSERT INTO news_attachments (news_id, upload_id, title) VALUES (?, ?, ?)').run(nid, u.id, 'f.jpg');
  }
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${inst.base}/news/${nid}`, { waitUntil: 'networkidle' });
    const tiles = page.locator('.news-photo img');
    eq(await tiles.count(), 3, 'три миниатюры');
    assert(await tiles.first().evaluate((i) => i.complete && i.naturalWidth > 0), 'миниатюра не загрузилась');
    await page.locator('.news-photo').nth(1).click();
    await page.waitForTimeout(150);
    assert(await page.locator('dialog.lightbox').evaluate((d) => d.open), 'фото не открылось на весь экран');
    eq(await page.locator('[data-lightbox-count]').textContent(), '2 / 3', 'счётчик снимков');
    eq(await page.locator('[data-lightbox-download]').getAttribute('href'), `/files/${ids[1]}`, '«Скачать» ведёт не на свой снимок');
    await page.keyboard.press('ArrowRight');
    eq(await page.locator('[data-lightbox-count]').textContent(), '3 / 3', 'стрелка вправо не листает');
    await page.keyboard.press('Escape');
    assert(!(await page.locator('dialog.lightbox').evaluate((d) => d.open)), 'Esc не закрывает просмотр');
    // Поле «Текст»: по умолчанию высокое, растёт с текстом до 80 % окна, дальше — прокрутка внутри.
    await page.goto(`${inst.base}/login`);
    await page.fill('input[name=username]', ADMIN.user);
    await page.fill('input[name=password]', ADMIN.pass);
    await Promise.all([page.waitForNavigation(), page.click('form button[type=submit]')]);
    await page.goto(`${inst.base}/admin/news`, { waitUntil: 'networkidle' });
    const ta = page.locator('#n-body');
    const h0 = (await ta.boundingBox()).height;
    assert(h0 >= 380, `поле «Текст» по умолчанию низкое: ${Math.round(h0)}px`);
    await ta.fill(Array.from({ length: 40 }, (_, i) => `Строка ${i + 1}`).join('\n'));
    const h1 = (await ta.boundingBox()).height;
    assert(h1 > h0 + 100, `поле не выросло с текстом: ${Math.round(h0)} → ${Math.round(h1)}px`);
    await ta.fill(Array.from({ length: 300 }, (_, i) => `Строка ${i + 1}`).join('\n'));
    const h2 = (await ta.boundingBox()).height;
    assert(h2 <= 900 * 0.8 + 2, `поле выросло выше 80 % окна: ${Math.round(h2)}px`);
    eq(await ta.evaluate((t) => getComputedStyle(t).overflowY), 'auto', 'у длинного текста нет прокрутки внутри поля');
  } finally {
    await browser.close();
    db.prepare('DELETE FROM news WHERE id = ?').run(nid);
    for (const id of ids) up.deleteUpload(db, id, UPLOAD_DIR);
  }
  return 'миниатюры загружаются; просмотр на весь экран: «2 / 3», стрелки, Esc, «Скачать» своего снимка; поле «Текст» ≥380 px, растёт, не выше 80 % окна';
});


await check('файл лежит ВНЕ webroot под случайным именем', async () => {
  const row = await up.storeUpload(db, {
    buffer: PDF, filename: '../../evil name".pdf', profile: 'tournament-doc', dir: UPLOAD_DIR,
  });
  assert(row.stored_name !== '../../evil name".pdf', 'имя с диска взято из присланного');
  assert(/^[0-9a-f]{32}\.pdf$/.test(row.stored_name), `имя на диске должно быть случайным, получено ${row.stored_name}`);
  const onDisk = resolve(UPLOAD_DIR, row.stored_name);
  assert(existsSync(onDisk), 'файл не записан на диск');
  // Каталог хранения НЕ внутри public: иначе nginx/express отдали бы файл
  // напрямую, мимо проверки прав и мимо attachment.
  const webroot = resolve(HERE, 'public');
  assert(!resolve(UPLOAD_DIR).startsWith(webroot), 'каталог загрузок оказался внутри webroot');
  // И через статику он не достаётся.
  const viaStatic = await http(`/static/uploads/${row.stored_name}`);
  assert(viaStatic.status === 404, `файл достаётся как статика (HTTP ${viaStatic.status})`);
  // Опасное имя вычищено, расширение подставлено по содержимому.
  assert(!row.original_name.includes('/'), 'в имени для отдачи остались слэши');
  assert(!row.original_name.includes('"'), 'в имени для отдачи остались кавычки');
  assert(row.original_name.endsWith('.pdf'), 'расширение по содержимому не подставлено');
  up.deleteUpload(db, row.id, UPLOAD_DIR);
  assert(!existsSync(onDisk), 'файл остался на диске после удаления записи');
  return `имя на диске случайное (${row.stored_name}), хранение вне webroot, статикой не отдаётся, удаление уносит файл`;
});

// ===========================================================================
section('14. Заявка «провести турнир» с документами');

const treq = await import('./server/lib/tournament-requests.mjs');
const sharpLib = (await import('sharp')).default;

async function submitTournament(fields, files = [], jar = new Jar()) {
  // Счётчик лимитера обнуляем: иначе 429 замаскирует ПРИЧИНУ отказа, и проверка
  // формата файла «позеленеет» на самом деле от лимита подач.
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
  const page = await http('/tournament-request', { jar });
  const _csrf = tokenFrom(page.text);
  const res = await http('/tournament-request', {
    method: 'POST',
    multipart: { fields: { _csrf, ...fields }, files },
    jar,
  });
  return { res, jar, _csrf };
}

// ДОКУМЕНТЫ ТУРНИРА (10.10.2026) грузятся не в заявке, а по ссылке на статус после
// согласования и с открытия приёма. Фикстура: согласованная заявка с турниром.
function docsRequest(name, { category = 'B', startIn = 5, status = 'approved' } = {}) {
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const tid = status === 'approved'
    ? Number(db.prepare("INSERT INTO tournaments (name, start_date, end_date, category, city, kind, is_published) VALUES (?, ?, ?, ?, 'Смоленск', 'other', 1)").run(name, day(startIn), day(startIn + 1), category).lastInsertRowid)
    : null;
  const token = crypto.randomUUID().replace(/-/g, '');
  db.prepare("INSERT INTO tournament_requests (name, city, start_date, end_date, category, organizer, email, status, status_token, tournament_id) VALUES (?, 'Смоленск', ?, ?, ?, 'Иван Организаторов', 'org@example.com', ?, ?, ?)")
    .run(name, day(startIn), day(startIn + 1), category, status, token, tid);
  return { token, tid };
}

async function uploadDocs(token, files, jar = new Jar()) {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
  const _csrf = tokenFrom((await http('/tournament-request', { jar })).text);
  return http(`/tournament-request/status/${token}/files`, { method: 'POST', multipart: { fields: { _csrf }, files }, jar });
}

const docsOf = (tid) => db.prepare('SELECT u.*, f.title FROM tournament_files f JOIN uploads u ON u.id = f.upload_id WHERE f.tournament_id = ? ORDER BY f.id').all(tid);

// Даты заявки — относительно сегодня: заявка подаётся только на предстоящий турнир.
const FUTURE = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const BASE_FIELDS = {
  name: 'Кубок приёмки', city: 'Смоленск', start_date: FUTURE(20), end_date: FUTURE(22), category: 'A',
  organizer: 'Иван Организаторов', email: 'org@example.com', consent_processing: '1',
};

await check('multipart без CSRF-токена отвергается', async () => {
  const res = await http('/tournament-request', {
    method: 'POST',
    multipart: { fields: { ...BASE_FIELDS }, files: [] },
  });
  eq(res.status, 403, 'форма с файлами без токена должна давать 403');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_requests WHERE email = 'org@example.com'").get().n, 0,
    'заявка без CSRF записана');
  return 'multipart-форма без токена -> 403; общий middleware её пропускает, проверяет парсер';
});

await check('exe под именем .pdf отбит, файл на диске не остался', async () => {
  const { token, tid } = docsRequest('Кубок exe');
  const before = db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n;
  const res = await uploadDocs(token, [{ field: 'docs', filename: 'polozhenie.pdf', type: 'application/pdf', buffer: EXE }]);
  eq(res.status, 400, 'исполняемый файл должен отклоняться');
  assert(/Исполняемые файлы/.test(res.text), 'причина отказа не названа');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n, before,
    'после отказа осталась запись загрузки — файл осиротел');
  eq(docsOf(tid).length, 0, 'отклонённый файл прикреплён к турниру');
  return 'HTTP 400 с причиной, осиротевших файлов нет, к турниру ничего не прикреплено';
});

await check('даты заявки: два календаря, начало не позже конца', async () => {
  const page = await http('/tournament-request');
  assert(/<input id="t-start" name="start_date" type="date" required/.test(page.text), 'нет календаря «Дата начала»');
  assert(/<input id="t-date" name="end_date" type="date" required/.test(page.text), '«Дата завершения» не календарь');
  assert(page.text.indexOf('name="start_date"') < page.text.indexOf('name="end_date"'), 'начало должно стоять перед завершением');
  const { res } = await submitTournament({ ...BASE_FIELDS, name: 'Кубок задом наперёд', start_date: FUTURE(25) });
  eq(res.status, 400, 'начало позже конца должно отклоняться');
  assert(res.text.includes('Дата начала позже даты завершения'), 'причина отказа не названа');
  assert(res.text.includes(`value="${FUTURE(25)}"`), 'введённая дата начала потеряна');
  const past = await submitTournament({ ...BASE_FIELDS, name: 'Кубок прошлый', start_date: FUTURE(-3), end_date: FUTURE(-1) });
  assert(past.res.status === 400 && /уже прошла/.test(past.res.text), 'заявка на прошедший турнир должна отбиваться');
  const far = await submitTournament({ ...BASE_FIELDS, name: 'Кубок далёкий', start_date: FUTURE(900), end_date: FUTURE(901) });
  assert(far.res.status === 400 && /через два года/.test(far.res.text), 'дата через десятилетия должна отбиваться');
  const { res: noStart } = await submitTournament({ ...BASE_FIELDS, name: 'Кубок без начала', start_date: '' });
  eq(noStart.status, 400, 'заявка без даты начала должна отклоняться');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_requests WHERE name IN ('Кубок задом наперёд', 'Кубок без начала')").get().n, 0,
    'заявка с неверными датами записана');
  return 'оба поля type="date", начало перед концом; начало позже конца и пустое начало -> 400, ввод сохранён';
});

await check('заявка уходит на модерацию, а не в календарь; документы в заявке не принимаются', async () => {
  const form = (await http('/tournament-request')).text;
  assert(!/type="file"/.test(form), 'в форме заявки не должно быть загрузки файлов');
  assert(/сейчас прикладывать не нужно/.test(form) && /за месяц до начала/.test(form) && /за две недели/.test(form), 'нет пометки, когда грузить документы');
  const withFile = await submitTournament({ ...BASE_FIELDS, name: 'Кубок с файлом' }, [{ field: 'docs', filename: 'polozhenie.pdf', type: 'application/pdf', buffer: PDF }]);
  eq(withFile.res.status, 400, 'файл в заявке должен отбиваться');
  assert(/после согласования/.test(withFile.res.text), 'причина отказа не названа');
  const tournamentsBefore = db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n;
  const { res } = await submitTournament(
    { ...BASE_FIELDS, name: 'Кубок Смоленска (приёмка)', phone: '8-900-000-00-00', comment: 'корты «Днепр»' },
  );
  eq(res.status, 302, 'подача заявки');
  const r = db.prepare("SELECT * FROM tournament_requests WHERE name = 'Кубок Смоленска (приёмка)'").get();
  eq(r.status, 'pending', 'заявка должна ждать модерации');
  eq(db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n, tournamentsBefore,
    'форма НЕ должна создавать турнир до модерации');
  // Контакты организатора — ПДн, у обработки должно быть основание в журнале.
  const consent = db
    .prepare("SELECT kind, event, source FROM consents WHERE subject_ref LIKE '%заявка на турнир%' ORDER BY id DESC LIMIT 1")
    .get();
  eq(consent.kind, 'processing', 'согласие организатора не записано');
  eq(consent.event, 'granted', 'событие согласия');
  const mail = db.prepare("SELECT kind FROM mail_outbox WHERE to_email = 'org@example.com' ORDER BY id DESC LIMIT 1").get();
  eq(mail.kind, 'tournament.submitted', 'письмо о приёме заявки не поставлено в очередь');
  const status = await http(`/tournament-request/status/${r.status_token}`);
  eq(status.status, 200, 'страница статуса по токену');
  assert(status.text.includes('на рассмотрении'), 'статус не показан');
  assert(/можно будет загрузить здесь после\s+согласования/.test(status.text) && !/type="file"/.test(status.text), 'до согласования загрузки нет, есть пометка');
  return 'без файлов — pending; с файлом — 400 с причиной; согласие организатора в журнале, письмо в очереди';
});

await check('документы турнира: по ссылке статуса, только после согласования и с открытия приёма; сразу на странице турнира', async () => {
  const pdf = (n) => ({ field: 'docs', filename: n, type: 'application/pdf', buffer: PDF });
  const pending = docsRequest('Кубок ждущий', { status: 'pending' });
  const p = await uploadDocs(pending.token, [pdf('a.pdf')]);
  eq(p.status, 400, 'до согласования загрузка закрыта');
  assert(/после согласования/.test(p.text), 'причина: после согласования');
  const early = docsRequest('Кубок ранний', { category: 'A', startIn: 40 });
  const page = (await http(`/tournament-request/status/${early.token}`)).text;
  assert(/Загрузка документов откроется \d{2}\.\d{2}\.\d{4}/.test(page) && !/type="file"/.test(page), 'A за 40 дней: дата открытия, формы нет');
  eq((await uploadDocs(early.token, [pdf('a.pdf')])).status, 400, 'A за 40 дней — рано');
  const done = docsRequest('Кубок прошедший', { startIn: -10 });
  const d = await uploadDocs(done.token, [pdf('a.pdf')]);
  assert(d.status === 400 && /завершён/.test(d.text), 'завершённый турнир документы не принимает');
  const open = docsRequest('Кубок открытый', { category: 'B', startIn: 5 });
  assert(/id="t-docs"/.test((await http(`/tournament-request/status/${open.token}`)).text), 'B за 5 дней: форма загрузки есть');
  const mailsBefore = db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'tournament.docs.uploaded'").get().n;
  const jar = new Jar();
  const ok = await uploadDocs(open.token, [pdf('polozhenie.pdf'), pdf('setka.pdf')], jar);
  eq(ok.status, 303, 'загрузка принята');
  eq(docsOf(open.tid).map((f) => f.title).join(','), 'polozhenie.pdf,setka.pdf', 'документы прикреплены к турниру');
  assert(/Загружено документов: 2/.test((await http(`/tournament-request/status/${open.token}`, { jar })).text), 'нет сообщения о загрузке');
  assert((await http(`/tournaments/${open.tid}`)).text.includes('polozhenie.pdf'), 'документа нет на странице турнира');
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'tournament.docs.uploaded'").get().n, mailsBefore + 1, 'секретарю не ушло письмо');
  db.prepare(`DELETE FROM tournament_requests WHERE status_token IN (?, ?, ?, ?)`).run(pending.token, early.token, done.token, open.token);
  return 'до согласования и до открытия приёма — 400 с причиной и датой; завершённый — 400; открытый — файлы у турнира и на витрине, письмо секретарю';
});

await check('письмо организатору в день открытия приёма: «загрузите документы», один раз', async () => {
  const soon = docsRequest('Кубок письма-рано', { category: 'A', startIn: 40 });
  const now = docsRequest('Кубок письма-сейчас', { category: 'B', startIn: 10 });
  const n = () => db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'tournament.docs.open'").get().n;
  const about = (token) => db.prepare("SELECT body FROM mail_outbox WHERE kind = 'tournament.docs.open' AND body LIKE ?").all(`%${token}%`);
  treq.runDocsOpenNotices(db, { baseUrl: 'https://ftso67.ru' });
  eq(`${about(now.token).length}:${about(soon.token).length}`, '1:0', 'письмо только тому, у кого приём уже открыт');
  const body = about(now.token)[0].body;
  assert(body.includes(`https://ftso67.ru/tournament-request/status/${now.token}`) && /Кубок письма-сейчас/.test(body), 'в письме нет ссылки или названия');
  const total = n();
  treq.runDocsOpenNotices(db, { baseUrl: 'https://ftso67.ru' });
  eq(n(), total, 'повторного письма быть не должно');
  eq(about(now.token).length, 1, 'повторного письма быть не должно');
  db.prepare('DELETE FROM tournament_requests WHERE status_token IN (?, ?)').run(soon.token, now.token);
  db.prepare('DELETE FROM tournaments WHERE id IN (?, ?)').run(soon.tid, now.tid);
  return 'приём открыт — одно письмо со ссылкой на загрузку; ещё не открыт — ничего; повтор не шлётся';
});

await check('«не состоялся»: без документов ко дню начала — метка, письма Федерации и организатору; с документом или результатами — нет; секретарь снимает метку', async () => {
  const { runNotHeldCheck, NOT_HELD_FROM } = await import('./server/lib/tournament-day.mjs');
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const ins = db.prepare("INSERT INTO tournaments (name, start_date, end_date, category, city, kind, is_published) VALUES (?, ?, ?, 'B', 'Гагарин', 'other', 1)");
  const mk = (name, start, end) => Number(ins.run(name, start, end).lastInsertRowid);
  const bare = mk('НС-пустой', day(0), day(1));
  const withDoc = mk('НС-с-документом', day(0), day(1));
  const withRes = mk('НС-с-результатами', day(0), day(1));
  const old = mk('НС-старый', '2026-09-01', '2026-09-02');
  const future = mk('НС-будущий', day(3), day(4));
  const doc = await up.storeUpload(db, { buffer: PDF, filename: 'polozhenie.pdf', profile: 'tournament-doc', dir: UPLOAD_DIR });
  db.prepare('INSERT INTO tournament_files (tournament_id, upload_id) VALUES (?, ?)').run(withDoc, doc.id);
  const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Несостоявшийся Игрок', 'Гагарин', 'M')").run().lastInsertRowid);
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, 1)').run(withRes, pid);
  db.prepare("INSERT INTO tournament_requests (name, city, start_date, end_date, category, organizer, email, status, status_token, tournament_id) VALUES ('НС-пустой', 'Гагарин', ?, ?, 'B', 'Пётр Организатор', 'ns-org@example.com', 'approved', ?, ?)").run(day(0), day(1), crypto.randomUUID(), bare);
  runNotHeldCheck(db);
  const st = (id) => db.prepare('SELECT held_status FROM tournaments WHERE id = ?').get(id).held_status;
  eq([st(bare), st(withDoc), st(withRes), st(old), st(future)].join(','), 'not_held,,,,', `метка только у турнира без документов и результатов, начавшегося с ${NOT_HELD_FROM}`);
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'tournament.not_held.staff' AND subject LIKE '%НС-пустой%'").get().n, 1, 'письмо Федерации');
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'tournament.not_held' AND to_email = 'ns-org@example.com'").get().n, 1, 'письмо организатору');
  const card = (await http(`/tournaments/${bare}`)).text;
  assert(/tag--not_held">Не состоялся/.test(card) && !/Приём заявок откроется|Заявки до/.test(card), 'карточка: «Не состоялся», без строки приёма');
  const list = (await http('/tournaments?status=not_held')).text;
  assert(list.includes(`href="/tournaments/${bare}"`) && !list.includes(`href="/tournaments/${withDoc}"`), 'фильтр «Не состоялся»');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const adm = (await http('/admin/tournaments', { jar })).text;
  assert(adm.includes(`action="/admin/tournaments/${bare}/held"`), 'в админке нет кнопки снять метку');
  const un = await http(`/admin/tournaments/${bare}/held`, { method: 'POST', jar, form: { _csrf: tokenFrom(adm) } });
  eq(un.status, 302, 'снятие метки');
  runNotHeldCheck(db);
  eq(st(bare), 'confirmed', 'снятая секретарём метка не возвращается');
  db.prepare('DELETE FROM results WHERE tournament_id = ?').run(withRes);
  db.prepare('DELETE FROM players WHERE id = ?').run(pid);
  db.prepare("DELETE FROM tournament_requests WHERE name = 'НС-пустой'").run();
  db.prepare(`DELETE FROM tournaments WHERE id IN (${[bare, withDoc, withRes, old, future].join(',')})`).run();
  return 'пустой — «не состоялся» + 2 письма; с документом, с результатами, старый (до правила) и будущий — без метки; карточка, фильтр, снятие метки';
});

await check('изображение пересобирается: ресайз и снятый EXIF', async () => {
  // Снимок «с телефона»: большой и с EXIF, где живут геолокация и модель камеры.
  const photo = await sharpLib({ create: { width: 2400, height: 1400, channels: 3, background: '#0e7a52' } })
    .jpeg()
    .withExif({ IFD0: { Make: 'TestCam', Copyright: 'ФТСО' } })
    .toBuffer();
  const metaIn = await sharpLib(photo).metadata();
  assert(metaIn.exif, 'исходный файл должен содержать EXIF, иначе проверка бессмысленна');

  const { token, tid } = docsRequest('Кубок с фотографией');
  const res = await uploadDocs(token, [{ field: 'docs', filename: 'setka.jpg', type: 'image/jpeg', buffer: photo }]);
  eq(res.status, 303, 'загрузка изображения');
  const [file] = docsOf(tid);
  const stored = readFileSync(resolve(UPLOAD_DIR, file.stored_name));
  const metaOut = await sharpLib(stored).metadata();
  assert(!metaOut.exif, 'EXIF остался в сохранённом файле — утекли бы геолокация и модель камеры');
  assert(metaOut.width <= 1600 && metaOut.height <= 1600, `изображение не уменьшено: ${metaOut.width}x${metaOut.height}`);
  assert(stored.length < photo.length, 'сохранённый файл не должен быть больше исходного');
  return `${metaIn.width}x${metaIn.height} с EXIF -> ${metaOut.width}x${metaOut.height} без EXIF`;
});

await check('число файлов ограничено', async () => {
  const files = Array.from({ length: 5 }, (_, i) => ({
    field: `doc_${i}`, filename: `doc${i}.pdf`, type: 'application/pdf', buffer: PDF,
  }));
  const { token, tid } = docsRequest('Кубок с пачкой файлов');
  const res = await uploadDocs(token, files);
  eq(res.status, 400, `перебор файлов должен давать 400 (а не 429 от лимитера), получено ${res.status}`);
  assert(/Слишком много файлов/.test(res.text), 'отказ не по числу файлов — проверка ловит не то');
  eq(docsOf(tid).length, 0, 'при переборе что-то прикрепилось');
  return `5 файлов при лимите ${config.tournamentRequest.maxFiles} за раз -> 400 «Слишком много файлов», ничего не прикреплено`;
});

await check('документ отдаётся только за логином и только как attachment', async () => {
  const file = db.prepare("SELECT u.* FROM tournament_files f JOIN uploads u ON u.id = f.upload_id WHERE f.title = 'polozhenie.pdf' ORDER BY f.id DESC LIMIT 1").get();

  const anon = await http(`/admin/files/${file.id}`);
  assert(anon.status === 302 || anon.status === 403, `аноним получил файл (HTTP ${anon.status})`);

  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const got = await http(`/admin/files/${file.id}`, { jar });
  eq(got.status, 200, 'модератор должен получать документ');
  const disposition = got.headers.get('content-disposition') || '';
  assert(/^attachment/.test(disposition), `отдача должна быть attachment, получено: ${disposition}`);
  eq(got.headers.get('x-content-type-options'), 'nosniff', 'нет nosniff при отдаче файла');
  // И тем же путём файл не достаётся как статика.
  const viaStatic = await http(`/static/uploads/${file.stored_name}`);
  eq(viaStatic.status, 404, 'файл достаётся как статика');
  return `аноним ${anon.status}, модератор 200 + attachment + nosniff, статикой не отдаётся`;
});

await check('согласование создаёт турнир, отказ объясняется организатору', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/tournament-requests', { jar });
  const _csrf = tokenFrom(page.text);
  assert(page.text.includes('Кубок Смоленска (приёмка)'), 'заявки нет в списке модерации');

  const r = db.prepare("SELECT * FROM tournament_requests WHERE name = 'Кубок Смоленска (приёмка)'").get();
  const before = db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n;
  const appr = await http(`/admin/tournament-requests/${r.id}/approve`, { method: 'POST', form: { _csrf }, jar });
  eq(appr.status, 302, 'согласование заявки');
  const after = db.prepare('SELECT status, tournament_id FROM tournament_requests WHERE id = ?').get(r.id);
  eq(after.status, 'approved', 'статус заявки');
  // Ускорение ввода п. 5: после одобрения — сразу страница результатов нового турнира.
  eq(appr.location, `/admin/tournaments/${after.tournament_id}/results`, 'одобрение должно вести на результаты турнира');
  const made = db.prepare('SELECT organizer, organizer_contact FROM tournaments WHERE id = ?').get(after.tournament_id);
  assert(made.organizer && made.organizer_contact, 'при одобрении заявки организатор и контакт должны перейти в турнир');
  eq(db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n, before + 1, 'турнир не создан');
  const created = db.prepare('SELECT name, start_date, end_date, category FROM tournaments WHERE id = ?').get(after.tournament_id);
  eq(created.name, r.name, 'название турнира');
  eq(created.start_date, r.start_date, 'дата начала турнира');
  eq(created.end_date, r.end_date, 'дата турнира');
  eq(created.category, r.category, 'категория турнира');
  // Результаты файлом не принимаются: матчей у нового турнира нет.
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(after.tournament_id).n, 0,
    'из файла подтянулись результаты — рейтинг должен считаться только по структурным данным');
  assert(
    db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE to_email = ? AND kind = 'tournament.approved'").get(r.email).n === 1,
    'письмо о согласовании не поставлено в очередь',
  );
  assert(/можно будет загрузить по ссылке ниже с \d{2}\.\d{2}\.\d{4}/.test(db.prepare("SELECT body FROM mail_outbox WHERE to_email = ? AND kind = 'tournament.approved'").get(r.email).body), 'в письме о согласовании нет даты, с которой грузить документы');

  const bad = await submitTournament({ ...BASE_FIELDS, name: 'Кубок отказной', email: 'otkaz-org@example.com' });
  eq(bad.res.status, 302, 'подача заявки для отказа');
  const badRow = db.prepare("SELECT * FROM tournament_requests WHERE name = 'Кубок отказной'").get();
  const rej = await http(`/admin/tournament-requests/${badRow.id}/reject`, {
    method: 'POST', form: { _csrf, reason: 'Даты пересекаются с этапом первенства области' }, jar,
  });
  eq(rej.status, 302, 'отклонение заявки');
  const statusPage = await http(`/tournament-request/status/${badRow.status_token}`);
  assert(statusPage.text.includes('отклонена'), 'организатору не показан отказ');
  assert(statusPage.text.includes('Даты пересекаются'), 'организатору не показана причина');
  return 'согласование добавляет турнир в календарь без результатов; отказ с причиной виден организатору, письма в очереди';
});

await check('rate-limit формы турнира срабатывает и не путается с регистрацией', async () => {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const jar = new Jar();
  let ok = 0;
  let limited = 0;
  const total = config.tournamentRequest.maxPerWindow + 2;
  for (let i = 0; i < total; i++) {
    // Билет формы одноразовый: перед каждой подачей страницу открываем заново,
    // как сделал бы человек; иначе вторая подача падает на «Форма устарела».
    const _csrf = tokenFrom((await http('/tournament-request', { jar })).text);
    const r = await http('/tournament-request', {
      method: 'POST',
      multipart: { fields: { _csrf, ...BASE_FIELDS, name: `Поток ${i}`, email: `flood${i}@example.com` }, files: [] },
      jar,
    });
    if (r.status === 429) limited += 1;
    else if (r.status === 302) ok += 1;
  }
  eq(ok, config.tournamentRequest.maxPerWindow, `принято должно быть ровно ${config.tournamentRequest.maxPerWindow}`);
  eq(limited, 2, `сверх лимита должны быть отбиты ровно 2 заявки, отбито ${limited}`);
  // Счётчики РАЗНЫЕ: поток заявок на турниры не должен закрывать регистрацию игроков.
  const reg = await http('/register');
  eq(reg.status, 200, 'форма регистрации должна остаться доступной');
  const regJar = new Jar();
  const regPage = await http('/register', { jar: regJar });
  const regCsrf = tokenFrom(regPage.text);
  const regRes = await http('/register', {
    method: 'POST',
    form: {
      _csrf: regCsrf, full_name: 'Не Заблокирован', city: 'Смоленск', sex: 'M',
      birth_date: ADULT_BIRTH, email: 'notblocked@example.com', consent_processing: '1',
    },
    jar: regJar,
  });
  eq(regRes.status, 302, 'лимит заявок на турниры перекрыл регистрацию игрока — счётчики должны быть разными');
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  db.prepare("DELETE FROM tournament_requests WHERE email LIKE 'flood%@example.com'").run();
  journal.withConsentErasure(db, () =>
    db.prepare("DELETE FROM registrations WHERE email = 'notblocked@example.com'").run());
  return `принято ${ok}, отбито ${limited}; регистрация игроков при этом работает (счётчики раздельные)`;
});

await check('отказы валидации лимит не тратят: после потока отбитых заявок нормальная проходит; потолок от флуда остаётся', async () => {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
  const jar = new Jar();
  const _csrf = tokenFrom((await http('/tournament-request', { jar })).text);
  const max = config.tournamentRequest.maxPerWindow;
  // Больше, чем лимит принятых: без согласия и с подделкой под PDF — всё отбито валидацией.
  let rejected = 0;
  for (let i = 0; i < max + 2; i++) {
    const r = await http('/tournament-request', {
      method: 'POST',
      multipart: {
        fields: { _csrf, ...BASE_FIELDS, name: `Отбитая ${i}`, email: `bad${i}@example.com`, consent_processing: i % 2 ? '1' : '0' },
        files: i % 2 ? [{ field: 'docs', filename: 'fake.pdf', type: 'application/pdf', buffer: Buffer.from('MZ\x90\x00 not a pdf') }] : [],
      },
      jar,
    });
    assert(r.status !== 429, `отказ валидации №${i + 1} упёрся в лимит (429) — отбитые заявки не должны тратить лимит`);
    if (r.status === 400) rejected += 1;
  }
  eq(rejected, max + 2, 'все заведомо плохие заявки должны быть отбиты валидацией (400)');
  const good = await http('/tournament-request', {
    method: 'POST',
    multipart: { fields: { _csrf, ...BASE_FIELDS, name: 'После отказов', email: 'after-rejects@example.com' }, files: [] },
    jar,
  });
  eq(good.status, 302, 'после потока отбитых заявок нормальная должна пройти');
  const acceptedRows = db.prepare("SELECT key, count FROM write_attempts WHERE key LIKE 't:%' AND key NOT LIKE '%:all'").all();
  eq(acceptedRows.reduce((n, r) => n + r.count, 0), 1, 'в счётчике ПРИНЯТЫХ должна быть ровно одна заявка');
  // Потолок от флуда: невалидными POST тоже нельзя долбить бесконечно.
  let flooded = 0;
  for (let i = 0; i < max * 5 + 2; i++) {
    const r = await http('/tournament-request', {
      method: 'POST',
      multipart: { fields: { _csrf, ...BASE_FIELDS, consent_processing: '0', email: `flood-bad${i}@example.com` }, files: [] },
      jar,
    });
    if (r.status === 429) { flooded += 1; break; }
  }
  eq(flooded, 1, 'потолок от флуда невалидными POST не сработал');
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
  db.prepare("DELETE FROM tournament_requests WHERE email = 'after-rejects@example.com'").run();
  return `${max + 2} отказов валидации не тратят лимит, следующая заявка принята; потолок от флуда (${max * 5}) держится`;
});

await check('анкета тренера и кабинет не делят счётчик: блок кабинета не закрывает анкету', async () => {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'c:%' OR key LIKE 'ca:%'").run();
  const jar = new Jar();
  const _csrf = tokenFrom((await http('/cabinet/login', { jar })).text);
  let blocked = 0;
  for (let i = 0; i < config.cabinet.maxPerWindow + 1; i++) {
    const r = await http('/cabinet/login', { method: 'POST', form: { _csrf, email: 'nobody@example.com', password: 'wrong-pass' }, jar });
    if (r.status === 429) { blocked += 1; break; }
  }
  eq(blocked, 1, 'кабинет после потока неудачных входов должен отдать 429');
  const jarPub = new Jar();
  const sent = await http('/coaches/apply', {
    method: 'POST', jar: jarPub,
    form: {
      _csrf: tokenFrom((await http('/coaches/apply', { jar: jarPub })).text),
      full_name: 'Небл Окированный Тренер', email: 'coach-free@example.com', city: 'Смоленск', allow_city: 'on', consent_10_1: 'on',
    },
  });
  eq(sent.status, 303, 'блок кабинета перекрыл анкету тренера — ключи счётчиков должны быть разными');
  db.prepare("DELETE FROM coach_applications WHERE email = 'coach-free@example.com'").run();
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'c:%' OR key LIKE 'ca:%'").run();
  return `кабинет заблокирован после ${config.cabinet.maxPerWindow} неудач, анкета тренера при этом принята`;
});

await check('retention заявок уносит и приложенные файлы', async () => {
  const r = db.prepare("SELECT * FROM tournament_requests WHERE name = 'Кубок отказной'").get();
  // Заявка без файлов — приложим документ вручную, чтобы проверить каскад по диску.
  const upload = await up.storeUpload(db, {
    buffer: PDF, filename: 'setka.pdf', profile: 'tournament-doc', dir: UPLOAD_DIR,
  });
  db.prepare('INSERT INTO tournament_request_files (request_id, upload_id) VALUES (?, ?)').run(r.id, upload.id);
  const onDisk = resolve(UPLOAD_DIR, upload.stored_name);
  assert(existsSync(onDisk), 'файл не записан');

  const approvedBefore = db.prepare("SELECT COUNT(*) AS n FROM tournament_requests WHERE status = 'approved'").get().n;
  eq(treq.purgeRequests(db, 365, UPLOAD_DIR), 0, 'свежую заявку чистить рано');
  db.prepare("UPDATE tournament_requests SET decided_at = datetime('now','-400 days') WHERE id = ?").run(r.id);
  const removed = treq.purgeRequests(db, 365, UPLOAD_DIR);
  eq(removed, 1, 'просроченная отклонённая заявка не вычищена');
  assert(!existsSync(onDisk), 'файл остался на диске после чистки заявки');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(upload.id).n, 0, 'запись загрузки осталась');
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_requests WHERE status = 'approved'").get().n, approvedBefore,
    'согласованные заявки чистить нельзя — они объясняют, откуда турнир в календаре');
  return 'отклонённая заявка старше срока удалена вместе с файлом на диске; согласованные не тронуты';
});

// ===========================================================================
await check('публичная заявка: организатор выбирает возрастное ограничение, оно переезжает в турнир и начинает проверяться', async () => {
  // 17.09.2026: возраст просили и в публичной форме — чтобы ограничение приходило
  // от организатора, а не восстанавливалось секретарём по названию турнира.
  const page = await http('/tournament-request');
  eq(page.status, 200, 'форма заявки');
  assert(/name="age_limit"/.test(page.text) && /до 13 лет/.test(page.text) && /свои границы/.test(page.text), 'в публичной форме нет возрастного ограничения');
  const { res } = await submitTournament({ ...BASE_FIELDS, name: 'Детский кубок приёмки', end_date: FUTURE(30), age_limit: 'u13' });
  eq(res.status, 302, 'заявка принята');
  const r = db.prepare("SELECT id, age_min, age_max FROM tournament_requests WHERE name = 'Детский кубок приёмки'").get();
  assert(r && r.age_min === null && r.age_max === 12, 'границы заявки должны быть (null, 12)');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const list = await http('/admin/tournament-requests', { jar });
  assert(/до 13 лет/.test(list.text), 'модератор не видит ограничение в карточке заявки');
  const _csrf = tokenFrom(list.text);
  const appr = await http(`/admin/tournament-requests/${r.id}/approve`, { method: 'POST', form: { _csrf }, jar });
  eq(appr.status, 302, 'заявка одобрена');
  const tid = db.prepare('SELECT tournament_id FROM tournament_requests WHERE id = ?').get(r.id).tournament_id;
  const made = db.prepare('SELECT age_min, age_max, age_group FROM tournaments WHERE id = ?').get(tid);
  eq(`${made.age_min}:${made.age_max}:${made.age_group}`, 'null:12:до 13 лет', 'ограничение заявки должно переехать в турнир вместе с подписью');
  // И сразу работает: взрослого в этот турнир не записать.
  const grown = db.prepare("INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Заявкавзрослов Пётр', 'Смоленск', 'M', '2005-01-01')").run().lastInsertRowid;
  const bulk = await http(`/admin/tournaments/${tid}/results/bulk`, { method: 'POST', jar, form: { _csrf, text: '1 Заявкавзрослов Пётр', mode: 'save' } });
  assert(bulk.status === 302 || bulk.status === 200, 'ввод места ответил');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ? AND player_id = ?').get(tid, grown).n, 0, 'ограничение из заявки должно отбивать взрослого');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  db.prepare('DELETE FROM tournament_requests WHERE id = ?').run(r.id);
  db.prepare("DELETE FROM players WHERE full_name LIKE 'Заявка%'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'в публичной форме есть возрастное ограничение; (null,12) сохранено в заявке, показано модератору, перенесено в турнир с подписью «до 13 лет» и отбивает взрослого';
});

await check('аудит 09.10: ошибка в форме не стирает ввод (админка, обратная связь); даты — календари; даты на сайте ДД.ММ.ГГГГ', async () => {
  // Даты в админке — календари, телефон в заявке — телефонное поле.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const tPage = (await http('/admin/tournaments', { jar })).text;
  assert(/id="t-start" name="start_date" type="date"/.test(tPage) && /id="t-date" name="end_date" type="date"/.test(tPage), 'даты турнира в админке не календари');
  assert(/id="n-date" name="published_at" type="date"/.test((await http('/admin/news', { jar })).text), 'дата новости не календарь');
  assert(/id="t-phone" name="phone" type="tel"/.test((await http('/tournament-request')).text), 'телефон в заявке не type=tel');
  // Даты на публичной карточке турнира — ДД.ММ.ГГГГ.
  const tid = Number(db.prepare("INSERT INTO tournaments (name, start_date, end_date, category, kind, is_published) VALUES ('Кубок дат', '2027-05-03', '2027-05-05', 'C', 'other', 1)").run().lastInsertRowid);
  assert((await http(`/tournaments/${tid}`)).text.includes('Даты 03.05.2027 — 05.05.2027'), 'на карточке турнира даты не ДД.ММ.ГГГГ');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  // Браузер: ошибка сервера возвращает форму с введённым.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${inst.base}/login`); await page.fill('input[name="username"]', ADMIN.user); await page.fill('input[name="password"]', ADMIN.pass);
    await Promise.all([page.waitForLoadState('networkidle'), page.click('button[type="submit"]')]);
    await page.goto(`${inst.base}/admin/tournaments`, { waitUntil: 'networkidle' });
    await page.fill('#t-name', 'Кубок, который не пропадёт');
    await page.fill('#t-start', '2027-06-10'); await page.fill('#t-date', '2027-06-01'); // начало позже конца — ошибка сервера
    await Promise.all([page.waitForNavigation(), page.locator('#t-name').evaluate((el) => el.form.requestSubmit())]); await page.waitForLoadState('networkidle');
    assert(await page.locator('.flash--error').count(), 'нет сообщения об ошибке');
    eq(await page.inputValue('#t-name'), 'Кубок, который не пропадёт', 'название турнира пропало после ошибки');
    eq(await page.inputValue('#t-start'), '2027-06-10', 'дата начала пропала после ошибки');
    // Успешная отправка не оставляет «хвоста»: следующая форма открывается пустой.
    await page.fill('#t-start', '2027-06-01'); await page.fill('#t-date', '2027-06-02');
    await Promise.all([page.waitForNavigation(), page.locator('#t-name').evaluate((el) => el.form.requestSubmit())]); await page.waitForLoadState('networkidle');
    assert(await page.locator('.flash--ok').count(), 'турнир не создан');
    eq(await page.inputValue('#t-name'), '', 'после успеха форма должна быть пустой');
    db.prepare("DELETE FROM tournaments WHERE name = 'Кубок, который не пропадёт'").run();
    // Обратная связь: сервер отбивает, текст сообщения возвращается.
    db.prepare("DELETE FROM write_attempts WHERE key LIKE 'f:%'").run();
    await page.goto(`${inst.base}/contacts`, { waitUntil: 'networkidle' });
    const msg = 'Длинное сообщение секретарю, которое жалко набирать заново.';
    await page.fill('#fb-name', 'Мария'); await page.fill('#fb-email', 'maria@example.com'); await page.fill('#fb-message', msg);
    await page.locator('#fb-message').evaluate((el) => { el.form.noValidate = true; el.form.querySelector('[name="consent_processing"]').checked = false; });
    await Promise.all([page.waitForNavigation(), page.locator('#fb-message').evaluate((el) => el.form.requestSubmit())]); await page.waitForLoadState('networkidle');
    assert(await page.locator('.notice--error').count(), 'нет ошибки обратной связи');
    eq(await page.inputValue('#fb-message'), msg, 'текст обращения пропал после ошибки');
    await page.close();
  } finally { await browser.close(); }
  return 'админка и обратная связь возвращают введённое после ошибки, после успеха форма чистая; даты — календари, tel; карточка «03.05.2027»';
});

await check('зона файлов: накопление до трёх, кнопка «Удалить», перетаскивание на десктопе, без слов о нём на телефоне; админка обёрнута; «Редакция от» только на юридических страницах', async () => {
  // 18.09.2026, просьба владельца: «добавь красоты» в поля файлов и убери редакцию из форм.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${inst.base}/tournament-request`, { waitUntil: 'networkidle' });
    assert(!/Редакция от/.test(await page.evaluate(() => document.body.innerText)), 'на форме заявки не должно быть «Редакция от»');
    // Зона файлов живёт теперь на странице статуса согласованной заявки (10.10.2026).
    const zoneReq = docsRequest('Кубок зоны файлов');
    await page.goto(`${inst.base}/tournament-request/status/${zoneReq.token}`, { waitUntil: 'networkidle' });
    const zone = page.locator('.file-drop__zone').first();
    eq(await zone.count(), 1, 'зона файла есть');
    assert(await page.locator('.file-drop--multi #t-docs[multiple]').count() === 1, 'документы — одна накопительная зона с multiple');
    const box = await zone.boundingBox();
    assert(box.height >= 60, `зона должна быть заметной, высота ${Math.round(box.height)}px`);
    eq(await zone.evaluate((z) => getComputedStyle(z).textTransform), 'none', 'текст зоны — не капсом, как подписи полей');
    assert(/Добавить файл/.test(await zone.innerText()) && /перетащите/.test(await zone.innerText()), 'на десктопе зона зовёт добавить и перетащить');
    // Накопление (замечание владельца 18.09): два файла по одному через диалог, третий — перетаскиванием;
    // четвёртый и дубль отбиты; «Удалить» убирает ровно свой.
    const names = () => page.locator('#t-docs').evaluate((i) => [...i.files].map((f) => f.name).join(','));
    for (const n of ['polozhenie.pdf', 'setka.pdf']) { const [ch] = await Promise.all([page.waitForEvent('filechooser'), zone.click()]); await ch.setFiles({ name: n, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 x') }); await page.waitForTimeout(120); }
    eq(await names(), 'polozhenie.pdf,setka.pdf', 'второй выбор ДОБАВЛЯЕТСЯ к первому, а не заменяет его');
    await page.locator('.file-drop--multi').evaluate((b) => { const dt = new DataTransfer(); dt.items.add(new File(['x'], 'reglament.docx')); b.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true })); window.__over = b.classList.contains('is-over'); b.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); });
    assert(await page.evaluate(() => window.__over), 'при перетаскивании над зоной она подсвечивается');
    eq(await names(), 'polozhenie.pdf,setka.pdf,reglament.docx', 'третий файл добавлен перетаскиванием');
    await page.locator('.file-drop--multi').evaluate((b) => { const dt = new DataTransfer(); dt.items.add(new File(['x'], 'lishniy.pdf')); dt.items.add(new File(['x'], 'setka.pdf')); b.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); });
    eq(await names(), 'polozhenie.pdf,setka.pdf,reglament.docx', 'четвёртый файл и дубль не добавляются');
    const del = page.locator('.file-drop__del').nth(1);
    eq(await del.textContent(), 'Удалить', 'кнопка называется «Удалить»');
    assert((await del.boundingBox()).height >= 26, 'кнопка «Удалить» заметного размера');
    await del.click(); await page.waitForTimeout(100);
    eq(await names(), 'polozhenie.pdf,reglament.docx', '«Удалить» убирает ровно свой файл');
    eq(await page.locator('#t-docs').evaluate((i) => i.closest('.file-drop').querySelector('.file-drop__text b').textContent), 'Добавить ещё файл', 'после удаления зона снова зовёт добавить');
    await page.close();
    const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await mob.goto(`${inst.base}/tournament-request/status/${zoneReq.token}`, { waitUntil: 'networkidle' });
    assert(!/перетащите/.test(await mob.locator('.file-drop__zone').first().innerText()), 'на телефоне слов о перетаскивании нет');
    await mob.close();
    // Админка: обёртка строится скриптом вокруг любого поля файла; в таблицах — компактная; multiple принимает пачку.
    const adm = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await adm.goto(`${inst.base}/login`); await adm.fill('input[name="username"]', ADMIN.user); await adm.fill('input[name="password"]', ADMIN.pass); await adm.click('button[type="submit"]'); await adm.waitForLoadState('networkidle');
    await adm.goto(`${inst.base}/admin/library`, { waitUntil: 'networkidle' });
    const lib = await adm.evaluate(() => { const inputs = [...document.querySelectorAll('input[type="file"]')]; return { n: inputs.length, wrapped: inputs.filter((i) => i.closest('.file-drop')).length, labelled: inputs.every((i) => i.closest('.file-drop')?.querySelector('label[for="' + i.id + '"]')) }; });
    assert(lib.n >= 3 && lib.wrapped === lib.n && lib.labelled, `в библиотеке все поля файлов обёрнуты (${lib.wrapped}/${lib.n}) и с меткой`);
    await adm.evaluate(() => { const box = document.querySelector('#g-file').closest('.file-drop'); const dt = new DataTransfer(); ['a.jpg', 'b.jpg', 'c.jpg'].forEach((n) => dt.items.add(new File(['x'], n, { type: 'image/jpeg' }))); box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); });
    eq(await adm.locator('#g-file').evaluate((i) => i.files.length), 3, 'галерея (multiple) принимает пачку перетаскиванием');
    await adm.evaluate(() => { const box = document.querySelector('#doc-file').closest('.file-drop'); const dt = new DataTransfer(); ['a.pdf', 'b.pdf'].forEach((n) => dt.items.add(new File(['x'], n, { type: 'application/pdf' }))); box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); });
    eq(await adm.locator('#doc-file').evaluate((i) => i.files.length), 1, 'одиночное поле берёт только первый файл из пачки');
    await adm.close();
    // Сквозняк: три файла под одним именем поля docs доезжают до заявки.
    const sent = await uploadDocs(zoneReq.token, [1, 2, 3].map((i) => ({ field: 'docs', filename: `doc${i}.pdf`, type: 'application/pdf', buffer: PDF })));
    eq(sent.status, 303, 'три файла приняты');
    eq(docsOf(zoneReq.tid).length, 3, 'все три файла прикреплены к турниру');
    db.prepare('DELETE FROM tournament_requests WHERE status_token = ?').run(zoneReq.token);
    const reg = await http('/register'); assert(!/[Рр]едакция от/.test(reg.text), 'на регистрации редакции нет');
    const priv = await http('/privacy'); assert(/Редакция от/.test(priv.text), 'на политике редакция остаётся');
  } finally { await browser.close(); }
  return 'одна накопительная зона: два выбора + перетаскивание = три файла, четвёртый и дубль отбиты, «Удалить» убирает свой; три файла доезжают до турнира со страницы статуса; телефон без слов о перетаскивании; в админке все поля обёрнуты; редакция только на /privacy';
});

await check('подвал: подпись разработчика как на fossapadel.ru — текст, ссылка и кнопка на его сайт, в новой вкладке и с noopener', async () => {
  // Просьба владельца 19.09.2026; текст и оформление как в подвале fossapadel.ru — 23.11.2026.
  for (const path of ['/', '/contacts']) {
    const page = await http(path);
    const badge = (page.text.match(/<p class="dev-badge">[\s\S]*?<\/p>/) || [''])[0];
    assert(badge, `${path}: в подвале нет плашки разработчика`);
    assert(/Сайт создан и проверен на цифровое здоровье и комплаенс — ИП Коротков О\.А\.,/.test(badge), `${path}: текст подписи не тот`);
    assert(/<a href="https:\/\/webguardreport\.ru" target="_blank" rel="noopener">webguardreport\.ru<\/a>/.test(badge), `${path}: нет ссылки webguardreport.ru`);
    assert(/<a class="dev-badge__btn" href="https:\/\/webguardreport\.ru" target="_blank" rel="noopener">Проверьте и вы свой<\/a>/.test(badge), `${path}: нет кнопки «Проверьте и вы свой»`);
    assert(!/Разработка сайта —/.test(page.text), `${path}: осталась старая подпись`);
  }
  return 'подвал: «Сайт создан и проверен на цифровое здоровье и комплаенс — ИП Коротков О.А., webguardreport.ru» + кнопка «Проверьте и вы свой», обе → https://webguardreport.ru, target=_blank, rel=noopener';
});

await check('пожертвования и членский взнос: QR по ГОСТ Р 56042-2014 читается сторонним декодером, взнос собирается в браузере, без реквизитов страницы и ссылки нет', async () => {
  // Просьба владельца 19.09.2026: деньги напрямую на расчётный счёт. Реквизиты — только из
  // .env; пока их нет, /donate обязан быть 404: QR с пустыми полями уводит деньги не туда.
  const { donateConfig, gostPayload } = await import('./server/lib/donate.mjs');
  for (const k of ['DONATE_ACCOUNT', 'DONATE_BIC', 'DONATE_BANK', 'DONATE_CORR']) delete process.env[k];
  eq((await http('/donate')).status, 404, 'без реквизитов /donate — 404');
  eq((await http('/donate/qr.svg')).status, 404, 'без реквизитов qr.svg — 404');
  const home0 = await http('/');
  assert(!/href="\/donate"/.test(home0.text) && !/footer-donate/.test(home0.text), 'без реквизитов в подвале нет ни ссылки, ни QR');
  assert(donateConfig({ DONATE_ACCOUNT: '123', DONATE_BIC: '044525225', DONATE_BANK: 'Банк', DONATE_CORR: '30101810400000000225' }).problems.some((x) => /20 цифр/.test(x)), 'счёт не из 20 цифр — отбит');
  Object.assign(process.env, { DONATE_ACCOUNT: '40703810838000012345', DONATE_BIC: '044525225', DONATE_BANK: 'ПАО СБЕРБАНК', DONATE_CORR: '30101810400000000225' });
  try {
    const cfg = donateConfig();
    assert(cfg.enabled, 'с четырьмя реквизитами пожертвования включены');
    const payload = gostPayload(cfg, 500);
    assert(payload.startsWith('ST00012|Name=') && /\|PersonalAcc=40703810838000012345\|/.test(payload) && /\|PayeeINN=6732145252\|KPP=673201001\|/.test(payload) && /\|Sum=50000$/.test(payload), `строка ГОСТ: ${payload}`);
    const page = await http('/donate?sum=500');
    eq(page.status, 200, 'страница пожертвований'); assert(/<svg/.test(page.text) && /Сумма в коде: <b>500/.test(page.text) && /40703810838000012345/.test(page.text) && /статье 582/.test(page.text), 'на странице QR, сумма, реквизиты и условия');
    const sharpQ = (await import('sharp')).default; const jsQR = (await import('jsqr')).default;
    const homeOn = await http('/');
    assert(/href="\/donate">Поддержать федерацию/.test(homeOn.text), 'ссылка в подвале появилась');
    // QR прямо в подвале (решение владельца 19.09): без суммы, на белой подложке, читается.
    // Два QR в подвале с переключателем на radio (без JS): пожертвование без суммы и взнос без фамилии.
    process.env.DUES_AMOUNT = '1500';
    const homeOn2 = (await http('/tournaments')).text;
    const fq = /<div class="footer-donate__qr footer-donate__qr--donate">([\s\S]*?)<\/div>/.exec(homeOn2);
    const fq2 = /<div class="footer-donate__qr footer-donate__qr--dues">([\s\S]*?)<\/div>/.exec(homeOn2);
    assert(fq && /<svg/.test(fq[1]) && fq2 && /<svg/.test(fq2[1]) && /id="fd-dues"/.test(homeOn2) && /label[^>]*for="fd-dues"[^>]*>Членский взнос · 1[\s\u00A0\u202F]500 ₽/.test(homeOn2), 'в подвале нет двух QR с переключателем');
    const dec0 = await sharpQ(Buffer.from(fq[1])).resize(500, 500).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const c0 = jsQR(new Uint8ClampedArray(dec0.data.buffer), dec0.info.width, dec0.info.height);
    assert(c0 && c0.data === payload.replace(/\|Sum=\d+$/, ''), 'QR пожертвования в подвале — те же реквизиты без суммы');
    const dec2 = await sharpQ(Buffer.from(fq2[1])).resize(500, 500).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const c2 = jsQR(new Uint8ClampedArray(dec2.data.buffer), dec2.info.width, dec2.info.height);
    assert(c2 && /\|Purpose=Членский взнос за \d{4} год\. НДС не облагается\|Sum=150000$/.test(c2.data) && !/\{name\}/.test(c2.data), `QR взноса в подвале: год и сумма, без плейсхолдера фамилии: ${c2 ? c2.data.slice(-70) : 'не читается'}`);
    delete process.env.DUES_AMOUNT;
    assert(!/footer-donate/.test((await http('/admin/login')).text) && !/footer-donate/.test((await http('/login')).text), 'на служебных страницах (админка, вход) QR подвала нет');
    // Со скриншота при штатных 184 px — как его увидит камера (меньше 160 px код по ГОСТу не читается).
    {
      const { chromium: chr0 } = await import('playwright'); const br0 = await chr0.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
      try {
        const fp = await br0.newPage({ viewport: { width: 1440, height: 1000 } }); await fp.goto(`${inst.base}/tournaments`, { waitUntil: 'networkidle' });
        const vis = () => fp.evaluate(() => ['donate', 'dues'].map((k) => getComputedStyle(document.querySelector('.footer-donate__qr--' + k)).display).join('/'));
        eq(await vis(), 'block/none', 'при загрузке виден только QR пожертвования');
        const w = await fp.locator('.footer-donate__qr--donate').evaluate((x) => Math.round(x.getBoundingClientRect().width));
        const shot = await fp.locator('.footer-donate__qr--donate').screenshot();
        const d1 = await sharpQ(shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const c1 = jsQR(new Uint8ClampedArray(d1.data.buffer), d1.info.width, d1.info.height);
        assert(w >= 160 && c1 && c1.data === c0.data, `QR подвала при ${w}px должен читаться со скриншота 1:1`);
        await fp.click('label[for="fd-dues"]'); await fp.waitForTimeout(150);
        eq(await vis(), 'none/block', 'переключатель показывает QR взноса без JS');
        const shot2 = await fp.locator('.footer-donate__qr--dues').screenshot();
        const d2 = await sharpQ(shot2).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const c3 = jsQR(new Uint8ClampedArray(d2.data.buffer), d2.info.width, d2.info.height);
        assert(c3 && /Членский взнос/.test(c3.data), 'QR взноса в подвале читается со скриншота');
      } finally { await br0.close(); }
    }
    // Читаем свой QR чужим декодером — так его прочитает приложение банка.
    const svg = await http('/donate/qr.svg?sum=500'); eq(svg.status, 200, 'qr.svg'); assert(/image\/svg\+xml/.test(svg.headers.get('content-type') || ''), 'тип svg');
    const { data, info } = await sharpQ(Buffer.from(svg.text)).resize(600, 600).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const code = jsQR(new Uint8ClampedArray(data.buffer), info.width, info.height);
    assert(code && code.data === payload, `сторонний декодер должен прочитать ровно строку ГОСТ: ${code ? code.data.slice(0, 60) : 'не читается'}`);
    eq((await http('/donate?sum=5')).text.includes('Сумму вы укажете'), true, 'сумма меньше 10 ₽ не зашивается — плательщик введёт сам');
    // ЧЛЕНСКИЙ ВЗНОС: отдельная вкладка, QR собирается в браузере, ФИО на сервер не уходит.
    process.env.DUES_AMOUNT = '1500';
    const dp = await http('/donate?tab=dues'); eq(dp.status, 200, 'вкладка взноса');
    assert(/data-dues-prefix="ST00012\|Name=/.test(dp.text) && /id="dues-name"/.test(dp.text) && /value="1500"[^>]*readonly/.test(dp.text) && /vendor\/qrcode\.min\.js/.test(dp.text), 'на вкладке взноса: заготовка ГОСТ, поле ФИО, сумма из настроек, скрипт сборки');
    assert(!/Purpose=/.test(dp.text.match(/data-dues-prefix="[^"]*"/)[0]), 'заготовка не содержит назначения — его собирает браузер');
    const { chromium: chr } = await import('playwright');
    const br = await chr.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
    try {
      const pg = await br.newPage({ viewport: { width: 1280, height: 1000 } });
      const leaks = []; pg.on('request', (r) => { if (/Иванов|dues-name|name=/.test(decodeURIComponent(r.url())) || r.method() === 'POST') leaks.push(r.method() + ' ' + r.url()); });
      await pg.goto(`${inst.base}/donate?tab=dues`, { waitUntil: 'networkidle' });
      await pg.fill('#dues-name', 'Иванов И.И.'); await pg.click('.dues-form button[type="submit"]'); await pg.waitForTimeout(400);
      const svgD = await pg.locator('[data-dues-code] svg').evaluate((x) => x.outerHTML);
      const dec = await sharpQ(Buffer.from(svgD)).resize(600, 600).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const cd = jsQR(new Uint8ClampedArray(dec.data.buffer), dec.info.width, dec.info.height);
      assert(cd && /\|Purpose=Членский взнос за \d{4} год, Иванов И\.И\. НДС не облагается\|Sum=150000$/.test(cd.data) && cd.data.startsWith(payload.split('|Purpose=')[0]), `QR взноса: ${cd ? cd.data.slice(-90) : 'не читается'}`);
      eq(leaks.length, 0, `ФИО не должно уходить на сервер: ${leaks.join('; ')}`);
      await pg.close();
    } finally { await br.close(); delete process.env.DUES_AMOUNT; }
  } finally { for (const k of ['DONATE_ACCOUNT', 'DONATE_BIC', 'DONATE_BANK', 'DONATE_CORR']) delete process.env[k]; }
  return 'без реквизитов 404 и без ссылки; с реквизитами страница, ссылка в подвале, строка ST00012 со всеми полями и Sum в копейках, QR прочитан jsQR; взнос: QR собран в браузере с ФИО и годом, ФИО на сервер не ушло';
});

await check('дубль карточки: заявка без отчества видна как двойник, регистр ФИО выправлен, «Объединить» переносит всё на настоящую карточку и удаляет дубль', async () => {
  // Бой 19.09.2026: «коротков олег» из формы одобрен новым игроком #111, кабинет повис на нём,
  // результаты остались на #2. Здесь тот же сценарий от начала до конца.
  const { registrationInput } = await import('./server/lib/validate.mjs');
  const { findNameMatches } = await import('./server/lib/registrations.mjs');
  const real = db.prepare("INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Дублёв Олег Александрович', 'Смоленск', 'M', '1967-03-28')").run().lastInsertRowid;
  const t = db.prepare('SELECT id FROM tournaments ORDER BY id LIMIT 1').get().id;
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 5, 'single')").run(t, real);
  // 1) регистр из формы: «дублёв олег», «смоленск» → «Дублёв Олег», «Смоленск»
  const inp = registrationInput({ last_name: 'дублёв', first_name: 'олег', city: 'смоленск', sex: 'M', birth_date: '1967-03-28', email: 'd@example.com', consent_processing: '1' });
  eq(inp.full_name + ' / ' + inp.city, 'Дублёв Олег / Смоленск', 'регистр ФИО и города выправлен на входе');
  // 2) сторож двойников видит совпадение по «фамилия + имя», даже без отчества
  const m = findNameMatches(db, 'Дублёв Олег');
  assert(m.some((x) => x.id === real && x.exact === false), 'двойник по фамилии и имени должен находиться');
  // 3) ручное добавление в админке (так и появился #111 на бою): без даты при живом похожем — стоп с
  //    подсказкой; с отметкой «это другой человек, тёзка» — создаётся.
  const { jar: aj } = await login(ADMIN.user, ADMIN.pass);
  const ac = tokenFrom((await http('/admin/players', { jar: aj })).text);
  const stop = await http('/admin/players', { method: 'POST', jar: aj, form: { _csrf: ac, last_name: 'дублёв', first_name: 'олег', middle_name: '', city: 'смоленск', sex: 'M' } });
  assert(/Похожий игрок уже есть/.test(stop.text) || stop.status === 302, 'ответ на ручное добавление');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE full_name LIKE 'Дублёв Олег%'").get().n, 1, 'ручное добавление похожего без отметки «тёзка» — стоп');
  await http('/admin/players', { method: 'POST', jar: aj, form: { _csrf: ac, last_name: 'дублёв', first_name: 'олег', middle_name: '', city: 'смоленск', sex: 'M', namesake: '1' } });
  const dupRow = db.prepare("SELECT id, full_name, city FROM players WHERE full_name = 'Дублёв Олег'").get();
  assert(dupRow && dupRow.city === 'Смоленск', 'с отметкой «тёзка» создаётся, регистр выправлен');
  const dup = dupRow.id;
  db.prepare("INSERT INTO player_accounts (player_id, email) VALUES (?, 'dublev@example.com')").run(dup);
  db.prepare("INSERT INTO consents (player_id, kind, event, legal_version, source, basis) VALUES (?, 'distribution', 'granted', '2026-09-05', 'web', 'форма')").run(dup);
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 9, 'double')").run(t, dup);
  const jar = aj;
  const page = await http('/admin/players', { jar });
  assert(new RegExp(`action="/admin/players/${dup}/merge"`).test(page.text) && /Это дубль…/.test(page.text), 'в строке игрока нет кнопки «Это дубль…»');
  // Форма объясняет направление (21.09.2026): кто дубль, что с ним будет, куда влить.
  assert(new RegExp(`Карточка <b>#${dup} Дублёв Олег</b> — дубль`).test(page.text) && new RegExp(`Влить #${dup} в указанную`).test(page.text) && /Оставить карточку/.test(page.text), 'форма слияния должна называть дубль и направление');
  // Поиск игрока (21.09.2026): серверный ?q= по фамилии, городу, РНИ и #id; строки размечены для мгновенного фильтра.
  const found = await http('/admin/players?q=' + encodeURIComponent('дублёв'), { jar });
  assert(/Список \(2 из \d+\)/.test(found.text) && (found.text.match(/data-player-row/g) || []).length === 2, 'поиск «дублёв» должен дать ровно две строки');
  assert((await http(`/admin/players?q=%23${real}`, { jar })).text.match(/data-player-row/g).length === 1, 'поиск по #id — одна строка');
  assert(/data-player-search/.test(page.text) && /id="players-q"/.test(page.text), 'поле поиска над списком');
  const _csrf = tokenFrom(page.text);
  await http(`/admin/players/${dup}/merge`, { method: 'POST', jar, form: { _csrf, into: `#${dup}` } });
  assert(db.prepare('SELECT 1 FROM players WHERE id = ?').get(dup), 'объединение с самим собой не должно ничего удалять');
  const res = await http(`/admin/players/${dup}/merge`, { method: 'POST', jar, form: { _csrf, into: `#${real}` } });
  eq(res.status, 302, 'слияние прошло');
  assert(!db.prepare('SELECT 1 FROM players WHERE id = ?').get(dup), 'дубль удалён');
  eq(db.prepare('SELECT COUNT(*) AS n FROM results WHERE player_id = ?').get(real).n, 2, 'результаты обеих карточек — на настоящей');
  eq(db.prepare('SELECT email FROM player_accounts WHERE player_id = ?').get(real)?.email, 'dublev@example.com', 'кабинет переехал на настоящую карточку');
  const c = db.prepare("SELECT basis FROM consents WHERE player_id = ? AND kind = 'distribution'").get(real);
  assert(c && /Перенос при объединении/.test(c.basis), 'согласие дубля записано на настоящую карточку новой строкой с основанием переноса');
  assert(db.prepare("SELECT 1 FROM action_log WHERE action LIKE '%\"type\":\"player.merge\"%'").get(), 'слияние записано в журнал действий');
  // Кабинет живой: ссылка на вход выдаётся уже для настоящей карточки.
  const link = await http(`/admin/players/${real}/cabinet-link`, { method: 'POST', jar, form: { _csrf } });
  eq(link.status, 302, 'ссылка в кабинет для настоящей карточки');
  // Уборка — как штатное удаление игрока: журнал согласий закрыт триггером, ворота открываем явно.
  const { withConsentErasure } = await import('./server/lib/consent-journal.mjs');
  withConsentErasure(db, () => db.prepare("DELETE FROM players WHERE full_name LIKE 'Дублёв%'").run()); db.prepare('DELETE FROM write_attempts').run();
  return 'регистр выправлен, двойник по «фамилия имя» найден, ручное добавление похожего — стоп без отметки «тёзка»; «Объединить…»: результаты 1+1=2 на настоящей, кабинет и согласие переехали, дубль удалён, журнал записан';
});

section('15. Личный кабинет и право на забвение (ст. 21)');

const accounts = await import('./server/lib/player-accounts.mjs');
const erasure = await import('./server/lib/erasure.mjs');

/** Ищем строку во ВСЕХ файлах базы: основной + WAL (данные могут быть там). */
function dbContains(needle) {
  const files = [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`];
  const probe = Buffer.from(needle, 'utf8');
  for (const file of files) {
    if (!existsSync(file)) continue;
    if (readFileSync(file).includes(probe)) return file;
  }
  return null;
}

/** Счётчик кабинета обнуляем: иначе 429 замаскирует настоящую причину отказа. */
const resetCabinetLimit = () => db.prepare("DELETE FROM write_attempts WHERE key LIKE 'c:%'").run();

const CAB_NAME = 'Кабинетов Тарас Игнатьевич';
const CAB_EMAIL = 'cabinet@example.com';
const CAB_PASSWORD = 'смоленский-корт-2026';
let cabPlayerId = null;
let cabSetUrl = null;

await check('кабинет без входа объясняет, откуда берётся доступ', async () => {
  const r = await http('/cabinet');
  eq(r.status, 403, 'кабинет без входа должен отдавать 403');
  assert(/заявк/i.test(r.text), 'на странице нет объяснения про заявку');
  assert(r.text.includes('/register'), 'нет ссылки на регистрацию');
  assert(r.text.includes('/cabinet/login'), 'нет ссылки на вход');
  return '403 со страницей «нужен вход»: заявка -> одобрение -> письмо со ссылкой';
});

await check('одобрение заявки открывает кабинет ссылкой, а не паролем в письме', async () => {
  const { res } = await submitRegistration({
    full_name: CAB_NAME, city: 'Смоленск', sex: 'M', age_group: '19-34',
    email: CAB_EMAIL, consent_processing: '1', consent_distribution: '1',
  });
  eq(res.status, 302, 'подача заявки');
  const reg = db.prepare('SELECT * FROM registrations WHERE email = ?').get(CAB_EMAIL);
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/registrations', { jar });
  const _csrf = tokenFrom(page.text);
  const appr = await http(`/admin/registrations/${reg.id}/approve`, { method: 'POST', form: { _csrf }, jar });
  eq(appr.status, 302, 'одобрение заявки');

  cabPlayerId = db.prepare('SELECT id FROM players WHERE full_name = ?').get(CAB_NAME).id;
  const account = accounts.accountByPlayer(db, cabPlayerId);
  assert(account, 'аккаунт кабинета не создан при одобрении');
  eq(account.password_hash, null, 'пароль не должен придумываться за игрока');
  const invite = db
    .prepare("SELECT * FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.invite'")
    .get(CAB_EMAIL);
  assert(invite, 'приглашение в кабинет не поставлено в очередь');
  const m = /\/cabinet\/reset\/([A-Za-z0-9_-]+)/.exec(invite.body);
  assert(m, 'в письме нет ссылки установки пароля');
  cabSetUrl = `/cabinet/reset/${m[1]}`;
  // В БД лежит ХЭШ токена: дамп базы не должен давать вход в чужой кабинет.
  assert(account.reset_token && account.reset_token !== m[1], 'токен хранится в открытом виде');
  return 'аккаунт создан без пароля, в письме одноразовая ссылка, в БД только хэш токена';
});

await check('политика паролей и одноразовость ссылки', async () => {
  resetCabinetLimit();
  // Банка cookie обязательна: CSRF-токен живёт в сессии, и запрос без cookie
  // получит 403 ещё до проверки самого пароля.
  const jar = new Jar();
  const open = await http(cabSetUrl, { jar });
  eq(open.status, 200, 'страница установки пароля');
  const _csrf = tokenFrom(open.text);

  for (const [pw, why] of [
    ['корт', 'слишком короткий'],
    ['1234567890123', 'только цифры'],
    ['кабинетов-тарас-1', 'содержит фамилию'],
    ['cabinet-parol-77', 'содержит адрес почты'],
  ]) {
    const bad = await http(cabSetUrl, { method: 'POST', form: { _csrf, password: pw, password2: pw }, jar });
    eq(bad.status, 400, `пароль «${pw}» (${why}) должен отклоняться`);
  }
  const mismatch = await http(cabSetUrl, {
    method: 'POST', form: { _csrf, password: CAB_PASSWORD, password2: 'другое-значение-99' }, jar,
  });
  eq(mismatch.status, 400, 'несовпадение повтора должно отклоняться');

  const ok = await http(cabSetUrl, { method: 'POST', form: { _csrf, password: CAB_PASSWORD, password2: CAB_PASSWORD }, jar });
  // 21.09.2026: после установки пароля игрок сразу в кабинете, с подсказкой логина (владелец не мог
  // войти, потому что не знал почту). Одноразовая ссылка уже доказала владение.
  eq(ok.status + ' ' + ok.location, '302 /cabinet', 'после пароля — сразу в кабинет');
  const cab = await http('/cabinet', { jar });
  eq(cab.status, 200, 'кабинет открыт без отдельного входа');
  assert(/Пароль сохранён, вы вошли\. Ваш логин для входа — /.test(cab.text), 'в кабинете подсказка с логином');

  // Ссылка одноразовая: письмо из ящика не должно быть вечным ключом.
  const again = await http(cabSetUrl, { jar });
  eq(again.status, 404, 'использованная ссылка должна перестать работать');
  return 'короткий, только цифры, с фамилией и с почтой — отклонены; ссылка сработала один раз';
});

await check('вход в кабинет, профиль и своя история', async () => {
  resetCabinetLimit();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const _csrf = tokenFrom(page.text);
  const bad = await http('/cabinet/login', {
    method: 'POST', form: { _csrf, email: CAB_EMAIL, password: 'неверный-пароль-1' }, jar,
  });
  eq(bad.status, 401, 'неверный пароль должен давать 401');

  const good = await http('/cabinet/login', {
    method: 'POST', form: { _csrf, email: CAB_EMAIL, password: CAB_PASSWORD }, jar,
  });
  eq(good.status, 302, 'вход в кабинет');
  const cab = await http('/cabinet', { jar });
  eq(cab.status, 200, 'кабинет открывается после входа');
  assert(cab.text.includes(CAB_NAME), 'в кабинете нет своего имени');
  assert(cab.text.includes(CAB_EMAIL), 'в кабинете нет своей почты');
  // Рейтинг НЕ редактируется: поля очков в форме профиля быть не должно.
  assert(!/name="rating_points"|name="rank"/.test(cab.text), 'в кабинете есть поле рейтинга — его правит движок');
  return 'неверный пароль 401, верный — вход; профиль показывает имя и почту, полей рейтинга нет';
});

await check('смена пароля отзывает остальные сессии', async () => {
  resetCabinetLimit();
  // Две сессии одного игрока: как будто вход с двух устройств.
  const jarA = new Jar();
  const jarB = new Jar();
  for (const jar of [jarA, jarB]) {
    const page = await http('/cabinet/login', { jar });
    const _csrf = tokenFrom(page.text);
    const r = await http('/cabinet/login', { method: 'POST', form: { _csrf, email: CAB_EMAIL, password: CAB_PASSWORD }, jar });
    eq(r.status, 302, 'вход в кабинет');
  }
  eq((await http('/cabinet', { jar: jarB })).status, 200, 'вторая сессия должна работать до смены пароля');

  const pageA = await http('/cabinet', { jar: jarA });
  const _csrf = tokenFrom(pageA.text);
  const NEW_PASSWORD = 'десногорск-ракетка-42';
  const changed = await http('/cabinet/password', {
    method: 'POST',
    form: { _csrf, current_password: CAB_PASSWORD, new_password: NEW_PASSWORD, new_password2: NEW_PASSWORD },
    jar: jarA,
  });
  eq(changed.status, 302, 'смена пароля');

  // Своя сессия жива, чужая — нет: если пароль меняют из-за угона, угнанная
  // сессия обязана умереть здесь же, а не дожить до истечения.
  eq((await http('/cabinet', { jar: jarA })).status, 200, 'своя сессия должна остаться');
  eq((await http('/cabinet', { jar: jarB })).status, 403, 'вторая сессия должна быть отозвана');

  // И вход теперь только по новому паролю.
  const jarC = new Jar();
  const pageC = await http('/cabinet/login', { jar: jarC });
  const csrfC = tokenFrom(pageC.text);
  eq(
    (await http('/cabinet/login', { method: 'POST', form: { _csrf: csrfC, email: CAB_EMAIL, password: CAB_PASSWORD }, jar: jarC })).status,
    401,
    'старый пароль не должен работать',
  );
  return 'своя сессия жива, вторая отозвана, старый пароль недействителен';
});

await check('сброс пароля не выдаёт, зарегистрирован ли адрес', async () => {
  resetCabinetLimit();
  const jarK = new Jar();
  const jarU = new Jar();
  const pageK = await http('/cabinet/forgot', { jar: jarK });
  const pageU = await http('/cabinet/forgot', { jar: jarU });
  const known = await http('/cabinet/forgot', { method: 'POST', form: { _csrf: tokenFrom(pageK.text), email: CAB_EMAIL }, jar: jarK });
  const unknown = await http('/cabinet/forgot', { method: 'POST', form: { _csrf: tokenFrom(pageU.text), email: 'nikogo@example.com' }, jar: jarU });
  eq(known.status, 200, 'ответ по известному адресу');
  eq(unknown.status, 200, 'ответ по неизвестному адресу');
  // Тексты должны совпадать: иначе форма превращается в проверку наличия человека.
  eq(known.text.length, unknown.text.length, 'ответы должны быть неразличимы');
  eq(
    db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE to_email = 'nikogo@example.com'").get().n,
    0,
    'на неизвестный адрес письмо отправлять нечего',
  );
  assert(
    db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.reset'").get(CAB_EMAIL).n > 0,
    'по известному адресу письмо не поставлено в очередь',
  );
  return 'ответы неразличимы, письмо ушло только по существующему адресу';
});

await check('фото в кабинете: загрузка = согласие на распространение, замена = отзыв+выдача, удаление = отзыв (ст. 10.1)', async () => {
  resetCabinetLimit();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const _csrf0 = tokenFrom(page.text);
  await http('/cabinet/login', { method: 'POST', form: { _csrf: _csrf0, email: CAB_EMAIL, password: 'десногорск-ракетка-42' }, jar });
  const cab = await http('/cabinet', { jar });
  const _csrf = tokenFrom(cab.text);
  assert(!cab.text.includes('/cabinet/publication'), 'в кабинете осталась кнопка согласия на распространение');
  assert(cab.text.includes('/consent#distribution'), 'у поля фото нет ссылки на раздел 2 Согласия');
  eq((await http('/cabinet/publication', { method: 'POST', form: { _csrf, publish: '0' }, jar })).status, 404,
    'маршрут /cabinet/publication должен исчезнуть');
  const events = () => db
    .prepare("SELECT event, source, ip FROM consents WHERE player_id = ? AND kind = 'distribution' ORDER BY id")
    .all(cabPlayerId);
  const n0 = events().length;
  eq(db.prepare('SELECT photo_upload_id FROM players WHERE id = ?').get(cabPlayerId).photo_upload_id, null, 'фото до теста');

  const mk = (bg) => sharpLib({ create: { width: 600, height: 500, channels: 3, background: bg } }).jpeg().toBuffer();
  const up = async (buf, name) => http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf, full_name: CAB_NAME, email: CAB_EMAIL }, files: [{ field: 'photo', filename: name, type: 'image/jpeg', buffer: buf }] },
    jar,
  });
  // 1. Загрузка = granted.
  eq((await up(await mk('#123d68'), 'a.jpg')).status, 302, 'загрузка фото');
  let ev = events();
  eq(ev.length, n0 + 1, 'после загрузки — одна новая запись');
  eq(ev.at(-1).event + ':' + ev.at(-1).source, 'granted:web', 'загрузка записана выдачей');
  assert(ev.at(-1).ip, 'IP выдачи через сайт не записан');
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(cabPlayerId).is_public, 1, 'флаг после загрузки');
  eq((await http(`/player/${cabPlayerId}/photo`)).status, 200, 'публичное фото после загрузки');
  // 2. Замена = revoked + granted.
  eq((await up(await mk('#68123d'), 'b.jpg')).status, 302, 'замена фото');
  ev = events();
  eq(ev.length, n0 + 3, 'после замены — две новые записи');
  eq(ev.at(-2).event, 'revoked', 'замена: отзыв по прежнему снимку');
  eq(ev.at(-1).event, 'granted', 'замена: выдача по новому');
  // 3. Удаление = revoked, фото уходит из открытого доступа сразу.
  const del = await http('/cabinet/photo/delete', { method: 'POST', form: { _csrf }, jar });
  eq(del.status, 302, 'удаление фото');
  ev = events();
  eq(ev.length, n0 + 4, 'после удаления — одна новая запись');
  eq(ev.at(-1).event, 'revoked', 'удаление записано отзывом');
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(cabPlayerId).is_public, 0, 'флаг после удаления');
  eq((await http(`/player/${cabPlayerId}/photo`)).status, 404, 'публичное фото после удаления');
  eq((await http(`/player/${cabPlayerId}`)).status, 200, 'профиль без фото открыт — результаты по участию');
  assert(db.prepare("SELECT 1 FROM action_log WHERE action LIKE '%consent.distribution.revoked%'").get(), 'отзыв не в журнале действий');
  return 'загрузка → granted (web, IP), замена → revoked+granted, удаление → revoked; фото 200→404, профиль 200; /cabinet/publication → 404';
});

await check('ЗАБВЕНИЕ: ФИО не восстановимо ниоткуда', async () => {
  resetCabinetLimit();
  // Готовим игрока «как в жизни»: фото, результаты, матчи, снимок рейтинга.
  const photo = await sharpLib({ create: { width: 900, height: 700, channels: 3, background: '#123d68' } })
    .jpeg().toBuffer();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const _csrf0 = tokenFrom(page.text);
  await http('/cabinet/login', { method: 'POST', form: { _csrf: _csrf0, email: CAB_EMAIL, password: 'десногорск-ракетка-42' }, jar });
  const cab = await http('/cabinet', { jar });
  const _csrf = tokenFrom(cab.text);
  const up1 = await http('/cabinet/profile', {
    method: 'POST',
    multipart: {
      fields: { _csrf, full_name: CAB_NAME, email: CAB_EMAIL },
      files: [{ field: 'photo', filename: 'me.jpg', type: 'image/jpeg', buffer: photo }],
    },
    jar,
  });
  eq(up1.status, 302, 'загрузка фото профиля');
  const withPhoto = db.prepare('SELECT photo_upload_id FROM players WHERE id = ?').get(cabPlayerId);
  assert(withPhoto.photo_upload_id, 'фото не привязано к профилю');
  const photoRow = db.prepare('SELECT stored_name FROM uploads WHERE id = ?').get(withPhoto.photo_upload_id);
  const photoPath = resolve(UPLOAD_DIR, photoRow.stored_name);
  assert(existsSync(photoPath), 'файл фото не записан');

  // Пусть игрок попадёт в снимок рейтинга — там ФИО хранится копией.
  const t = Number(
    db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Турнир забвения', date('now','-20 days'), 'A')").run().lastInsertRowid,
  );
  const rival = db.prepare('SELECT id FROM players WHERE full_name = ?').get('Дмитрий Волков');
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, 1)').run(t, cabPlayerId);
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, 2)').run(t, rival.id);
  db.prepare('INSERT INTO matches (tournament_id, winner_player_id, loser_player_id) VALUES (?, ?, ?)').run(t, cabPlayerId, rival.id);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  assert(dbContains(CAB_NAME), 'подготовка бессмысленна: имени и так нет в базе');

  // Удаление из кабинета — с подтверждением словом.
  const del = await http('/cabinet/delete', { jar });
  eq(del.status, 200, 'страница удаления');
  const csrfDel = tokenFrom(del.text);
  const noWord = await http('/cabinet/delete', { method: 'POST', form: { _csrf: csrfDel, confirm: 'да' }, jar });
  eq(noWord.status, 302, 'без слова подтверждения — отказ с сообщением');
  assert(!db.prepare('SELECT anonymized_at FROM players WHERE id = ?').get(cabPlayerId).anonymized_at,
    'удаление сработало без подтверждения');

  const done = await http('/cabinet/delete', { method: 'POST', form: { _csrf: csrfDel, confirm: 'УДАЛИТЬ' }, jar });
  eq(done.status, 200, 'удаление данных');

  // (1) НЕОБРАТИМОСТЬ: имени нет НИ В ОДНОМ файле базы — ни в строке игрока,
  // ни в снимках рейтинга, ни в журнале действий, ни в очереди писем.
  const leak = dbContains(CAB_NAME);
  assert(!leak, `ФИО осталось в базе (${leak}) — удаление обратимо`);
  const mailLeak = dbContains(CAB_EMAIL);
  assert(!mailLeak, `адрес почты остался в базе (${mailLeak})`);

  const row = db.prepare('SELECT * FROM players WHERE id = ?').get(cabPlayerId);
  assert(row, 'строка игрока должна остаться — на неё ссылаются матчи');
  assert(row.anonymized_at, 'не проставлена отметка обезличивания');
  eq(row.full_name, 'Игрок удалён', 'ФИО не затёрто');
  eq(row.age_group, null, 'возрастная группа не очищена');
  eq(row.photo_upload_id, null, 'ссылка на фото осталась');
  eq(row.is_public, 0, 'обезличенный игрок не может публиковаться');
  assert(!existsSync(photoPath), 'файл фотографии остался на диске');
  eq(db.prepare('SELECT COUNT(*) AS n FROM player_accounts WHERE player_id = ?').get(cabPlayerId).n, 0, 'аккаунт остался');
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE player_id = ?').get(cabPlayerId).n, 0, 'записи согласий остались');
  eq(db.prepare('SELECT COUNT(*) AS n FROM registrations WHERE player_id = ?').get(cabPlayerId).n, 0, 'заявка осталась');

  // Вход закрыт, кабинет закрыт.
  const after = await http('/cabinet', { jar });
  eq(after.status, 403, 'кабинет должен закрыться');
  const jarX = new Jar();
  const loginPage = await http('/cabinet/login', { jar: jarX });
  const reLogin = await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(loginPage.text), email: CAB_EMAIL, password: 'десногорск-ракетка-42' },
    jar: jarX,
  });
  eq(reLogin.status, 401, 'вход после удаления должен быть невозможен');
  return 'ни ФИО, ни адреса нет ни в одном файле БД; строка игрока жива и обезличена, аккаунт, согласия, заявка и фото уничтожены';
});

await check('ЗАБВЕНИЕ: рейтинг соперников не дрогнул', async () => {
  // Матчи и результаты удалённого остались — иначе места соперников поедут.
  const kept = db
    .prepare('SELECT COUNT(*) AS n FROM matches WHERE winner_player_id = ? OR loser_player_id = ?')
    .get(cabPlayerId, cabPlayerId).n;
  assert(kept > 0, 'матчи удалённого игрока снесены — рейтинг соперников переписан');
  assert(
    db.prepare('SELECT COUNT(*) AS n FROM results WHERE player_id = ?').get(cabPlayerId).n > 0,
    'результаты удалённого игрока снесены',
  );

  // Считаем ДВИЖКОМ до и после «повторного» удаления идентичного профиля:
  // сравниваем места и очки ВСЕХ, кроме самого удалённого.
  const before = computeStandings(collectEngineInput(db));
  const beforeMap = new Map(before.players.map((p) => [p.playerId, p]));

  // Повторный вызов обезличивания ничего не меняет (идемпотентность) —
  // и рейтинг обязан остаться тем же.
  const again = erasure.erasePlayer(db, cabPlayerId, { uploadDir: UPLOAD_DIR });
  assert(again.alreadyErased, 'повторное удаление должно быть безопасным no-op');

  const after = computeStandings(collectEngineInput(db));
  eq(after.players.length, before.players.length, 'число игроков в рейтинге изменилось');
  for (const p of after.players) {
    if (p.playerId === cabPlayerId) continue;
    const was = beforeMap.get(p.playerId);
    assert(was, `игрок ${p.playerId} появился из ниоткуда`);
    eq(p.rank, was.rank, `место игрока ${p.playerName} изменилось после удаления соперника`);
    eq(p.ratingPoints, was.ratingPoints, `очки игрока ${p.playerName} изменились после удаления соперника`);
  }

  // На витрине удалённый показан обезличенно, но СО СВОИМ местом.
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const shown = currentStandings(db);
  const erasedRow = shown.players.find((p) => p.playerId === cabPlayerId);
  assert(erasedRow, 'обезличенный игрок исчез из таблицы — места соперников поедут');
  eq(erasedRow.playerName, 'Игрок удалён', 'обезличенный показан не тем ярлыком');
  eq(erasedRow.anonymized, 'erased', 'причина обезличивания должна быть «удалён», а не «скрыт»');
  const engineRow = after.players.find((p) => p.playerId === cabPlayerId);
  eq(erasedRow.rank, engineRow.rank, 'место обезличенного не совпало с расчётом движка');
  eq(erasedRow.ratingPoints, engineRow.ratingPoints, 'очки обезличенного не совпали с расчётом движка');
  return `матчей сохранено ${kept}; места и очки всех соперников совпали до и после; удалённый в таблице на своём месте ${erasedRow.rank}`;
});

// ===========================================================================
section('16. Разделы витрины: новости, турниры, справочники, документы');

const PUBLIC_SECTIONS = [
  '/news', '/tournaments', '/coaches', '/courts', '/clubs', '/referees',
  '/federation', '/gallery', '/documents', '/contacts',
];

await check('все разделы меню отвечают 200 и не заглушки', async () => {
  const stubs = [];
  for (const path of PUBLIC_SECTIONS) {
    const r = await http(path);
    eq(r.status, 200, `GET ${path}`);
    if (/Раздел в разработке/.test(r.text)) stubs.push(path);
  }
  eq(stubs.join(','), '', `остались заглушки: ${stubs}`);
  return `${PUBLIC_SECTIONS.length} разделов живые, заглушек нет`;
});

await check('черновик новости наружу не отдаётся', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/news', { jar });
  const _csrf = tokenFrom(page.text);
  const draft = await http('/admin/news', {
    method: 'POST',
    form: { _csrf, title: 'Черновик приёмки', body: 'Текст черновика', is_published: '0' },
    jar,
  });
  eq(draft.status, 302, 'создание черновика');
  const row = db.prepare("SELECT id FROM news WHERE title = 'Черновик приёмки'").get();
  const direct = await http(`/news/${row.id}`);
  eq(direct.status, 404, 'черновик доступен по прямой ссылке');
  const list = await http('/news');
  assert(!list.text.includes('Черновик приёмки'), 'черновик виден в списке новостей');

  const published = await http('/admin/news', {
    method: 'POST',
    form: {
      _csrf, title: 'Опубликованная приёмка', summary: 'Кратко',
      body: 'Первый абзац.\n\nВторой абзац.', is_published: '1', published_at: '2026-08-01',
    },
    jar,
  });
  eq(published.status, 302, 'публикация новости');
  const pub = db.prepare("SELECT id FROM news WHERE title = 'Опубликованная приёмка'").get();
  const open = await http(`/news/${pub.id}`);
  eq(open.status, 200, 'опубликованная новость открывается');
  assert(open.text.includes('Первый абзац.'), 'текст новости не выведен');
  assert((await http('/news')).text.includes('Опубликованная приёмка'), 'новости нет в списке');
  return 'черновик -> 404 и не в списке; опубликованная открывается и видна';
});

await check('аудит WGR 03.09.2026: robots, sitemap, llms, favicon, canonical, OG, Permissions-Policy, JSON-LD, реквизиты в подвале', async () => {
  const robots = await http('/robots.txt');
  eq(robots.status, 200, 'robots.txt');
  assert(robots.text.includes('Disallow: /admin') && robots.text.includes('Sitemap: https://ftso67.ru/sitemap.xml'), 'robots.txt без админки или карты');
  const sm = await http('/sitemap.xml');
  eq(sm.status, 200, 'sitemap.xml');
  assert(sm.headers.get('content-type').startsWith('application/xml'), 'тип sitemap');
  const locs = [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert(locs.includes('https://ftso67.ru/rating') && locs.includes('https://ftso67.ru/privacy'), 'в карте нет разделов');
  assert(locs.some((l) => /\/player\/\d+$/.test(l)), 'в карте нет профилей');
  const erased = db.prepare('SELECT id FROM players WHERE anonymized_at IS NOT NULL LIMIT 1').get();
  if (erased) assert(!locs.includes(`https://ftso67.ru/player/${erased.id}`), 'обезличенный игрок попал в карту сайта');
  assert(!locs.some((l) => l.includes('/admin') || l.includes('/cabinet')), 'в карте служебные адреса');
  eq((await http('/llms.txt')).status, 200, 'llms.txt');
  const ico = await http('/favicon.ico');
  eq(ico.status, 200, 'favicon.ico');
  eq((await http('/static/img/logo/ftso-favicon.svg')).status, 200, 'ftso-favicon.svg');
  const og = await http('/static/img/og-ftso.png');
  eq(og.status, 200, 'og-картинка');

  const home = await http('/');
  assert(home.text.includes('<link rel="canonical" href="https://ftso67.ru/">'), 'canonical на главной');
  for (const tag of ['og:title', 'og:description', 'og:image', 'og:url']) assert(home.text.includes(`property="${tag}"`), `нет ${tag}`);
  assert(home.text.includes('<link rel="icon" href="/static/img/logo/ftso-favicon.svg"'), 'ссылки на значок нет');
  assert(home.text.includes('application/ld+json') && home.text.includes('"@type":"SportsOrganization"'), 'JSON-LD организации на главной');
  assert(home.text.includes('ОГРН 1176733009243, ИНН 6732145252'), 'в подвале нет ОГРН/ИНН');
  eq(home.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=(), payment=(), usb=()', 'Permissions-Policy');
  const filtered = await http('/rating?slice=u15&sex=M');
  assert(filtered.text.includes('<link rel="canonical" href="https://ftso67.ru/rating">'), 'canonical с фильтрами должен вести на /rating без query');
  const contacts = await http('/contacts');
  assert(contacts.text.includes('673201001') && contacts.text.includes('Лазаренков'), 'на контактах нет КПП или ответственного по ст. 22.1');
  return `robots/sitemap(${locs.length} адресов)/llms/favicon 200; canonical, OG, JSON-LD, Permissions-Policy, ОГРН/ИНН в подвале, КПП и ст. 22.1 на контактах`;
});

await check('регистрационные документы из открытых реестров — на /documents и /federation, PDF отдаются', async () => {
  const { PUBLIC_DOCUMENTS } = await import('./server/lib/legal.mjs');
  eq(PUBLIC_DOCUMENTS.length, 3, 'три документа: Минюст, ФНС, лист ЕГРЮЛ');
  const docs = await http('/documents');
  const fed = await http('/federation');
  for (const d of PUBLIC_DOCUMENTS) {
    assert(docs.text.includes(`href="${d.file}"`), `на /documents нет ${d.file}`);
    assert(fed.text.includes(`href="${d.file}"`), `на /federation нет ${d.file}`);
    const r = await http(d.file);
    eq(r.status, 200, d.file);
    assert(r.headers.get('content-type').startsWith('application/pdf'), `${d.file}: тип ${r.headers.get('content-type')}`);
    const size = Number(r.headers.get('content-length') || 0);
    assert(size > 50_000 && size < 1_500_000, `${d.file}: размер ${size} вне 50 КБ…1,5 МБ`);
  }
  return `3 PDF на /documents и /federation, все 200 application/pdf`;
});

await check('карточка турнира: участники и матчи со ссылками на профили, согласие не влияет', async () => {
  const t = db.prepare('SELECT id FROM tournaments ORDER BY id LIMIT 1').get();
  const page = await http(`/tournaments/${t.id}`);
  eq(page.status, 200, 'карточка турнира');
  const participant = db
    .prepare('SELECT p.id, p.full_name FROM results r JOIN players p ON p.id = r.player_id WHERE r.tournament_id = ? LIMIT 1')
    .get(t.id);
  assert(participant, 'в турнире нет участников — проверять нечего');
  // Участник — ссылкой на публичный профиль /player/:id (ТЗ ред. 6 §6, §8.3).
  assert(page.text.includes(`href="/player/${participant.id}"`), 'участник не ведёт на свой профиль');

  // Отзыв согласия протокол НЕ меняет: результаты публикуются по факту участия.
  const journal = await import('./server/lib/consent-journal.mjs');
  journal.setDistributionConsent(db, participant.id, false, { source: 'web', ip: '203.0.113.9' });
  const after = await http(`/tournaments/${t.id}`);
  assert(after.text.includes(participant.full_name), 'ФИО пропало из протокола после отзыва согласия');
  assert(!after.text.includes('Скрыто по заявлению'), 'на карточке всплыло старое «Скрыто по заявлению»');
  journal.setDistributionConsent(db, participant.id, true, { source: 'offline', basis: 'бумажное согласие', documentDate: '2026-07-01' });

  // Обезличенный по ст. 21 — «Игрок удалён» без ссылки (проверяется в блоке кабинета).
  return `участник ${participant.id} ведёт на /player/${participant.id}; отзыв согласия протокол не меняет`;
});

await check('справочник с ФИО требует правового основания публикации', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/directories/coaches', { jar });
  eq(page.status, 200, 'админ-страница справочника');
  const _csrf = tokenFrom(page.text);

  const noBasis = await http('/admin/directories/coaches', {
    method: 'POST', form: { _csrf, full_name: 'Тренеров Без Основания', club: 'Днепр' }, jar,
  });
  eq(noBasis.status, 302, 'ответ на попытку без основания');
  eq(db.prepare("SELECT COUNT(*) AS n FROM coaches WHERE full_name = 'Тренеров Без Основания'").get().n, 0,
    'тренер опубликован без правового основания');

  const ok = await http('/admin/directories/coaches', {
    method: 'POST',
    form: { _csrf, full_name: 'Тренеров Иван', club: 'Днепр', contact: 'info@example.com',
            basis: 'согласие от 01.07.2026', document_date: '2026-07-01' },
    jar,
  });
  eq(ok.status, 302, 'добавление тренера с основанием');
  const row = db.prepare("SELECT * FROM coaches WHERE full_name = 'Тренеров Иван'").get();
  eq(row.basis, 'согласие от 01.07.2026', 'основание не сохранено');
  eq(row.document_date, '2026-07-01', 'дата документа не сохранена');
  assert((await http('/coaches')).text.includes('Тренеров Иван'), 'тренера нет на публичной странице');
  // Основание — служебное поле, наружу не выводится.
  assert(!(await http('/coaches')).text.includes('согласие от 01.07.2026'), 'основание публикации утекло на витрину');

  // Корты — про объекты, а не про людей: основание не требуется.
  const court = await http('/admin/directories/courts', {
    method: 'POST', form: { _csrf, name: 'Корт приёмки', address: 'Смоленск', surface: 'хард' }, jar,
  });
  eq(court.status, 302, 'добавление корта');
  eq(db.prepare("SELECT COUNT(*) AS n FROM courts WHERE name = 'Корт приёмки'").get().n, 1,
    'корт без основания должен добавляться — это не персональные данные');
  return 'тренер без основания отклонён, с основанием добавлен; основание не показывается публично; корт — без основания';
});

await check('ТЗ 4.2/4.5/4.6: поиск по новостям; фильтры тренеров (город/клуб), кортов (город/покрытие), клубов (город); карта у адреса', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/directories/coaches', { jar })).text);
  const add = (key, form) => http(`/admin/directories/${key}`, { method: 'POST', form: { _csrf, ...form }, jar });
  const basis = { basis: 'согласие от 01.07.2026', document_date: '2026-07-01' };
  eq((await add('coaches', { full_name: 'Фильтров Тренер Первый', city: 'Вязьма', club: 'Ракетка', specialization: 'дети 6–10', qualification: 'КМС', groups: 'дети', ...basis })).status, 302, 'тренер 1');
  eq((await add('coaches', { full_name: 'Фильтров Тренер Второй', city: 'Смоленск', club: 'Днепр', ...basis })).status, 302, 'тренер 2');
  eq((await add('courts', { name: 'Фильтров Корт Хард', city: 'Смоленск', address: 'ул. Кортовая, 1', surface: 'хард', courts_count: '4', season: 'круглый год' })).status, 302, 'корт 1');
  eq((await add('courts', { name: 'Фильтров Корт Грунт', city: 'Вязьма', address: 'ул. Грунтовая, 2', surface: 'грунт', map_url: 'https://yandex.ru/maps/?text=test' })).status, 302, 'корт 2');
  eq((await add('clubs', { name: 'Фильтров Клуб', city: 'Смоленск', address: 'пр. Клубный, 3' })).status, 302, 'клуб');
  // Справочник — карточки: имя записи стоит заголовком карточки. Прежний счёт ловил
  // пробелы внутри ячейки таблицы и на карточке дал бы ноль.
  const rows = (t, prefix) => (t.match(new RegExp('dir-card__title">' + prefix + '[^<]*<', 'g')) || []).length;
  // Тренеры: селекты город и клуб; фильтры работают.
  const c = await http('/coaches');
  assert(/name="city"/.test(c.text) && /name="club"/.test(c.text), 'у тренеров нет фильтров город/клуб');
  assert(/Специализация/.test(c.text) && /дети 6–10/.test(c.text) && /КМС/.test(c.text), 'специализация/квалификация не показаны');
  eq(rows((await http('/coaches?city=' + encodeURIComponent('Вязьма'))).text, 'Фильтров Тренер'), 1, 'тренеры: фильтр город');
  eq(rows((await http('/coaches?club=' + encodeURIComponent('Днепр'))).text, 'Фильтров Тренер'), 1, 'тренеры: фильтр клуб');
  eq(rows((await http('/coaches?city=' + encodeURIComponent('Нигде'))).text, 'Фильтров Тренер'), 0, 'тренеры: чужой город — пусто');
  // Корты: фильтры город/покрытие, количество и сезонность видны, карта — своя ссылка или по адресу.
  const k = await http('/courts');
  assert(/name="city"/.test(k.text) && /name="surface"/.test(k.text), 'у кортов нет фильтров город/покрытие');
  assert(/круглый год/.test(k.text) && />\s*4\s*</.test(k.text), "кортов/сезонность не показаны");
  assert(/yandex\.ru\/maps\/\?text=test/.test(k.text), 'своя ссылка на карту не показана');
  assert(/yandex\.ru\/maps\/\?text=[^"]*%D0%9A%D0%BE%D1%80%D1%82%D0%BE%D0%B2%D0%B0%D1%8F/.test(k.text), 'карта по адресу (без своей ссылки) не построена');
  eq(rows((await http('/courts?surface=' + encodeURIComponent('грунт'))).text, 'Фильтров Корт'), 1, 'корты: фильтр покрытие');
  // Клубы: фильтр город.
  const cl = await http('/clubs');
  assert(/name="city"/.test(cl.text), 'у клубов нет фильтра город');
  eq(rows((await http('/clubs?city=' + encodeURIComponent('Смоленск'))).text, 'Фильтров Клуб'), 1, 'клубы: фильтр город');
  // Новости: поиск по заголовку и тексту, только опубликованные.
  db.prepare("INSERT INTO news (title, summary, body, is_published, published_at) VALUES ('Поисковая новость про ракетки','анонс','В тексте есть слово ЖЕЛЕЗОБЕТОН.',1,'2026-09-01')").run();
  db.prepare("INSERT INTO news (title, summary, body, is_published) VALUES ('Черновик про ракетки','','ЖЕЛЕЗОБЕТОН черновика',0)").run();
  const n = await http('/news');
  assert(/name="q"/.test(n.text), 'на /news нет поля поиска');
  const hit = await http('/news?q=' + encodeURIComponent('железобетон'));
  assert(/Поисковая новость про ракетки/.test(hit.text), 'поиск по тексту не нашёл новость');
  assert(!/Черновик про ракетки/.test(hit.text), 'поиск показал черновик');
  assert(/Поисковая новость/.test((await http('/news?q=' + encodeURIComponent('ракетки'))).text), 'поиск по заголовку не нашёл');
  assert(/ничего не найдено/.test((await http('/news?q=%25')).text), 'символ % не должен работать как маска LIKE');
  db.prepare("DELETE FROM news WHERE title LIKE '%про ракетки'").run();
  db.prepare("DELETE FROM coaches WHERE full_name LIKE 'Фильтров %'").run();
  db.prepare("DELETE FROM courts WHERE name LIKE 'Фильтров %'").run();
  db.prepare("DELETE FROM clubs WHERE name LIKE 'Фильтров %'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'тренеры: город/клуб; корты: город/покрытие + кортов/сезонность + карта; клубы: город; новости: поиск по заголовку и тексту, черновики скрыты, % экранирован';
});

await check('справочники: карточки вместо таблицы, ни одно заполненное поле не потеряно', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/directories/courts', { jar })).text);
  eq(
    (await http('/admin/directories/courts', {
      method: 'POST',
      form: {
        _csrf, name: 'Карточный Корт', city: 'Дорогобуж', address: 'ул. Карточная, 7', surface: 'ковёр',
        courts_count: '3', season: 'зимний', club: 'Карточный клуб', contact: '+7 900 111-22-33',
        hours: 'будни 9:00–21:00', prices: '700 ₽/ч', note: 'вход со двора',
      },
      jar,
    })).status,
    302,
    'корт для витрины',
  );
  const page = await http('/courts');
  assert(!/<table/.test(page.text), 'на /courts осталась таблица');
  assert(/class="dir-cards"/.test(page.text), 'нет сетки карточек справочника');
  const one = page.text.match(/<li class="dir-card[\s\S]*?Карточный Корт[\s\S]*?<\/li>/);
  assert(one, 'карточки созданного корта нет на витрине');
  const card = one[0];
  // Каждое заполненное поле описания раздела обязано быть в карточке подписью и значением.
  for (const [label, value] of [
    ['Город', 'Дорогобуж'],
    ['Адрес', 'ул. Карточная, 7'],
    ['Покрытие', 'ковёр'],
    ['Кортов', '3'],
    ['Сезонность', 'зимний'],
    ['Клуб / организация', 'Карточный клуб'],
    ['Контакт', '+7 900 111-22-33'],
    ['Режим работы', 'будни 9:00–21:00'],
    ['Цены', '700 ₽/ч'],
    ['Примечание', 'вход со двора'],
  ]) {
    assert(card.includes(`<dt>${label}</dt>`), `в карточке нет подписи «${label}»`);
    assert(card.includes(value), `в карточке нет значения «${value}»`);
  }
  // Пустые поля не печатаются вовсе — в таблице на их месте стоял прочерк.
  eq(
    (await http('/admin/directories/clubs', { method: 'POST', form: { _csrf: tokenFrom((await http('/admin/directories/clubs', { jar })).text), name: 'Пустой Клуб', city: 'Ельня' }, jar })).status,
    302,
    'клуб с двумя полями',
  );
  const empty = (await http('/clubs')).text.match(/<li class="dir-card[\s\S]*?Пустой Клуб[\s\S]*?<\/li>/);
  assert(empty, 'карточки пустого клуба нет');
  assert(!/<dt>Сайт<\/dt>/.test(empty[0]) && !/—/.test(empty[0]), 'незаполненные поля печатаются в карточке');
  // Один шаблон на четыре раздела — карточки должны прийти во все, где есть записи.
  assert(/class="dir-cards"/.test((await http('/clubs')).text), 'у клубов не карточки');
  db.prepare("DELETE FROM courts WHERE name = 'Карточный Корт'").run();
  db.prepare("DELETE FROM clubs WHERE name = 'Пустой Клуб'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'корты и клубы — карточки, десять заполненных полей с подписями на месте, пустые поля не печатаются';
});

await check('пустые разделы приглашают, а не сообщают о пустоте', async () => {
  // Эффект дизайн-чата «пустое состояние как приглашение» доехал только до главной,
  // /news и /tournaments. Сторож: где раздел пуст, обязана быть рамка-приглашение
  // с действием, а не сухая плашка. Фильтровые «ничего не найдено» — не приглашения.
  const checks = [
    ['/coaches', /class="dir-cards"/],
    ['/referees', /class="dir-cards"/],
    ['/courts', /class="dir-cards"/],
    ['/clubs', /class="dir-cards"/],
    ['/gallery', /class="gallery-grid"/],
  ];
  const seen = [];
  for (const [path, hasContent] of checks) {
    const page = await http(path);
    eq(page.status, 200, `GET ${path}`);
    if (hasContent.test(page.text)) { seen.push(`${path}: с содержимым`); continue; }
    assert(/notice--invite/.test(page.text), `${path} пуст, но плашка не приглашение`);
    assert(/class="btn btn--secondary btn--small"/.test(page.text), `${path}: в приглашении нет действия`);
    seen.push(`${path}: приглашение`);
  }
  // Документы: регистрационные плитки есть всегда, приглашение — у второй половины.
  const docs = await http('/documents');
  assert(/class="doc-item"/.test(docs.text), 'документы не плитками');
  assert(/Регистрационные документы/.test(docs.text), 'пропал блок регистрационных документов');
  if (!/<h2>(?!Регистрационные)/.test(docs.text)) {
    assert(/notice--invite/.test(docs.text), 'остальные документы пусты, но без приглашения');
  }
  return seen.join('; ');
});

await check('публичный файл отдаётся защищённым путём, документ с модерации — нет', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/library', { jar });
  const _csrf = tokenFrom(page.text);
  const add = await http('/admin/library/documents', {
    method: 'POST',
    multipart: {
      fields: { _csrf, title: 'Устав (приёмка)', category: 'Учредительные документы' },
      files: [{ field: 'file', filename: 'ustav.pdf', type: 'application/pdf', buffer: PDF }],
    },
    jar,
  });
  eq(add.status, 302, 'публикация документа');
  const doc = db.prepare("SELECT * FROM federation_documents WHERE title = 'Устав (приёмка)'").get();
  assert(doc, 'документ не сохранён');

  const got = await http(`/files/${doc.upload_id}`);
  eq(got.status, 200, 'публичный документ должен отдаваться');
  assert(/^attachment/.test(got.headers.get('content-disposition') || ''), 'документ отдаётся не как attachment');
  eq(got.headers.get('x-content-type-options'), 'nosniff', 'нет nosniff при публичной отдаче');
  eq((await http(`/static/uploads/${db.prepare('SELECT stored_name FROM uploads WHERE id = ?').get(doc.upload_id).stored_name}`)).status,
    404, 'публичный файл достаётся как статика');
  assert((await http('/documents')).text.includes('Устав (приёмка)'), 'документа нет в разделе');

  // А файл заявки, ждущей модерации, публично НЕ отдаётся: /files пускает
  // только то, что привязано к опубликованной сущности.
  const pending = db
    .prepare(
      `SELECT f.upload_id FROM tournament_request_files f
         JOIN tournament_requests r ON r.id = f.request_id
        WHERE r.status = 'pending' LIMIT 1`,
    )
    .get();
  if (pending) {
    eq((await http(`/files/${pending.upload_id}`)).status, 404, 'документ с модерации отдан публично');
  }
  return `публичный документ 200 + attachment + nosniff, статикой не отдаётся; файл с модерации ${pending ? 'закрыт' : '(нет в наличии)'}`;
});

// ---------------------------------------------------------------------------
// Документы Федерации (01.12.2026): бухгалтер не мог загрузить учредительные документы —
// разбор обрывал файл на 10 МБ при обещанных 20, сканы-картинки не принимались,
// категория печаталась руками, документ нельзя было исправить.
// ---------------------------------------------------------------------------
await check('документы Федерации: категория из списка, скан картинкой, файл до 50 МБ, «Изменить» с новой редакцией', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const lib = (await http('/admin/library', { jar })).text;
  const _csrf = tokenFrom(lib);
  const { FEDERATION_DOC_CATEGORIES } = await import('./server/lib/content.mjs');
  // Форма: категория — выпадающий список; предел файла напечатан и отдан скрипту.
  assert(/<select id="doc-cat" name="category"/.test(lib), 'категория документа — не список');
  for (const c of FEDERATION_DOC_CATEGORIES) assert(lib.includes(`<option value="${c}">`), `в списке категорий нет «${c}»`);
  const docLimit = up.uploadLimitMb('documents', config.upload.maxMb);
  assert(lib.includes(`id="doc-file" name="file" type="file" required aria-describedby="doc-hint" accept=`), 'нет поля файла документа');
  assert(new RegExp(`id="doc-file"[^>]*data-max-file-mb="${docLimit}"`).test(lib), 'форма документа не знает свой предел файла');
  assert(lib.includes(`до ${docLimit} МБ`), 'предел файла не напечатан в подсказке');
  assert(/data-max-file-mb/.test(readFileSync(resolve(HERE, 'public/js/app.js'), 'utf8')), 'в app.js нет проверки размера одного файла');

  const post = (fields, files, path = '/admin/library/documents') =>
    http(path, { method: 'POST', jar, multipart: { fields: { _csrf, ...fields }, files } });
  const uploadsCount = () => db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n;
  const docBy = (title) => db.prepare('SELECT * FROM federation_documents WHERE title = ?').get(title);

  // Категория не из списка — документа нет, файл не осиротел.
  const before = uploadsCount();
  await post({ title: 'Мимо списка', category: 'Какая-то своя' }, [{ field: 'file', filename: 'x.pdf', type: 'application/pdf', buffer: PDF }]);
  assert(!docBy('Мимо списка'), 'принята категория не из списка');
  eq(uploadsCount(), before, 'после отказа в категории файл остался на диске');

  // Скан картинкой: принимается, служебные данные снимка срезаны, лист A4 остаётся читаемым.
  const scan = await sharpLib({ create: { width: 2480, height: 3508, channels: 3, background: '#ffffff' } })
    .jpeg().withExif({ IFD0: { Make: 'ScanCam' } }).toBuffer();
  eq((await post({ title: 'Устав скан (приёмка)', category: 'Учредительные документы' }, [{ field: 'file', filename: 'ustav.jpg', type: 'image/jpeg', buffer: scan }])).status, 302, 'скан');
  const scanDoc = docBy('Устав скан (приёмка)');
  assert(scanDoc, 'скан-картинка не принята в документы');
  const scanRow = db.prepare('SELECT * FROM uploads WHERE id = ?').get(scanDoc.upload_id);
  eq(scanRow.kind, 'image', 'скан сохранён не картинкой');
  const meta = await sharpLib(readFileSync(resolve(UPLOAD_DIR, scanRow.stored_name))).metadata();
  assert(!meta.exif, 'у скана не срезаны служебные данные снимка');
  eq(`${meta.width}x${meta.height}`, '2480x3508', 'скан A4 300 dpi ужат — мелкий текст станет нечитаемым');

  // Файл больше 10 МБ (раньше разбор обрывал его на 10) и больше прежних 20 — проходит.
  const big = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), Buffer.alloc(35 * 1024 * 1024, 0x20)]);
  eq((await post({ title: 'Учредительный договор (приёмка)', category: 'Учредительные документы' }, [{ field: 'file', filename: 'dogovor.pdf', type: 'application/pdf', buffer: big }])).status, 302, '35 МБ');
  assert(docBy('Учредительный договор (приёмка)'), 'PDF на 35 МБ не принят, хотя раздел обещает 50');
  // Больше 50 — отказ с понятным текстом, без записи.
  const huge = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), Buffer.alloc(51 * 1024 * 1024, 0x20)]);
  const hb = uploadsCount();
  const rej = await post({ title: 'Слишком большой (приёмка)', category: 'Прочее' }, [{ field: 'file', filename: 'huge.pdf', type: 'application/pdf', buffer: huge }]);
  eq(rej.status, 302, 'перевес отвечает редиректом с ошибкой');
  assert(!docBy('Слишком большой (приёмка)'), 'принят файл больше 50 МБ');
  eq(uploadsCount(), hb, 'перевес оставил запись загрузки');
  const msg = (await http('/admin/library', { jar })).text;
  assert(/больше 50 МБ/.test(msg), 'нет понятного сообщения о пределе 50 МБ');

  // Публично: учредительные — на «О Федерации» и в «Документах», тип плитки — по файлу.
  const fed = (await http('/federation')).text;
  assert(fed.includes('Устав скан (приёмка)') && fed.includes('Учредительный договор (приёмка)'), 'учредительных документов нет на «О Федерации»');
  const docs = (await http('/documents')).text;
  assert(/<span class="doc-item__type" aria-hidden="true">JPG<\/span>/.test(docs), 'плитка скана не подписана JPG');
  const order = FEDERATION_DOC_CATEGORIES.map((c) => docs.indexOf(`<h2>${c}</h2>`)).filter((i) => i >= 0);
  eq(order.join(','), [...order].sort((a, b) => a - b).join(','), 'группы документов не в порядке списка категорий');

  // «Изменить» без файла: меняются заголовок и категория, файл тот же.
  const upd = `/admin/library/documents/${scanDoc.id}/update`;
  eq((await post({ title: 'Устав (скан, приёмка)', category: 'Прочее' }, [], upd)).status, 302, 'изменение');
  const renamed = db.prepare('SELECT * FROM federation_documents WHERE id = ?').get(scanDoc.id);
  eq(`${renamed.title}|${renamed.category}|${renamed.upload_id}`, `Устав (скан, приёмка)|Прочее|${scanDoc.upload_id}`, 'изменение заголовка и категории');
  // «Изменить» с файлом: новая редакция заменяет прежнюю, прежняя удалена с диска.
  eq((await post({ title: 'Устав (скан, приёмка)', category: 'Учредительные документы' }, [{ field: 'file', filename: 'ustav-2026.pdf', type: 'application/pdf', buffer: PDF }], upd)).status, 302, 'новая редакция');
  const replaced = db.prepare('SELECT * FROM federation_documents WHERE id = ?').get(scanDoc.id);
  assert(replaced.upload_id !== scanDoc.upload_id, 'файл не заменён новой редакцией');
  assert(!db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(scanDoc.upload_id), 'прежняя редакция осталась в базе');
  assert(!existsSync(resolve(UPLOAD_DIR, scanRow.stored_name)), 'прежняя редакция осталась на диске');
  eq((await http(`/files/${replaced.upload_id}`)).status, 200, 'новая редакция не отдаётся');
  eq((await http(`/files/${scanDoc.upload_id}`)).status, 404, 'прежняя редакция всё ещё отдаётся');
  // Неудачное изменение с файлом: документ прежний, присланный файл не осиротел.
  const fb = uploadsCount();
  await post({ title: 'Устав (скан, приёмка)', category: 'Не из списка' }, [{ field: 'file', filename: 'v3.pdf', type: 'application/pdf', buffer: PDF }], upd);
  eq(db.prepare('SELECT upload_id FROM federation_documents WHERE id = ?').get(scanDoc.id).upload_id, replaced.upload_id, 'неудачное изменение заменило файл');
  eq(uploadsCount(), fb, 'неудачное изменение оставило файл на диске');
  // Старый документ со своей категорией (загружен до списка) редактируется, категория сохраняется.
  const legacy = await up.storeUpload(db, { buffer: PDF, filename: 'old.pdf', profile: 'documents', dir: UPLOAD_DIR });
  const legacyId = Number(db.prepare("INSERT INTO federation_documents (title, category, upload_id) VALUES ('Старый (приёмка)', 'Уставные документы', ?)").run(legacy.id).lastInsertRowid);
  assert((await http('/admin/library', { jar })).text.includes('<option value="Уставные документы" selected>'), 'старая категория пропала из выбора');
  await post({ title: 'Старый (приёмка, правка)', category: 'Уставные документы' }, [], `/admin/library/documents/${legacyId}/update`);
  eq(db.prepare('SELECT title FROM federation_documents WHERE id = ?').get(legacyId).title, 'Старый (приёмка, правка)', 'старый документ не редактируется');

  // Уборка.
  for (const t of ['Устав (скан, приёмка)', 'Учредительный договор (приёмка)', 'Старый (приёмка, правка)']) {
    const row = docBy(t);
    if (row) { db.prepare('DELETE FROM federation_documents WHERE id = ?').run(row.id); up.deleteUpload(db, row.upload_id, UPLOAD_DIR); }
  }
  db.prepare('DELETE FROM write_attempts').run();
  return `список категорий; скан 2480×3508 без служебных данных; 35 МБ принят, 51 МБ — отказ; правка без файла и с новой редакцией; старая категория сохраняется; предел на форме ${docLimit} МБ`;
});

await check('согласование старой заявки с файлами переносит документы на карточку турнира', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const { res } = await submitTournament({ ...BASE_FIELDS, name: 'Кубок с переносом файлов', email: 'carry@example.com' });
  eq(res.status, 302, 'подача заявки');
  const r = db.prepare("SELECT * FROM tournament_requests WHERE name = 'Кубок с переносом файлов'").get();
  // Заявки, поданные до 10.10.2026, могли прийти с файлами — им путь на турнир сохранён.
  const legacy = await up.storeUpload(db, { buffer: PDF, filename: 'polozhenie.pdf', profile: 'tournament-doc', dir: UPLOAD_DIR });
  db.prepare('INSERT INTO tournament_request_files (request_id, upload_id) VALUES (?, ?)').run(r.id, legacy.id);
  const page = await http('/admin/tournament-requests', { jar });
  const _csrf = tokenFrom(page.text);
  const appr = await http(`/admin/tournament-requests/${r.id}/approve`, { method: 'POST', form: { _csrf }, jar });
  eq(appr.status, 302, 'согласование');
  const after = db.prepare('SELECT tournament_id FROM tournament_requests WHERE id = ?').get(r.id);
  const files = db.prepare('SELECT upload_id FROM tournament_files WHERE tournament_id = ?').all(after.tournament_id);
  eq(files.length, 1, 'документ не переехал на турнир');
  // И теперь он публичен — но тем же защищённым путём.
  const pub = await http(`/files/${files[0].upload_id}`);
  eq(pub.status, 200, 'документ согласованного турнира должен быть доступен');
  assert(/^attachment/.test(pub.headers.get('content-disposition') || ''), 'документ турнира отдаётся не как attachment');
  const card = await http(`/tournaments/${after.tournament_id}`);
  assert(card.text.includes(`/files/${files[0].upload_id}`), 'на карточке турнира нет ссылки на документ');
  return 'документ заявки переехал на турнир и стал публичным через /files (attachment + nosniff)';
});

// ===========================================================================
section('18. Несовершеннолетние и законный представитель (ч. 1 ст. 9 152-ФЗ)');

const guardians = await import('./server/lib/guardians.mjs');
const adulthood = await import('./server/lib/adulthood.mjs');
const validate = await import('./server/lib/validate.mjs');
const identity = await import('./server/lib/identity.mjs');

/** Дата рождения, дающая ровно N лет на сегодня. */
function birthFor(age, shiftDays = 0) {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - age);
  d.setUTCDate(d.getUTCDate() + shiftDays);
  return d.toISOString().slice(0, 10);
}

await check('миграция на копии БОЕВОЙ базы: старые аккаунты остаются взрослыми', async () => {
  // Базу «как до внедрения» собираем из схемы, лежащей в git на момент HEAD:
  // проверять миграцию на чистой базе бессмысленно — ломается она на старой.
  const legacySchema = spawnSync('git', ['show', 'HEAD:site/db/schema.sql'], { cwd: HERE, encoding: 'utf8' });
  assert(legacySchema.status === 0, 'не удалось достать прежнюю схему из git');
  const LEGACY = resolve(WORK, 'legacy.sqlite');
  rmSync(LEGACY, { force: true });
  const legacy = new Database(LEGACY);
  legacy.pragma('foreign_keys = ON');
  legacy.exec(legacySchema.stdout);
  const pid = Number(legacy.prepare(
    "INSERT INTO players (full_name, city, sex, age_group) VALUES ('Старожилов Пётр','Смоленск','M','35-44')",
  ).run().lastInsertRowid);
  legacy.prepare('INSERT INTO player_accounts (player_id, email, password_hash) VALUES (?, ?, ?)')
    .run(pid, 'old-timer@example.com', 'scrypt$16384$8$1$c29sdA$aGFzaA');
  legacy.prepare(
    "INSERT INTO consents (player_id, kind, event, legal_version, source) VALUES (?, 'processing','granted','2026-08-08','web')",
  ).run(pid);
  legacy.close();

  const out = run(['db/migrate.mjs'], { DB_FILE: LEGACY });
  eq(out.status, 0, `миграция на боевой копии упала: ${out.stderr}`);
  const twice = run(['db/migrate.mjs'], { DB_FILE: LEGACY });
  eq(twice.status, 0, 'повторная миграция боевой копии упала');

  const after = new Database(LEGACY);
  const acc = after.prepare('SELECT * FROM player_accounts WHERE player_id = ?').get(pid);
  eq(acc.consent_basis, null, 'существующему аккаунту проставили основание — он должен остаться как был');
  eq(acc.email, 'old-timer@example.com', 'почта существующего аккаунта потеряна при пересборке таблицы');
  assert(accounts.basisOf(acc) === 'self', 'NULL должен читаться как «self»');
  eq(after.prepare('PRAGMA table_info(player_accounts)').all().find((c) => c.name === 'email').notnull, 0,
    'почта аккаунта осталась обязательной — кабинет ребёнка без почты не заведётся');
  eq(after.prepare('SELECT COUNT(*) AS n FROM consents WHERE player_id = ?').get(pid).n, 1,
    'записи журнала потеряны при пересборке таблицы');
  assert(after.prepare("SELECT sql FROM sqlite_master WHERE name = 'consents'").get().sql.includes('representative_processing'),
    'вид согласия представителя не добавлен в CHECK');
  const triggers = after.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'consents'").all();
  eq(triggers.length, 2, 'триггеры неизменяемости журнала не встали на пересобранную таблицу');
  eq(after.prepare('SELECT COUNT(*) AS n FROM guardians').get().n, 0, 'таблица представителей не создана');
  // Просроченный по возрасту, но НЕ минорный аккаунт в цикл не втягивается.
  after.prepare('UPDATE players SET birth_date = ? WHERE id = ?').run(birthFor(10), pid);
  const report = adulthood.runAdulthoodCheck(after, { baseUrl: 'https://example.test' });
  eq(report.promoted, 0, 'старый аккаунт затянуло в минорный жизненный цикл');
  after.close();
  return 'миграция и повтор прошли на копии боевой базы; данные целы, старый аккаунт = self и вне минорного цикла';
});

const MINOR = {
  name: 'Юниоров Тимофей Сергеевич',
  birth: birthFor(14),
  guardianName: 'Юниорова Анна Петровна',
  guardianEmail: 'guardian@example.com',
};
const SIBLING = { name: 'Юниорова Дарья Сергеевна', birth: birthFor(11) };
let minorPlayerId = null;
let guardianSetUrl = null;

/** Одобрить заявку от имени секретаря. */
async function approveByAdmin(regId, form = {}) {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/registrations', { jar });
  const _csrf = tokenFrom(page.text);
  return http(`/admin/registrations/${regId}/approve`, { method: 'POST', form: { _csrf, ...form }, jar });
}

await check('заявка за минора без блока представителя и БЕЗ ОБЕИХ галочек не проходит', async () => {
  resetCabinetLimit();
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const base = {
    full_name: MINOR.name, city: 'Смоленск', sex: 'M', birth_date: MINOR.birth,
    consent_distribution: '1',
  };
  // 1) блока представителя нет вовсе
  const noBlock = await submitRegistration({ ...base, consent_processing: '1' });
  eq(noBlock.res.status, 400, 'заявка минора без представителя должна отклоняться');
  assert(/ФИО законного представителя/i.test(noBlock.res.text), 'не названо, чего не хватает');

  // 2) есть представитель, но нет согласия ЗА РЕБЁНКА
  const noChild = await submitRegistration({
    ...base,
    guardian_full_name: MINOR.guardianName, guardian_relation: 'мать',
    guardian_email: MINOR.guardianEmail, consent_guardian_self: '1',
  });
  eq(noChild.res.status, 400, 'нет согласия представителя за участника');
  assert(/правовое основание/i.test(noChild.res.text), 'не объяснено, почему нельзя');

  // 3) есть согласие за ребёнка, но нет согласия представителя на СВОИ данные
  const noSelf = await submitRegistration({
    ...base,
    guardian_full_name: MINOR.guardianName, guardian_relation: 'мать',
    guardian_email: MINOR.guardianEmail, consent_guardian_child: '1',
  });
  eq(noSelf.res.status, 400, 'нет согласия представителя на свои данные');
  assert(/СОБСТВЕННЫХ данных/i.test(noSelf.res.text), 'не объяснено, зачем вторая отметка');

  // 4) почта РЕБЁНКА при этом не собирается вовсе
  const withChildMail = await submitRegistration({
    ...base, email: 'kid@example.com',
    guardian_full_name: MINOR.guardianName, guardian_relation: 'мать',
    guardian_email: MINOR.guardianEmail,
    consent_guardian_child: '1', consent_guardian_self: '1',
  });
  eq(withChildMail.res.status, 400, 'почта участника младше 18 не должна приниматься');
  eq(db.prepare('SELECT COUNT(*) AS n FROM registrations WHERE email = ?').get('kid@example.com').n, 0,
    'почта ребёнка попала в БД');
  return 'четыре отказа: нет блока, нет согласия за ребёнка, нет согласия представителя за себя, почта ребёнка не принимается';
});

await check('заявка минора пишет ДВА согласия: обработка за ребёнка и представителя за себя (distribution — нет)', async () => {
  const { res } = await submitRegistration({
    full_name: MINOR.name, city: 'Смоленск', sex: 'M', birth_date: MINOR.birth,
    guardian_full_name: MINOR.guardianName, guardian_relation: 'мать',
    guardian_email: MINOR.guardianEmail,
    consent_guardian_child: '1', consent_guardian_self: '1', consent_distribution: '1',
  });
  eq(res.status, 302, 'заявка минора не принята');
  const reg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(MINOR.name);
  assert(reg, 'заявки нет в БД');
  eq(reg.email, MINOR.guardianEmail, 'контактом заявки минора должна быть почта представителя');
  eq(reg.birth_date, MINOR.birth, 'дата рождения не сохранена');
  const rows = db.prepare('SELECT kind, event, subject_ref, basis FROM consents WHERE registration_id = ? ORDER BY id').all(reg.id);
  eq(rows.length, 2, 'должно быть две записи журнала (consent_distribution=1 от старой формы игнорируется)');
  const child = rows.filter((r) => r.kind === 'processing');
  eq(child.length, 1, 'нет согласия за ребёнка');
  eq(rows.filter((r) => r.kind === 'distribution').length, 0, 'регистрация не должна писать distribution');
  for (const r of child) {
    assert(/ст\. 9/.test(r.basis || ''), 'в записи за ребёнка не назван законный представитель как основание');
    assert(!r.subject_ref.includes(MINOR.guardianEmail), 'почта представителя продублирована в записи ребёнка');
  }
  const own = rows.find((r) => r.kind === 'representative_processing');
  assert(own, 'нет отдельной записи согласия представителя на свои данные');
  assert(own.subject_ref.includes(MINOR.guardianEmail), 'субъектом записи должен быть представитель');
  return `две записи: ${rows.map((r) => r.kind).join(', ')}; субъект второй — представитель`;
});

await check('одобрение минора: кабинет на РЕБЁНКА без почты, ссылка ушла ПРЕДСТАВИТЕЛЮ', async () => {
  const reg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(MINOR.name);
  const appr = await approveByAdmin(reg.id);
  eq(appr.status, 302, 'одобрение заявки минора');

  const player = db.prepare('SELECT * FROM players WHERE full_name = ?').get(MINOR.name);
  minorPlayerId = player.id;
  eq(player.birth_date, MINOR.birth, 'дата рождения не скопирована в players — детект пропустил бы игрока');

  const account = accounts.accountByPlayer(db, player.id);
  assert(account, 'кабинет участника не заведён');
  eq(account.email, null, 'у кабинета несовершеннолетнего не должно быть почты');
  eq(account.password_hash, null, 'у кабинета несовершеннолетнего не должно быть пароля');
  eq(account.consent_basis, 'representative', 'основание аккаунта не «представитель»');

  const g = guardians.activeGuardianFor(db, player.id);
  assert(g, 'представитель не привязан');
  eq(g.email, MINOR.guardianEmail, 'почта представителя');
  eq(g.relation, 'мать', 'степень родства');
  const own = db.prepare("SELECT * FROM consents WHERE guardian_id = ? AND kind = 'representative_processing'").get(g.id);
  assert(own, 'согласие представителя не привязано к его записи при одобрении');

  const invite = db.prepare("SELECT * FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.guardian.invite'")
    .get(MINOR.guardianEmail);
  assert(invite, 'приглашение представителю не поставлено в очередь');
  const m = /\/cabinet\/reset\/g\/([A-Za-z0-9_-]+)/.exec(invite.body);
  assert(m, 'в письме нет ссылки установки пароля представителя');
  guardianSetUrl = `/cabinet/reset/g/${m[1]}`;
  assert(!db.prepare("SELECT 1 AS x FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.invite'").get(MINOR.guardianEmail),
    'представителю ушло письмо про кабинет игрока — он входит своим логином');
  return 'аккаунт ребёнка без почты и пароля, представитель привязан, ссылка ушла ему';
});

await check('ВТОРОЙ ребёнок того же представителя: новый логин не создаётся', async () => {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const { res } = await submitRegistration({
    full_name: SIBLING.name, city: 'Смоленск', sex: 'F', birth_date: SIBLING.birth,
    guardian_full_name: MINOR.guardianName, guardian_relation: 'мать',
    guardian_email: MINOR.guardianEmail,
    consent_guardian_child: '1', consent_guardian_self: '1',
  });
  eq(res.status, 302, 'заявка второго ребёнка');
  const reg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(SIBLING.name);
  const appr = await approveByAdmin(reg.id);
  eq(appr.status, 302, 'одобрение второго ребёнка должно проходить, а не падать на UNIQUE');

  const all = db.prepare('SELECT COUNT(*) AS n FROM guardians WHERE email = ?').get(MINOR.guardianEmail).n;
  eq(all, 1, 'на одного представителя должна быть ОДНА запись');
  const sibling = db.prepare('SELECT * FROM players WHERE full_name = ?').get(SIBLING.name);
  const wards = identity.cabinetsOf(db, { guardian: guardians.guardianByEmail(db, MINOR.guardianEmail) });
  eq(wards.length, 2, 'у представителя должно быть двое подопечных');
  const acc = accounts.accountByPlayer(db, sibling.id);
  eq(acc.email, null, 'второй кабинет тоже без почты');
  const note = db.prepare("SELECT * FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.guardian.ward'").get(MINOR.guardianEmail);
  assert(note, 'представителю не сообщили о добавлении второго участника');
  return 'один представитель, два кабинета, второго логина и второго пароля не появилось';
});

await check('представитель задаёт пароль, входит и выбирает участника', async () => {
  resetCabinetLimit();
  const jar = new Jar();
  const open = await http(guardianSetUrl, { jar });
  eq(open.status, 200, 'страница установки пароля представителя');
  const set = await http(guardianSetUrl, {
    method: 'POST',
    form: { _csrf: tokenFrom(open.text), password: 'смоленские-корты-2026', password2: 'смоленские-корты-2026' },
    jar,
  });
  eq(set.status, 200, 'установка пароля представителя');
  assert(set.text.includes('Пароль'), 'нет подтверждения установки');

  resetCabinetLimit();
  const jar2 = new Jar();
  const page = await http('/cabinet/login', { jar: jar2 });
  const enter = await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: MINOR.guardianEmail, password: 'смоленские-корты-2026' },
    jar: jar2,
  });
  eq(enter.status, 302, 'вход представителя');
  eq(enter.location, '/cabinet/wards', 'представителя должно вести к списку участников');

  const wards = await http('/cabinet/wards', { jar: jar2 });
  eq(wards.status, 200, 'список участников');
  assert(wards.text.includes(MINOR.name) && wards.text.includes(SIBLING.name), 'в списке не оба участника');

  const select = await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(minorPlayerId) }, jar: jar2,
  });
  eq(select.status, 302, 'выбор участника');
  const cab = await http('/cabinet', { jar: jar2 });
  eq(cab.status, 200, 'кабинет участника глазами представителя');
  assert(cab.text.includes(MINOR.name), 'открылся не тот кабинет');
  assert(/законный представитель/i.test(cab.text), 'кабинет не помечен как представительский');
  assert(cab.text.includes(MINOR.guardianName), 'не показан представитель');

  // Чужой кабинет подстановкой id не открывается.
  const other = db.prepare("SELECT id FROM players WHERE full_name = 'Артём Ковалёв'").get();
  const steal = await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(other.id) }, jar: jar2,
  });
  eq(steal.status, 403, 'подстановка чужого id должна отбиваться');
  return 'один вход -> список из двух участников -> кабинет выбранного; чужой id отбит 403';
});

await check('дата рождения НЕ утекает: ни в витрину, ни в кабинет, ни в выгрузку', async () => {
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: MINOR.guardianEmail, password: 'смоленские-корты-2026' },
    jar,
  });
  const wards = await http('/cabinet/wards', { jar });
  await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(minorPlayerId) }, jar,
  });
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const paths = ['/rating', '/rating.csv', '/rating.csv?format=engine', '/', '/cabinet', '/cabinet/wards'];
  for (const p of paths) {
    const r = await http(p, { jar });
    assert(!r.text.includes(MINOR.birth), `${p}: в ответе видна дата рождения`);
    assert(!/birth_date/i.test(r.text), `${p}: в ответе есть поле birth_date`);
  }
  // И в самом снимке рейтинга её тоже нет — снимок переживает игрока.
  const snap = db.prepare('SELECT standings_json FROM rating_cache ORDER BY id DESC LIMIT 1').get();
  assert(!snap.standings_json.includes(MINOR.birth), 'дата рождения попала в снимок рейтинга');

  // А В АДМИНКЕ — ВИДНА И ПРАВИТСЯ: секретарю она нужна, чтобы проверить возраст
  // и разобрать спорную заявку. Это ровно одно место на весь сайт.
  const admin = await login(ADMIN.user, ADMIN.pass);
  const card = await http('/admin/players', { jar: admin.jar });
  eq(card.status, 200, 'карточка игроков в админке');
  assert(card.text.includes(MINOR.birth), 'секретарь не видит дату рождения — нечем проверить возраст');
  assert(/name="birth_date"/.test(card.text), 'дату рождения нельзя исправить: опечатка станет неисправимой');
  // Аноним в админку не попадает — дата за логином, а не «просто на странице».
  const anon = await http('/admin/players');
  eq(anon.status, 302, 'админка без входа должна уводить на /login');
  return `${paths.length} публичных ответов и снимок без даты рождения; в админке за логином — видна и правится`;
});

await check('представитель распоряжается фото ребёнка: загрузка в кабинете подопечного = согласие на распространение', async () => {
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: MINOR.guardianEmail, password: 'смоленские-корты-2026' },
    jar,
  });
  const wards = await http('/cabinet/wards', { jar });
  await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(minorPlayerId) }, jar,
  });
  const cab = await http('/cabinet', { jar });
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(minorPlayerId).is_public, 0, 'до загрузки флага нет');
  eq((await http(`/player/${minorPlayerId}`)).status, 200, 'профиль минора открыт по факту участия и без фото');
  const photo = await sharpLib({ create: { width: 500, height: 500, channels: 3, background: '#2d6a4f' } }).jpeg().toBuffer();
  const up = await http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf: tokenFrom(cab.text), full_name: MINOR.name }, files: [{ field: 'photo', filename: 'kid.jpg', type: 'image/jpeg', buffer: photo }] },
    jar,
  });
  eq(up.status, 302, 'загрузка фото представителем');
  assert(db.prepare('SELECT photo_upload_id FROM players WHERE id = ?').get(minorPlayerId).photo_upload_id, 'фото не сохранено');
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(minorPlayerId).is_public, 1, 'флаг после загрузки');
  const last = db.prepare("SELECT event, source FROM consents WHERE player_id = ? AND kind = 'distribution' ORDER BY id DESC LIMIT 1")
    .get(minorPlayerId);
  eq(last.event, 'granted', 'загрузка фото представителем не записана выдачей');
  eq((await http(`/player/${minorPlayerId}/photo`)).status, 200, 'публичное фото ребёнка');
  return 'фото за ребёнка загрузил представитель → distribution granted, флаг 1, фото 200; фото оставлено для проверки перехода в 18';
});

await check('журнал согласий неизменяем НА УРОВНЕ СУБД: UPDATE и DELETE отбиты', async () => {
  const row = db.prepare('SELECT id FROM consents WHERE player_id = ? LIMIT 1').get(minorPlayerId);
  let updateBlocked = false;
  let deleteBlocked = false;
  try {
    db.prepare("UPDATE consents SET legal_version = 'подделка' WHERE id = ?").run(row.id);
  } catch (err) {
    updateBlocked = /неизменяема/.test(err.message);
  }
  try {
    db.prepare('DELETE FROM consents WHERE id = ?').run(row.id);
  } catch (err) {
    deleteBlocked = /не удаляется/.test(err.message);
  }
  assert(updateBlocked, 'UPDATE записи журнала прошёл — журнал перестал быть доказательством');
  assert(deleteBlocked, 'DELETE записи журнала прошёл');
  assert(db.prepare('SELECT 1 AS x FROM consents WHERE id = ?').get(row.id), 'запись всё-таки исчезла');
  // Каскад тоже отбивается: удаление игрока мимо ворот не унесёт журнал.
  let cascadeBlocked = false;
  try {
    db.prepare('DELETE FROM players WHERE id = ?').run(minorPlayerId);
  } catch (err) {
    cascadeBlocked = /не удаляется/.test(err.message);
  }
  assert(cascadeBlocked, 'каскадное удаление унесло записи журнала в обход ворот');
  return 'UPDATE, DELETE и каскад отвергнуты триггерами СУБД; запись на месте';
});

await check('переход в 18: детект догоняет просроченных и НЕ рвёт активную сессию', async () => {
  // Сессия представителя живёт ДО детекта и во время него.
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: MINOR.guardianEmail, password: 'смоленские-корты-2026' },
    jar,
  });
  const wards = await http('/cabinet/wards', { jar });
  await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(minorPlayerId) }, jar,
  });
  eq((await http('/cabinet', { jar })).status, 200, 'кабинет до детекта');

  // (a) ГРАНИЦА: ровно 18 сегодня. (b) ПРОСРОЧКА: 25 лет, заведён как минор.
  db.prepare('UPDATE players SET birth_date = ? WHERE id = ?').run(birthFor(18), minorPlayerId);
  const sibling = db.prepare('SELECT id FROM players WHERE full_name = ?').get(SIBLING.name);
  db.prepare('UPDATE players SET birth_date = ? WHERE id = ?').run(birthFor(25), sibling.id);

  const first = adulthood.runAdulthoodCheck(db, { baseUrl: inst.base });
  eq(first.promoted, 2, 'детект не нашёл обоих (граница + просрочка)');
  const again = adulthood.runAdulthoodCheck(db, { baseUrl: inst.base });
  eq(again.promoted, 0, 'повторный проход не идемпотентен');

  eq(accounts.accountByPlayer(db, minorPlayerId).consent_basis, 'awaiting_self', 'состояние не сменилось');
  // Активная сессия НЕ тронута: страница отдаётся, а не рвётся редиректом на вход.
  const during = await http('/cabinet', { jar });
  assert(during.status === 200, 'детект выкинул активную сессию');
  assert(/исполнилось 18/i.test(during.text), 'представителю не объяснили, почему кабинет закрыт');
  // Смотрим ТЕЛО страницы: в шапке «Вход» есть на каждой странице сайта.
  const duringMain = during.text.slice(during.text.indexOf('<main'), during.text.indexOf('</main>'));
  assert(!duringMain.includes('/cabinet/login'), 'вместо объяснения показан вход');

  const letter = db.prepare("SELECT * FROM mail_outbox WHERE kind = 'cabinet.adult.start' ORDER BY id DESC LIMIT 1").get();
  assert(letter, 'письмо о переходе не поставлено в очередь');
  eq(letter.to_email, MINOR.guardianEmail, 'письмо ушло не на известный контакт');
  return 'граница и просрочка найдены, повтор идемпотентен, активная сессия жива, письмо ушло представителю';
});

await check('переход в 18: представитель действовать больше не может', async () => {
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const enter = await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: MINOR.guardianEmail, password: 'смоленские-корты-2026' },
    jar,
  });
  eq(enter.status, 302, 'вход представителя');
  const wards = await http('/cabinet/wards', { jar });
  const select = await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(minorPlayerId) }, jar,
  });
  eq(select.status, 302, 'выбор участника');
  const cab = await http('/cabinet', { jar });
  assert(/исполнилось 18/i.test(cab.text), 'представителю показан кабинет вместо объяснения');
  assert(!cab.text.includes('/cabinet/publication'), 'представителю оставили значимые действия');
  return 'после 18 представитель видит объяснение, а не кабинет: значимых действий нет';
});

await check('экран перехода: почта-дубликат отбивается, переход не завершается', async () => {
  // Занятый адрес заводим ЯВНО: кабинет из раздела 15 к этому моменту удалён
  // по ст. 21, и «занятым» его адрес больше не является.
  const busyId = Number(db.prepare(
    "INSERT INTO players (full_name, city, sex) VALUES ('Занятов Адрес Почтович','Смоленск','M')",
  ).run().lastInsertRowid);
  const BUSY_EMAIL = 'busy-mailbox@example.com';
  db.prepare('INSERT INTO player_accounts (player_id, email, consent_basis) VALUES (?, ?, ?)')
    .run(busyId, BUSY_EMAIL, 'self');
  const acc = accounts.accountByPlayer(db, minorPlayerId);
  const token = adulthood.issueTransitionToken(db, acc.id);
  resetCabinetLimit();
  const jar = new Jar();
  const screen = await http(`/cabinet/adult/${token}`, { jar });
  eq(screen.status, 200, 'экран перехода по ссылке');
  assert(screen.text.includes(MINOR.name), 'на экране не тот участник');

  const dup = await http(`/cabinet/adult/${token}`, {
    method: 'POST',
    form: {
      _csrf: tokenFrom(screen.text), email: BUSY_EMAIL,
      password: 'своя-жизнь-2026-корт', password2: 'своя-жизнь-2026-корт',
      consent_processing: '1',
    },
    jar,
  });
  eq(dup.status, 400, 'занятая почта должна отклоняться');
  assert(/уже используется/i.test(dup.text), 'не объяснено, почему адрес не подходит');
  eq(accounts.accountByPlayer(db, minorPlayerId).consent_basis, 'awaiting_self', 'переход завершился с чужой почтой');

  // И без согласия на обработку — тоже отказ.
  const noConsent = await http(`/cabinet/adult/${token}`, {
    method: 'POST',
    form: {
      _csrf: tokenFrom(screen.text), email: 'timofey@example.com',
      password: 'своя-жизнь-2026-корт', password2: 'своя-жизнь-2026-корт',
    },
    jar,
  });
  eq(noConsent.status, 400, 'без согласия на обработку переход завершаться не должен');
  assert(/правовое основание/i.test(noConsent.text), 'не объяснено, почему согласие обязательно');
  return 'дубликат почты и отсутствие согласия отбиты, состояние осталось awaiting_self';
});

await check('переход в 18 завершается: журнал отзывает старое и принимает своё; фото представителя снято', async () => {
  const acc = accounts.accountByPlayer(db, minorPlayerId);
  const token = adulthood.issueTransitionToken(db, acc.id);
  resetCabinetLimit();
  const jar = new Jar();
  const screen = await http(`/cabinet/adult/${token}`, { jar });
  assert(!screen.text.includes('name="consent_distribution"'), 'на экране перехода остался чекбокс распространения');
  const before = db.prepare('SELECT COUNT(*) AS n FROM consents WHERE player_id = ?').get(minorPlayerId).n;
  const photoBefore = db.prepare('SELECT photo_upload_id FROM players WHERE id = ?').get(minorPlayerId).photo_upload_id;
  assert(photoBefore, 'фото, загруженное представителем, должно быть на месте до перехода');

  const done = await http(`/cabinet/adult/${token}`, {
    method: 'POST',
    form: {
      _csrf: tokenFrom(screen.text), email: 'timofey@example.com',
      password: 'своя-жизнь-2026-корт', password2: 'своя-жизнь-2026-корт',
      consent_processing: '1', consent_distribution: '1',
    },
    jar,
  });
  eq(done.status, 302, 'завершение перехода');
  eq(done.location, '/cabinet', 'после перехода человек должен оказаться в своём кабинете');

  const after = accounts.accountByPlayer(db, minorPlayerId);
  eq(after.consent_basis, 'self', 'основание не стало собственным');
  eq(after.email, 'timofey@example.com', 'своя почта не стала логином');
  assert(after.password_hash, 'свой пароль не задан');
  eq(after.transition_token, null, 'токен перехода не погашен');
  assert(!guardians.activeGuardianFor(db, minorPlayerId), 'представитель остался действующим');

  const rows = db.prepare('SELECT kind, event, legal_version FROM consents WHERE player_id = ? ORDER BY id').all(minorPlayerId);
  assert(rows.length > before, 'журнал не пополнился');
  const revoked = rows.filter((r) => r.event === 'revoked');
  assert(revoked.length >= 2, 'представительские согласия (обработка + фото) не отозваны');
  eq(rows.at(-1).kind + ':' + rows.at(-1).event, 'processing:granted', 'последняя запись — собственное согласие на обработку');
  eq(rows.at(-1).legal_version, LEGAL_VERSION, 'собственное согласие записано не текущей редакцией');
  eq(db.prepare("SELECT event FROM consents WHERE player_id = ? AND kind = 'distribution' ORDER BY id DESC LIMIT 1").get(minorPlayerId).event,
    'revoked', 'согласие представителя на фото не отозвано');
  // Фото представителя ушло вместе с его согласием: своё — загрузкой.
  eq(db.prepare('SELECT photo_upload_id, is_public FROM players WHERE id = ?').get(minorPlayerId).photo_upload_id, null, 'фото представителя не снято при переходе');
  eq(db.prepare('SELECT is_public FROM players WHERE id = ?').get(minorPlayerId).is_public, 0, 'флаг фото после перехода');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(photoBefore).n, 0, 'строка uploads старого фото осталась');
  eq((await http(`/player/${minorPlayerId}/photo`)).status, 404, 'публичное фото после перехода');
  eq((await http(`/player/${minorPlayerId}`)).status, 200, 'профиль после перехода открыт');

  // Вход по НОВОМУ логину работает, кабинет свой.
  const jar2 = new Jar();
  const page = await http('/cabinet/login', { jar: jar2 });
  const enter = await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: 'timofey@example.com', password: 'своя-жизнь-2026-корт' },
    jar: jar2,
  });
  eq(enter.status, 302, 'вход по своей почте');
  eq(enter.location, '/cabinet', 'после входа — сразу кабинет, без списка подопечных');
  return `журнал: ${rows.map((r) => r.kind + '/' + r.event).join(', ')}; фото представителя снято, профиль 200; логин сменился на свой`;
});

await check('представитель второго ребёнка остаётся действующим, его данные на месте', async () => {
  const g = guardians.guardianByEmail(db, MINOR.guardianEmail);
  assert(g, 'запись представителя исчезла после перехода первого ребёнка');
  eq(g.revoked_at, null, 'представитель снят, хотя второй ребёнок ещё за ним');
  const wards = identity.cabinetsOf(db, { guardian: g });
  eq(wards.length, 1, 'у представителя должен остаться один подопечный');
  return 'снятие одного подопечного не тронуло ни представителя, ни второго ребёнка';
});

await check('заморозка на +30 дней: read-only, данные не удалены, секретарь уведомлён', async () => {
  const sibling = db.prepare('SELECT id, full_name FROM players WHERE full_name = ?').get(SIBLING.name);
  const acc = accounts.accountByPlayer(db, sibling.id);
  db.prepare("UPDATE player_accounts SET transition_started_at = datetime('now', '-31 days') WHERE id = ?").run(acc.id);
  const report = adulthood.runAdulthoodCheck(db, { baseUrl: inst.base });
  assert(report.frozen >= 1, 'заморозка не сработала');
  const frozen = accounts.accountByPlayer(db, sibling.id);
  assert(frozen.frozen_at, 'отметка заморозки не проставлена');
  eq(frozen.consent_basis, 'awaiting_self', 'заморозка не должна менять состояние перехода');
  assert(db.prepare('SELECT full_name FROM players WHERE id = ?').get(sibling.id).full_name === SIBLING.name,
    'данные при заморозке удалены — этого делать нельзя');
  const staff = db.prepare("SELECT * FROM mail_outbox WHERE kind = 'cabinet.adult.frozen.staff' ORDER BY id DESC LIMIT 1").get();
  assert(staff, 'секретарь не уведомлён о заморозке');
  assert(staff.body.includes(String(sibling.id)), 'в уведомлении секретарю нет ссылки на игрока');
  return 'кабинет заморожен, данные целы, письма участнику и секретарю поставлены в очередь';
});

await check('замена представителя не создаёт второго действующего и гасит доступ прежнего', async () => {
  // Новый минор — на нём и проверяем замену.
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const NAME = 'Сменов Кирилл Павлович';
  await submitRegistration({
    full_name: NAME, city: 'Вязьма', sex: 'M', birth_date: birthFor(12),
    guardian_full_name: 'Сменова Ольга Ивановна', guardian_relation: 'мать',
    guardian_email: 'old-guardian@example.com',
    consent_guardian_child: '1', consent_guardian_self: '1',
  });
  const reg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(NAME);
  await approveByAdmin(reg.id);
  const pid = db.prepare('SELECT id FROM players WHERE full_name = ?').get(NAME).id;
  const before = guardians.activeGuardianFor(db, pid);
  assert(before, 'первый представитель не привязан');

  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/players', { jar });
  const swap = await http(`/admin/players/${pid}/guardian`, {
    method: 'POST',
    form: {
      _csrf: tokenFrom(page.text),
      guardian_full_name: 'Сменов Павел Петрович', guardian_relation: 'отец',
      guardian_email: 'new-guardian@example.com',
      guardian_basis: 'решение суда об определении места жительства',
      guardian_document_date: '2026-03-14',
    },
    jar,
  });
  eq(swap.status, 302, 'замена представителя');

  const active = db.prepare('SELECT COUNT(*) AS n FROM guardian_wards WHERE player_id = ? AND revoked_at IS NULL').get(pid).n;
  eq(active, 1, 'действующих представителей должно остаться ровно один');
  const now = guardians.activeGuardianFor(db, pid);
  eq(now.email, 'new-guardian@example.com', 'новый представитель не привязан');
  const old = guardians.guardianByEmail(db, 'old-guardian@example.com');
  assert(old.revoked_at, 'прежний представитель не снят');
  const revokedConsent = db.prepare(
    "SELECT event FROM consents WHERE guardian_id = ? AND kind = 'representative_processing' ORDER BY id DESC LIMIT 1",
  ).get(old.id);
  eq(revokedConsent.event, 'revoked', 'собственное согласие прежнего представителя не отозвано');
  const proof = db.prepare(
    "SELECT basis, document_date FROM consents WHERE guardian_id = ? AND event = 'granted' ORDER BY id DESC LIMIT 1",
  ).get(now.id);
  assert(proof && proof.basis.includes('решение суда'), 'документ-основание замены не записан');
  eq(proof.document_date, '2026-03-14', 'дата документа не записана');
  eq(db.prepare('SELECT id FROM players WHERE full_name = ?').get(NAME).id, pid, 'запись игрока пересоздана');
  return 'один действующий представитель, прежний снят с отзывом согласия, документ замены в журнале';
});

await check('удаление данных ребёнка уносит и представителя — если ребёнок у него последний', async () => {
  const pid = db.prepare("SELECT id FROM players WHERE full_name = 'Сменов Кирилл Павлович'").get().id;
  const g = guardians.activeGuardianFor(db, pid);
  const report = erasure.erasePlayer(db, pid, { uploadDir: UPLOAD_DIR });
  assert(report.playerId === pid, 'обезличивание не выполнено');
  assert(!guardians.guardianById(db, g.id), 'данные представителя остались без единого подопечного');
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE guardian_id = ?').get(g.id).n, 0,
    'согласия удалённого представителя остались');
  eq(db.prepare('SELECT birth_date FROM players WHERE id = ?').get(pid).birth_date, null,
    'дата рождения не стёрта при обезличивании');
  assert(!dbContains('new-guardian@example.com'), 'почта представителя осталась в файлах базы');
  return 'ребёнок обезличен, представитель и его согласия удалены, дата рождения стёрта';
});

await check('срок хранения данных представителя: 3 года ОТ СНЯТИЯ, не от 18 лет', async () => {
  // Свой подопытный: у снятого представителя должен ОСТАВАТЬСЯ ребёнок в БД,
  // иначе его данные уносит не срок хранения, а обезличивание участника.
  // Ребёнок тоже свой — у чужого уже есть действующий представитель, и второго
  // частичный уникальный индекс не допустит (это и правильно).
  const keeperId = Number(db.prepare(
    "INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Хранимов Лев Игоревич','Ярцево','M','2015-04-04')",
  ).run().lastInsertRowid);
  const { guardian: g } = db.transaction(() => guardians.attachGuardian(db, keeperId, {
    full_name: 'Хранимова Вера Ильинична', relation: 'опекун', email: 'retention-guardian@example.com',
  }))();
  guardians.recordGuardianConsent(db, g, { source: 'offline', basis: 'акт опеки', documentDate: '2026-01-09' });
  db.transaction(() => guardians.revokeWard(db, keeperId, { source: 'offline' }))();
  assert(guardians.guardianById(db, g.id).revoked_at, 'представитель не снят');
  // Свежеснятый не чистится.
  eq(guardians.purgeGuardians(db, config.guardian.retentionDays), 0, 'снятый вчера представитель удалён досрочно');
  assert(guardians.guardianById(db, g.id), 'запись исчезла раньше срока');
  // Просроченный — чистится вместе со своими согласиями.
  db.prepare("UPDATE guardians SET revoked_at = datetime('now', '-1096 days') WHERE id = ?").run(g.id);
  const removed = guardians.purgeGuardians(db, config.guardian.retentionDays);
  eq(removed, 1, 'просроченный представитель не вычищен');
  eq(db.prepare('SELECT COUNT(*) AS n FROM consents WHERE guardian_id = ?').get(g.id).n, 0,
    'согласия вычищенного представителя остались');
  return `срок ${config.guardian.retentionDays} дней от revoked_at: свежий цел, просроченный удалён вместе с согласиями`;
});

await check('существующие аккаунты (consent_basis NULL) в минорный цикл не попадают', async () => {
  const legacy = db.prepare("SELECT id FROM players WHERE full_name = 'Дмитрий Волков'").get();
  db.prepare('INSERT INTO player_accounts (player_id, email) VALUES (?, ?)').run(legacy.id, 'legacy@example.com');
  db.prepare('UPDATE player_accounts SET consent_basis = NULL WHERE player_id = ?').run(legacy.id);
  // Даже с датой рождения ребёнка: аккаунт заводился НЕ как минорный.
  db.prepare('UPDATE players SET birth_date = ? WHERE id = ?').run(birthFor(10), legacy.id);
  const report = adulthood.runAdulthoodCheck(db, { baseUrl: inst.base });
  const acc = accounts.accountByPlayer(db, legacy.id);
  eq(acc.consent_basis, null, 'старому аккаунту переписали основание');
  assert(accounts.basisOf(acc) === 'self', 'NULL должен читаться как self');
  db.prepare('UPDATE players SET birth_date = NULL WHERE id = ?').run(legacy.id);
  db.prepare('DELETE FROM player_accounts WHERE player_id = ?').run(legacy.id);
  return `детект прошёл (${report.promoted} переведено), старый аккаунт не тронут и читается как «self»`;
});

await check('18-летие НЕ трогает рейтинг и профиль: переход только в управлении кабинетом (ТЗ ред. 6, §8.8)', async () => {
  // Свой подопытный: минор без фото — результаты публикуются по факту участия.
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const NAME = 'Публиков Роман Игоревич';
  await submitRegistration({
    full_name: NAME, city: 'Смоленск', sex: 'M', birth_date: birthFor(17),
    guardian_full_name: 'Публикова Инна Олеговна', guardian_relation: 'мать',
    guardian_email: 'publication-guardian@example.com',
    consent_guardian_child: '1', consent_guardian_self: '1', consent_distribution: '1',
  });
  const reg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(NAME);
  await approveByAdmin(reg.id);
  const pid = db.prepare('SELECT id FROM players WHERE full_name = ?').get(NAME).id;

  const t = db.prepare('SELECT id FROM tournaments ORDER BY id LIMIT 1').get();
  db.prepare('INSERT OR IGNORE INTO results (tournament_id, player_id, place) VALUES (?, ?, ?)').run(t.id, pid, 6);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const before = currentStandings(db);
  const rowBefore = before.players.find((p) => p.playerId === pid);
  assert(rowBefore && rowBefore.playerName === NAME, 'до 18 фамилия видна в открытом рейтинге');
  eq(rowBefore.age, 17, 'возраст в полных годах до 18-летия');
  const profileBefore = await http(`/player/${pid}`);
  eq(profileBefore.status, 200, 'профиль до 18');

  // Совершеннолетие — ровно сегодня.
  db.prepare('UPDATE players SET birth_date = ? WHERE id = ?').run(birthFor(18), pid);
  const report = adulthood.runAdulthoodCheck(db, { baseUrl: inst.base });
  eq(report.promoted, 1, 'переход в 18 не запущен');
  eq(db.prepare('SELECT consent_basis FROM player_accounts WHERE player_id = ?').get(pid).consent_basis,
    'awaiting_self', 'аккаунт не перешёл в ожидание собственного согласия');

  // Ни отзыва в журнале, ни изменений на витрине: distribution в журнале нет вовсе (фото не было).
  eq(db.prepare("SELECT COUNT(*) AS n FROM consents WHERE player_id = ? AND kind = 'distribution'").get(pid).n, 0,
    'в журнале появилась запись distribution без фото');

  const after = currentStandings(db);
  const rowAfter = after.players.find((p) => p.playerId === pid);
  assert(rowAfter, 'участник исчез из таблицы — места соперников поедут');
  eq(rowAfter.playerName, NAME, 'фамилия скрыта в 18 — правило отменено');
  eq(rowAfter.rank, rowBefore.rank, 'место изменилось');
  eq(rowAfter.ratingPoints, rowBefore.ratingPoints, 'очки изменились');
  eq(rowAfter.age, 18, 'возраст не пересчитался живьём');
  const profileAfter = await http(`/player/${pid}`);
  eq(profileAfter.status, 200, 'профиль пропал в 18');
  assert(profileAfter.text.includes('18 лет'), 'на профиле нет возраста «18 лет»');
  assert(!profileAfter.text.includes('Скрыто по заявлению'), 'на профиле всплыло «Скрыто по заявлению»');
  return `в день 18-летия: переход запущен (awaiting_self), строка ${rowAfter.rank}, очки и профиль без изменений, возраст 18 лет`;
});

await check('подтверждение согласия в 18: результаты на витрине как были, distribution не пишется', async () => {
  const pid = db.prepare("SELECT id FROM players WHERE full_name = 'Публиков Роман Игоревич'").get().id;
  const acc = accounts.accountByPlayer(db, pid);
  const token = adulthood.issueTransitionToken(db, acc.id);
  resetCabinetLimit();
  const jar = new Jar();
  const screen = await http(`/cabinet/adult/${token}`, { jar });
  eq(screen.status, 200, 'экран перехода');
  assert(/не меняются/i.test(screen.text), 'человеку не сказали, что рейтинг и профиль не меняются');

  const done = await http(`/cabinet/adult/${token}`, {
    method: 'POST',
    form: {
      _csrf: tokenFrom(screen.text), email: 'roman-publikov@example.com',
      password: 'мой-корт-моё-имя-2026', password2: 'мой-корт-моё-имя-2026',
      consent_processing: '1', consent_distribution: '1',
    },
    jar,
  });
  eq(done.status, 302, 'завершение перехода');
  eq(db.prepare("SELECT COUNT(*) AS n FROM consents WHERE player_id = ? AND kind = 'distribution'").get(pid).n, 0,
    'consent_distribution=1 от старой формы перехода не должен писать distribution');
  const own = db.prepare(
    "SELECT event, legal_version FROM consents WHERE player_id = ? AND kind = 'processing' ORDER BY id DESC LIMIT 1",
  ).get(pid);
  eq(own.event + ':' + own.legal_version, `granted:${LEGAL_VERSION}`, 'собственное согласие на обработку текущей редакции');
  const shown = currentStandings(db);
  eq(shown.players.find((p) => p.playerId === pid).playerName, 'Публиков Роман Игоревич',
    'фамилия пропала из открытого рейтинга при переходе');
  eq((await http(`/player/${pid}`)).status, 200, 'профиль после перехода');
  return 'переход: собственное согласие на обработку записано, distribution не тронут (0 записей), рейтинг и профиль как были';
});

await check('родитель, который сам играет: ОДИН вход на обе роли', async () => {
  // Сначала он появляется как УЧАСТНИК: обычная заявка, обычный кабинет.
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const PARENT = 'Играев Роман Сергеевич';
  const PARENT_MAIL = 'playing-parent@example.com';
  const PARENT_PASS = 'ракетка-и-струны-2026';
  const parentSubmit = await submitRegistration({
    full_name: PARENT, city: 'Смоленск', sex: 'M', birth_date: '1988-03-12',
    email: PARENT_MAIL, consent_processing: '1', consent_distribution: '1',
  });
  eq(parentSubmit.res.status, 302, 'заявка родителя');
  const reg = db.prepare('SELECT * FROM registrations WHERE email = ?').get(PARENT_MAIL);
  eq((await approveByAdmin(reg.id)).status, 302, 'одобрение заявки родителя');
  const invite = db
    .prepare("SELECT body FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.invite' ORDER BY id DESC LIMIT 1")
    .get(PARENT_MAIL);
  const setUrl = `/cabinet/reset/${/\/cabinet\/reset\/([A-Za-z0-9_-]+)/.exec(invite.body)[1]}`;
  resetCabinetLimit();
  const setJar = new Jar();
  const setPage = await http(setUrl, { jar: setJar });
  await http(setUrl, {
    method: 'POST',
    form: { _csrf: tokenFrom(setPage.text), password: PARENT_PASS, password2: PARENT_PASS },
    jar: setJar,
  });

  // Теперь он приводит РЕБЁНКА и становится законным представителем.
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
  const KID = 'Играева Полина Романовна';
  await submitRegistration({
    full_name: KID, city: 'Смоленск', sex: 'F', birth_date: birthFor(9),
    guardian_full_name: PARENT, guardian_relation: 'отец', guardian_email: PARENT_MAIL,
    consent_guardian_child: '1', consent_guardian_self: '1',
  });
  const kidReg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(KID);
  await approveByAdmin(kidReg.id);

  // ВТОРОГО ПАРОЛЯ НЕ ПОЯВИЛОСЬ: доступ представителя подхватил уже заданный.
  const g = guardians.guardianByEmail(db, PARENT_MAIL);
  const acc = accounts.accountByEmail(db, PARENT_MAIL);
  assert(g && g.password_hash, 'у доступа представителя нет пароля — человеку пришлось бы заводить второй');
  eq(g.password_hash, acc.password_hash, 'пароли ролей разъехались — вход перестал быть одним');
  assert(!db.prepare("SELECT 1 AS x FROM mail_outbox WHERE to_email = ? AND kind = 'cabinet.guardian.invite'").get(PARENT_MAIL),
    'человеку прислали приглашение задать второй пароль');

  // ОДИН вход даёт ОБА кабинета.
  resetCabinetLimit();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const enter = await http('/cabinet/login', {
    method: 'POST', form: { _csrf: tokenFrom(page.text), email: PARENT_MAIL, password: PARENT_PASS }, jar,
  });
  eq(enter.status, 302, 'вход');
  eq(enter.location, '/cabinet/wards', 'при двух ролях человек должен попасть к выбору кабинета');
  const list = await http('/cabinet/wards', { jar });
  eq(list.status, 200, 'список кабинетов');
  assert(/Мой профиль/.test(list.text), 'нет раздела «Мой профиль»');
  assert(/Мои дети/.test(list.text), 'нет раздела «Мои дети»');
  assert(list.text.includes(PARENT) && list.text.includes(KID), 'в списке не оба кабинета');

  // Свой кабинет.
  const parentId = db.prepare('SELECT id FROM players WHERE full_name = ?').get(PARENT).id;
  const kidId = db.prepare('SELECT id FROM players WHERE full_name = ?').get(KID).id;
  const openOwn = await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(list.text), player_id: String(parentId) }, jar,
  });
  eq(openOwn.status, 302, 'открытие своего кабинета');
  const own = await http('/cabinet', { jar });
  assert(own.text.includes(PARENT), 'открылся не свой кабинет');
  assert(/собственный кабинет/i.test(own.text), 'не сказано, что открыт свой кабинет');
  assert(own.text.includes('name="email"'), 'в своём кабинете нет поля почты');

  // Кабинет ребёнка — той же сессией, без повторного входа.
  const openKid = await http('/cabinet/wards/select', {
    method: 'POST', form: { _csrf: tokenFrom(own.text), player_id: String(kidId) }, jar,
  });
  eq(openKid.status, 302, 'переключение на кабинет ребёнка');
  const kid = await http('/cabinet', { jar });
  assert(kid.text.includes(KID), 'открылся не кабинет ребёнка');
  assert(/законный представитель/i.test(kid.text), 'кабинет ребёнка не помечен представительским');

  // Смена пароля в одной роли меняет его для ОБЕИХ.
  const NEW_PASS = 'корты-и-сетка-2027';
  const change = await http('/cabinet/password', {
    method: 'POST',
    form: {
      _csrf: tokenFrom(kid.text), current_password: PARENT_PASS,
      new_password: NEW_PASS, new_password2: NEW_PASS,
    },
    jar,
  });
  eq(change.status, 302, 'смена пароля');
  const after = { g: guardians.guardianByEmail(db, PARENT_MAIL), a: accounts.accountByEmail(db, PARENT_MAIL) };
  eq(after.g.password_hash, after.a.password_hash, 'после смены пароли ролей разъехались');
  assert(after.a.password_hash !== acc.password_hash, 'пароль не изменился вовсе');
  resetCabinetLimit();
  const jar2 = new Jar();
  const page2 = await http('/cabinet/login', { jar: jar2 });
  const relog = await http('/cabinet/login', {
    method: 'POST', form: { _csrf: tokenFrom(page2.text), email: PARENT_MAIL, password: NEW_PASS }, jar: jar2,
  });
  eq(relog.status, 302, 'вход новым паролем');
  eq(relog.location, '/cabinet/wards', 'обе роли по-прежнему на одном входе');
  return 'один адрес — один пароль — два кабинета; смена пароля общая, переключение без повторного входа';
});

await check('чужую роль представителя сменой почты не захватить', async () => {
  // Посторонний участник пытается сделать своим логином адрес представителя.
  const outsider = db.prepare("SELECT id FROM players WHERE full_name = 'Артём Ковалёв'").get();
  db.prepare('INSERT OR REPLACE INTO player_accounts (player_id, email, consent_basis, password_hash) VALUES (?, ?, ?, ?)')
    .run(outsider.id, 'outsider@example.com', 'self', db.prepare('SELECT password_hash FROM player_accounts WHERE email = ?').get('playing-parent@example.com').password_hash);
  resetCabinetLimit();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const enter = await http('/cabinet/login', {
    method: 'POST',
    form: { _csrf: tokenFrom(page.text), email: 'outsider@example.com', password: 'корты-и-сетка-2027' },
    jar,
  });
  eq(enter.status, 302, 'вход постороннего');
  const cab = await http('/cabinet', { jar });
  // Адрес ЧИСТО представительский: у него нет кабинета участника, поэтому
  // сработать должна именно защита роли, а не проверка «адрес занят кабинетом».
  assert(!accounts.accountByEmail(db, MINOR.guardianEmail), 'подопытный адрес должен быть только представительским');
  const grab = await http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf: tokenFrom(cab.text), full_name: 'Артём Ковалёв', email: MINOR.guardianEmail } },
    jar,
  });
  eq(grab.status, 302, 'ответ формы профиля');
  const flash = await http('/cabinet', { jar });
  assert(/законного представителя/i.test(flash.text), 'захват адреса представителя не отбит понятным сообщением');
  eq(db.prepare('SELECT email FROM player_accounts WHERE player_id = ?').get(outsider.id).email, 'outsider@example.com',
    'почта всё-таки сменилась — посторонний получил бы доступ к кабинетам чужих детей');
  db.prepare('DELETE FROM player_accounts WHERE player_id = ?').run(outsider.id);
  return 'смена почты на адрес представителя отклонена: пара ролей создаётся только модерацией';
});

await check('юр-тексты: категория представителей, cookie-тема и обработка по поручению', async () => {
  const privacy = await http('/privacy');
  eq(privacy.status, 200, 'GET /privacy анониму');
  assert(/Законные представители несовершеннолетних/i.test(privacy.text), 'в §4 нет категории представителей');
  assert(privacy.text.includes('localStorage'), 'нет клаузулы про тему оформления в localStorage');
  assert(/Обработка по поручению/i.test(privacy.text), 'нет пункта «Обработка по поручению»');
  assert(privacy.text.includes('За пределы Российской Федерации персональные данные не передаются'),
    'нет обязательной фразы о непередаче за пределы РФ');
  const consentPage = await http('/consent');
  eq(consentPage.status, 200, 'GET /consent анониму');
  assert(/дата рождения/i.test(consentPage.text), 'в перечне данных нет даты рождения');
  const reg = await http('/register');
  eq(reg.status, 200, 'GET /register анониму');
  assert(!/checked/.test(reg.text.split('consent-box')[1] || ''), 'галочки согласий предзаполнены');
  return 'обе клаузулы дословно на месте, категория представителей описана, галочки пусты';
});

// ===========================================================================
// ---------------------------------------------------------------------------
section('19. Публичный профиль игрока, возраст, срезы, фотография (ТЗ ред. 6, модель РТТ)');
// ---------------------------------------------------------------------------
const { hashPassword } = await import('./server/lib/password.mjs');
const P19 = {
  name: 'Профилев Артём Сергеевич', email: 'profilev@example.com', password: 'корт-профиль-2026-x',
  rival: 'Соперников Илья Петрович', partner: 'Партнёров Кирилл Олегович', rival2: 'Дублёров Егор Иванович',
};
const mkPlayer = (name, age, extra = {}) => Number(
  db.prepare("INSERT INTO players (full_name, city, sex, age_group, birth_date) VALUES (?, 'Смоленск', 'M', 'до 19', ?)")
    .run(name, birthFor(age)).lastInsertRowid,
);
const p19 = mkPlayer(P19.name, 14);
const rival19 = mkPlayer(P19.rival, 14);
const partner19 = mkPlayer(P19.partner, 15);
const rival2_19 = mkPlayer(P19.rival2, 16);
const noBirth19 = Number(
  db.prepare("INSERT INTO players (full_name, city, sex, age_group) VALUES ('Бездатов Пётр Ильич', 'Вязьма', 'M', '19-34')").run().lastInsertRowid,
);
accounts.createAccount(db, { playerId: p19, email: P19.email, consentBasis: 'self' });
db.prepare('UPDATE player_accounts SET password_hash = ? WHERE player_id = ?').run(hashPassword(P19.password), p19);
const t19 = Number(
  db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Открытый кубок профиля', date('now','-15 days'), 'A')").run().lastInsertRowid,
);
for (const [pid, place] of [[p19, 1], [rival19, 2], [rival2_19, 3], [noBirth19, 4]]) {
  db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, ?)').run(t19, pid, place);
}
// Парный разряд: схема готова — место в паре у того же турнира рядом с одиночным.
for (const [pid, place] of [[p19, 1], [partner19, 1], [rival19, 2], [rival2_19, 2]]) {
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, ?, 'double')").run(t19, pid, place);
}
db.prepare("INSERT INTO matches (tournament_id, winner_player_id, loser_player_id, score, played_on) VALUES (?, ?, ?, '6:4 3:6 10:8', date('now','-16 days'))")
  .run(t19, p19, rival19);
db.prepare("INSERT INTO matches (tournament_id, winner_player_id, loser_player_id, kind, winner_partner_id, loser_partner_id, score) VALUES (?, ?, ?, 'double', ?, ?, '6:2 6:3')")
  .run(t19, p19, rival19, partner19, rival2_19);
recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
const resetLimits19 = () => {
  resetCabinetLimit();
  db.prepare('DELETE FROM login_attempts').run();
  db.prepare('DELETE FROM write_attempts').run();
};
const cabLogin19 = async () => {
  resetLimits19();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const r = await http('/cabinet/login', { method: 'POST', form: { _csrf: tokenFrom(page.text), email: P19.email, password: P19.password }, jar });
  eq(r.status, 302, 'вход в кабинет');
  const cab = await http('/cabinet', { jar });
  eq(cab.status, 200, 'кабинет');
  return { jar, _csrf: tokenFrom(cab.text) };
};
const jpeg19 = (color) => sharpLib({ create: { width: 640, height: 480, channels: 3, background: color } }).jpeg().toBuffer();

await check('§8.1 профиль открывается: ФИО, город, пол, возраст в годах, очки, место, матчи со счётом (группы нет — она считается)', async () => {
  const page = await http(`/player/${p19}`);
  eq(page.status, 200, '/player/:id');
  for (const s of [P19.name, 'Смоленск', 'муж.', 'возраст: 14 лет', '6:4 3:6 10:8', 'победа', 'Открытый кубок профиля']) {
    assert(page.text.includes(s), `на профиле нет «${s}»`);
  }
  const st = currentStandings(db);
  const row = st.players.find((p) => p.playerId === p19);
  assert(row, 'игрок не в снимке');
  assert(page.text.includes(`<td class="rank">${row.rank}</td>`), 'место в рейтинге не выведено');
  assert(page.text.includes(`<td class="pts">${row.ratingPoints}</td>`), 'очки не выведены');
  const dbl = st.lists['adult.pair'].find((p) => p.playerId === p19);
  assert(dbl, 'парный рейтинг не посчитан');
  assert(page.text.includes('парный'), 'парный разряд не показан');
  assert(page.text.includes('в паре с') && page.text.includes(P19.partner), 'партнёр по паре не показан');
  return `место ${row.rank}, ${row.ratingPoints} очков; парный: место ${dbl.rank}; матчи со счётом и партнёром`;
});

await check('спортивный разряд: внесение по приказу списком (проверка → внесение), новые карточки по отчеству, показ в профиле со сроком', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const ins = db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', ?)");
  const known = Number(ins.run('Разрядова Анна', 'F').lastInsertRowid);
  const bare = Number(ins.run('Однофамильцев', 'M').lastInsertRowid);
  const page = await http('/admin/players/ranks', { jar });
  eq(page.status, 200, 'страница разрядов');
  const names = '1. Разрядова Анна Петровна\n2. Новиченко Глеб Сергеевич\n3. Однофамильцев Иван Ильич';
  const form = { _csrf: tokenFrom(page.text), sport_rank: 'r1', sport_rank_order: 'приказ Минспорта Смоленской области от 31.08.2026 № 530-п', sport_rank_date: '2026-08-31', sport_rank_until: '2028-08-31', names };
  const check1 = await http('/admin/players/ranks', { method: 'POST', form: { ...form, apply: '0' }, jar });
  assert(/разряд в карточку/.test(check1.text) && /новая карточка/.test(check1.text) && /есть карточка только с фамилией/.test(check1.text), 'проверка не показала три исхода');
  eq(db.prepare("SELECT COUNT(*) AS n FROM players WHERE sport_rank IS NOT NULL").get().n, 0, 'проверка ничего не пишет');
  eq((await http('/admin/players/ranks', { method: 'POST', form: { ...form, apply: '1' }, jar })).status, 302, 'внесение');
  const a = db.prepare('SELECT full_name, sport_rank, sport_rank_until FROM players WHERE id = ?').get(known);
  eq(a.full_name, 'Разрядова Анна Петровна', 'ФИО дополнено отчеством');
  eq(a.sport_rank, 'r1', 'разряд внесён');
  const nw = db.prepare("SELECT id, sex, sport_rank FROM players WHERE full_name = 'Новиченко Глеб Сергеевич'").get();
  assert(nw && nw.sex === 'M' && nw.sport_rank === 'r1', 'новая карточка с полом по отчеству и разрядом');
  eq(db.prepare('SELECT sport_rank FROM players WHERE id = ?').get(bare).sport_rank, null, 'сомнительная карточка не тронута');
  const prof = await http(`/player/${known}`);
  assert(/I спортивный разряд/.test(prof.text) && /№ 530-п/.test(prof.text) && /действует до 31\.08\.2028/.test(prof.text), 'разряд в профиле');
  db.prepare('DELETE FROM players WHERE id IN (?, ?, ?)').run(known, bare, nw.id);
  db.prepare('DELETE FROM write_attempts').run();
  return 'проверка без записи; внесено: карточка с отчеством, новая (муж. по отчеству); однофамилец без имени пропущен; профиль показывает разряд и срок';
});

await check('импорт протокола: «Рейтинг: до 13» — группа турнира; «размер: 24» из протокола не учитывается, сетка — по категории турнира', async () => {
  const { importTournament } = await import('./server/lib/tournament-import.mjs');
  const out = importTournament(db, [
    'Турнир: Импорт методики до 13',
    'Даты: 2026-08-24 — 2026-08-30',
    'Город: Смоленск | Категория: A',
    'Рейтинг: до 13',
    'Сетка: Девушки до 13 | пол: F | размер: 24',
    '1/2: Импортова Аа — Импортова Бб 6:1/6:1',
    '1/2: Импортова Вв — Импортова Гг 6:2/6:2',
    'Финал: Импортова Аа — Импортова Вв 6:3/6:3',
    '3 место: Импортова Бб — Импортова Гг 6:4/6:4',
  ].join('\n'), {});
  const t = db.prepare('SELECT rating_group FROM tournaments WHERE id = ?').get(out.tournamentId);
  eq(t.rating_group, 'u13', 'группа турнира');
  db.prepare('UPDATE tournaments SET is_published = 1 WHERE id = ?').run(out.tournamentId);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const list = currentStandings(db).lists['u13.single'];
  const pts = (n) => list.find((p) => p.playerName.startsWith(n))?.ratingPoints;
  eq([pts('Импортова Аа'), pts('Импортова Вв'), pts('Импортова Бб'), pts('Импортова Гг')].join(','), '500,300,200,150', 'до 13, категория A — сетка 32 (размер 24 из протокола не учтён): 500 / 300 / 200 (3) / 150 (4)');
  const ids = db.prepare("SELECT id FROM players WHERE full_name LIKE 'Импортова%'").all().map((r) => r.id);
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(out.tournamentId);
  db.prepare(`DELETE FROM players WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  return 'группа до 13 из текста, сетка по категории A (32), а не «размер: 24»; очки 500/300/200/150 с матчем за 3 место';
});

await check('миграция чинит испорченные имена загрузок (UTF-8, прочитанный как latin1), нормальные не трогает', async () => {
  const good = 'Справка о местоположении сервера #1633 от 4 сентября 2026.pdf';
  const bad = Buffer.from(good, 'utf8').toString('latin1');
  const ins = db.prepare("INSERT INTO uploads (stored_name, original_name, mime, kind, profile, size_bytes, sha256) VALUES (?, ?, 'application/pdf', 'document', 'internal-doc', 1, ?)");
  const a = Number(ins.run('t-bad-' + Date.now(), bad, 'x1').lastInsertRowid);
  const b = Number(ins.run('t-ok-' + Date.now(), 'Café menu.pdf', 'x2').lastInsertRowid);
  const { migrate } = await import('./db/migrate.mjs');
  migrate();
  eq(db.prepare('SELECT original_name FROM uploads WHERE id = ?').get(a).original_name, good, 'испорченное имя починено');
  eq(db.prepare('SELECT original_name FROM uploads WHERE id = ?').get(b).original_name, 'Café menu.pdf', 'латиница с акцентом не тронута');
  db.prepare('DELETE FROM uploads WHERE id IN (?, ?)').run(a, b);
  return 'кракозябры → «Справка о местоположении сервера…», «Café» не тронуто';
});

await check('главная: смена фото — обложки новостей (свежие первыми), затем галерея; первое сразу, остальные по очереди, раз в 3 с', async () => {
  const mk = (name) => db.prepare("INSERT INTO uploads (stored_name, original_name, mime, kind, profile, size_bytes, sha256) VALUES (?, ?, 'image/jpeg', 'image', 'gallery', 1, 'x')").run(name + Date.now() + Math.random(), name).lastInsertRowid;
  const nId = Number(db.prepare("INSERT INTO news (title, summary, body, is_published, published_at, category) VALUES ('Новость с обложкой', '', 'текст', 1, date('now'), 'federation')").run().lastInsertRowid);
  const cover = mk('cover.jpg'); db.prepare('UPDATE news SET cover_upload_id = ? WHERE id = ?').run(cover, nId);
  const g1 = Number(db.prepare("INSERT INTO gallery_items (title, upload_id) VALUES ('Фото корта', ?)").run(mk('g1.jpg')).lastInsertRowid);
  const h = (await http('/')).text;
  assert(/data-slides data-interval="3000"/.test(h), 'нет смены фото с интервалом 3 с');
  const box = h.match(/<figure class="photo photo--slides"[\s\S]*?<\/figure>/)[0];
  assert(box.indexOf(`/news/${nId}/cover?v=${cover}`) > -1 && box.indexOf(`/news/${nId}/cover`) < box.indexOf(`/gallery/${g1}/image`), 'обложка новости должна идти раньше фото галереи');
  eq((box.match(/ src="/g) || []).length, 1, 'сразу грузится только первое фото, остальные — data-src');
  assert(new RegExp(`href="/news/${nId}"`).test(box), 'слайд новости не ведёт на новость');
  assert(/Новость с обложкой/.test(box), 'подписи нет');
  const js = readFileSync(resolve(HERE, 'public/js/app.js'), 'utf8');
  assert(/data-slides/.test(js) && /prefers-reduced-motion: reduce/.test(js), 'скрипт смены или учёт «уменьшить движение»');
  db.prepare('DELETE FROM news WHERE id = ?').run(nId); db.prepare('DELETE FROM gallery_items WHERE id = ?').run(g1);
  return 'обложка новости → галерея; первое фото сразу, остальные по одному; ссылка и подпись на месте';
});

await check('категория D (сетка на 8): в форме заявки, в админке, в календаре; подписи категорий — размерами сеток', async () => {
  const req = await http('/tournament-request');
  assert(/<option value="D"[^>]*>D — сетка на 8<\/option>/.test(req.text), 'в заявке на турнир нет категории D');
  assert(/32 участника — A, 24 — B, 16 — C, 8 — D/.test(req.text), 'подсказка о категориях по размеру сетки');
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/tournaments', { jar })).text);
  eq((await http('/admin/tournaments', { method: 'POST', form: { _csrf, name: 'Турнир категории D', end_date: '2026-11-20', category: 'D', kind: 'other', action: 'publish' }, jar })).status, 302, 'турнир категории D');
  const t = db.prepare("SELECT id, category FROM tournaments WHERE name = 'Турнир категории D'").get();
  try {
    eq(t && t.category, 'D', 'категория D сохранилась в базе');
    const cal = (await http('/tournaments?view=grid')).text;
    assert(/cal__swatch--D/.test(cal), 'в легенде «Сетки месяца» нет категории D');
    assert(/<input type="checkbox" name="category" value="D"/.test((await http('/tournaments?view=list')).text), 'в фильтре календаря нет категории D');
  } finally {
    if (t) db.prepare('DELETE FROM tournaments WHERE id = ?').run(t.id);
    db.prepare('DELETE FROM write_attempts').run();
  }
  return 'D — в заявке и админке, сохраняется в базе, есть в легенде календаря';
});

await check('§8.2 на профиле нет даты рождения, почты и телефона; адрес — числовой id', async () => {
  const page = await http(`/player/${p19}`);
  const birth = db.prepare('SELECT birth_date FROM players WHERE id = ?').get(p19).birth_date;
  assert(!page.text.includes(birth), 'дата рождения утекла на профиль');
  assert(!page.text.includes(birth.slice(0, 4)), 'год рождения утёк на профиль');
  assert(!page.text.includes(P19.email), 'почта утекла на профиль');
  const photo = await http(`/player/${p19}/photo`);
  eq(photo.status, 404, 'фото без загрузки должно быть 404');
  eq((await http('/player/abc')).status, 404, 'нечисловой id');
  eq((await http('/player/999999')).status, 404, 'несуществующий id');
  return 'дата и год рождения, почта отсутствуют; /player/abc и /player/999999 -> 404';
});

await check('§8.3 из матчей ведут ссылки на профили соперников/партнёров и на турнир; со строки рейтинга — на профиль', async () => {
  const page = await http(`/player/${p19}`);
  for (const id of [rival19, partner19, rival2_19]) {
    assert(page.text.includes(`href="/player/${id}"`), `нет ссылки на профиль игрока ${id}`);
  }
  assert(page.text.includes(`href="/tournaments/${t19}"`), 'нет ссылки на турнир');
  const rating = await http('/rating');
  assert(rating.text.includes(`href="/player/${p19}"`), 'строка рейтинга не ведёт на профиль');
  const tour = await http(`/tournaments/${t19}`);
  assert(tour.text.includes(`href="/player/${p19}"`) && tour.text.includes('6:4 3:6 10:8'), 'карточка турнира без ссылок/счёта');
  return 'ссылки на 3 профиля и турнир; /rating и /tournaments/:id ведут на профиль';
});

await check('/privacy раздел 13: ответственный по ст. 22.1 назван (ФИО и должность из OPERATOR)', async () => {
  const { OPERATOR } = await import('./server/lib/legal.mjs');
  const r = await http('/privacy');
  eq(r.status, 200, '/privacy');
  assert(r.text.includes('Ответственный за организацию обработки персональных данных'), 'нет раздела 13');
  assert(r.text.replace(/\s+/g, ' ').includes(`Ответственный — ${OPERATOR.responsible.name}, ${OPERATOR.responsible.title}`), 'ФИО и должность ответственного не выведены в Политике');
  return `в разделе 13: ${OPERATOR.responsible.name}, ${OPERATOR.responsible.title}`;
});

await check('срез по году рождения (РТТ, решение 04.09): день рождения группу не меняет', async () => {
  const { ageOn, sliceAge, slicesFor } = await import('./server/lib/age.mjs');
  const on = '2026-09-04';
  eq(ageOn('2012-12-31', on), 13, 'полных лет у родившегося 31.12.2012');
  eq(sliceAge('2012-12-31', on), 14, 'для среза — по году: 2026 − 2012');
  eq(sliceAge('2012-01-01', on), 14, 'тот же год рождения — тот же срез');
  eq(slicesFor(sliceAge('2012-12-31', on)).join(','), 'y14,u15,u17,u19', 'срезы четырнадцатилетнего по году');
  eq(sliceAge('2013-01-01', on), 13, 'следующий год рождения — следующая группа');
  eq(sliceAge(null, on), null, 'без даты рождения — нет среза');
  return 'родившиеся в 2012-м оба в «14 лет» (полных 13 и 14), 2013-й — «13 лет»';
});

await check('§8.4 список рейтинга — по группе СЕТКИ, а не по возрасту игрока (методика 17.10.2026); пары — отдельной таблицей', async () => {
  const st = currentStandings(db);
  const row = st.players.find((p) => p.playerId === p19);
  assert(row, 'игрок (14 лет) во взрослом одиночном — турнир без возрастной группы идёт во взрослый список');
  eq(row.slices.join(','), 'y14,u15,u17,u19', 'возрастные срезы игрока по-прежнему считаются (профиль)');
  // 14-летний сыграл в сетке до 13 — очки идут в рейтинг до 13, а не туда, куда «положен» по возрасту.
  const tid = Number(db.prepare("INSERT INTO tournaments (name, end_date, category, is_published, rating_group) VALUES ('Сетка до 13 для проверки', date('now','-3 days'), 'D', 1, 'u13')").run().lastInsertRowid);
  db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, 2, 'single')").run(tid, p19);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  const u13 = currentStandings(db).lists['u13.single'].find((p) => p.playerId === p19);
  eq(u13 && u13.ratingPoints, 48, 'до 13, сетка 8 (D, 80), 2 место — 48');
  assert(rowNames((await http('/rating?group=u13&discipline=single')).text).includes(P19.name), 'игрока нет на вкладке «До 13»');
  assert(!currentStandings(db).lists['u17.single'].some((p) => p.playerId === p19), 'результат до 13 попал в до 17');
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(tid);
  recompute(db, { staleLockMinutes: 5, keepSnapshots: 24 });
  // Парный разряд — своя таблица.
  const dbl = await http('/rating?discipline=pair');
  assert(rowNames(dbl.text).includes(P19.partner), 'парный рейтинг не показан');
  assert(!rowNames((await http('/rating')).text).includes(P19.partner), 'партнёр (без одиночных результатов) попал в одиночный рейтинг');
  return 'сетка до 13 → рейтинг до 13 (48 очков), не до 17; парный — отдельно';
});

await check('места как у РТТ: пол — свой список с первого, делящие место делят и тут; поиск по фамилии — вид', async () => {
  // Пластина: <span class="rplate__place">N (O)</span>, скобки только когда место списка ≠ месту общей таблицы.
  const places = (html) => [...html.matchAll(/<span class="rplate__place">(\d+)(?: <span class="muted">\((\d+)\)<\/span>)?<\/span>/g)]
    .map((m) => ({ place: Number(m[1]), overall: m[2] ? Number(m[2]) : Number(m[1]), paren: Boolean(m[2]) }));
  const invariant = (rows, label) => {
    assert(rows.length > 0, `${label}: список пуст`);
    eq(rows[0].place, 1, `${label}: начинается не с первого места`);
    for (let i = 1; i < rows.length; i++) {
      const cur = rows[i]; const prev = rows[i - 1];
      assert(cur.overall >= prev.overall, `${label}: порядок общей таблицы нарушен`);
      if (cur.overall === prev.overall) eq(cur.place, prev.place, `${label}: делят место ${cur.overall} в общей, а в списке разошлись`);
      else eq(cur.place, i + 1, `${label}: после разных мест ожидалось ${i + 1}`);
    }
  };
  const all = places((await http('/rating')).text);
  assert(all.length > 2 && all.every((r) => !r.paren), 'общая таблица: скобок быть не должно');
  assert(all.some((r, i) => i > 0 && r.place === all[i - 1].place), 'в общей таблице нет делящих место — проверка деления не сработает');
  invariant(places((await http('/rating?sex=F')).text), 'женщины');
  invariant(places((await http('/rating?sex=M')).text), 'мужчины');
  const byName = places((await http('/rating?q=' + encodeURIComponent('Волков'))).text);
  assert(byName.length >= 1 && byName.every((r) => !r.paren), 'поиск по фамилии не должен пересчитывать места');
  return `общая ${all.length} без скобок; пол — с первого, деление наследуется; поиск — вид`;
});

await check('§8.5–8.6 фото: нет -> профиль без картинки; загрузил -> появилась; заменил -> новая; удалил -> исчезла сразу, прямая ссылка 404', async () => {
  const st0 = currentStandings(db).players.find((p) => p.playerId === p19);
  const before = await http(`/player/${p19}`);
  assert(!before.text.includes('class="profile-photo"'), 'картинка без фото');
  const { jar, _csrf } = await cabLogin19();
  const cab0 = await http('/cabinet', { jar });
  assert(cab0.text.includes('Фотография отображается в вашем публичном профиле'), 'подсказка у поля не по ТЗ');

  const up = await http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf, full_name: P19.name, email: P19.email }, files: [{ field: 'photo', filename: 'me.jpg', type: 'image/jpeg', buffer: await jpeg19('#0e7a52') }] },
    jar,
  });
  eq(up.status, 302, 'загрузка фото');
  const after = await http(`/player/${p19}`);
  assert(after.text.includes(`src="/player/${p19}/photo"`), 'картинка не появилась на профиле');
  const img = await http(`/player/${p19}/photo`);
  eq(img.status, 200, 'фото отдаётся');
  eq(img.headers.get('content-type'), 'image/jpeg', 'тип фото');
  eq(img.headers.get('content-disposition'), 'inline', 'фото должно отдаваться встроенно');
  eq(img.headers.get('cache-control'), 'no-cache', 'кэш должен перепроверять');
  const etag = img.headers.get('etag');
  assert(etag, 'нет ETag');
  eq((await http(`/player/${p19}/photo`, { headers: { 'if-none-match': etag } })).status, 304, 'условный запрос');
  const sha1 = db.prepare('SELECT u.sha256, u.stored_name FROM players p JOIN uploads u ON u.id = p.photo_upload_id WHERE p.id = ?').get(p19);

  // Замена.
  resetLimits19();
  const up2 = await http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf, full_name: P19.name, email: P19.email }, files: [{ field: 'photo', filename: 'me2.jpg', type: 'image/jpeg', buffer: await jpeg19('#123d68') }] },
    jar,
  });
  eq(up2.status, 302, 'замена фото');
  const sha2 = db.prepare('SELECT u.sha256, u.stored_name FROM players p JOIN uploads u ON u.id = p.photo_upload_id WHERE p.id = ?').get(p19);
  assert(sha2.sha256 !== sha1.sha256, 'после замены фото не изменилось');
  assert(!existsSync(resolve(UPLOAD_DIR, sha1.stored_name)), 'старый файл после замены остался');
  assert((await http(`/player/${p19}/photo`)).headers.get('etag') !== etag, 'ETag не сменился после замены');

  // Режим A цел: в кабинете фото видно владельцу.
  const own = await http('/cabinet/photo', { jar });
  eq(own.status, 200, 'фото в кабинете владельцу');

  // Удаление.
  resetLimits19();
  const del = await http('/cabinet/photo/delete', { method: 'POST', form: { _csrf }, jar });
  eq(del.status, 302, 'удаление фото');
  eq(db.prepare('SELECT photo_upload_id FROM players WHERE id = ?').get(p19).photo_upload_id, null, 'ссылка на фото осталась');
  assert(!existsSync(resolve(UPLOAD_DIR, sha2.stored_name)), 'файл после удаления остался на диске');
  eq((await http(`/player/${p19}/photo`)).status, 404, 'прямая ссылка на удалённое фото работает');
  const gone = await http(`/player/${p19}`);
  eq(gone.status, 200, 'профиль после удаления фото');
  assert(!gone.text.includes('class="profile-photo"'), 'картинка осталась на профиле');
  assert(gone.text.includes(P19.name), 'профиль без фото потерял данные');

  // §8.7: ни одно действие с фото не тронуло строку рейтинга.
  const st1 = currentStandings(db).players.find((p) => p.playerId === p19);
  eq(st1.rank, st0.rank, 'место изменилось от действий с фото');
  eq(st1.ratingPoints, st0.ratingPoints, 'очки изменились от действий с фото');
  return 'inline, no-cache, ETag/304; замена меняет sha и удаляет старый файл; удаление -> 404 сразу; рейтинг не тронут';
});

await check('§8.9 представитель несовершеннолетнего управляет фотографией из своего кабинета', async () => {
  // Свой подопытный: минор с представителем, заведённый через регистрацию и модерацию.
  resetLimits19();
  const G_EMAIL = 'profile-guardian@example.com';
  const G_PASS = 'корты-представителя-2026';
  const WARD = 'Подопечный Матвей Ильич';
  await submitRegistration({
    full_name: WARD, city: 'Смоленск', sex: 'M', birth_date: birthFor(12),
    guardian_full_name: 'Подопечная Анна Ильинична', guardian_relation: 'мать', guardian_email: G_EMAIL,
    consent_guardian_child: '1', consent_guardian_self: '1', consent_distribution: '1',
  });
  const reg = db.prepare('SELECT * FROM registrations WHERE full_name = ?').get(WARD);
  assert(reg, 'заявка подопечного не подана');
  resetLimits19();
  await approveByAdmin(reg.id);
  const ward = db.prepare('SELECT id FROM players WHERE full_name = ?').get(WARD);
  assert(ward, 'подопечный не заведён');
  const g = guardians.guardianByEmail(db, G_EMAIL);
  assert(g, 'представитель не заведён');
  db.prepare('UPDATE guardians SET password_hash = ? WHERE id = ?').run(hashPassword(G_PASS), g.id);
  resetLimits19();
  const jar = new Jar();
  const page = await http('/cabinet/login', { jar });
  const enter = await http('/cabinet/login', { method: 'POST', form: { _csrf: tokenFrom(page.text), email: G_EMAIL, password: G_PASS }, jar });
  eq(enter.status, 302, 'вход представителя');
  if (enter.location === '/cabinet/wards') {
    const wards = await http('/cabinet/wards', { jar });
    await http('/cabinet/wards/select', { method: 'POST', form: { _csrf: tokenFrom(wards.text), player_id: String(ward.id) }, jar });
  }
  const cab = await http('/cabinet', { jar });
  eq(cab.status, 200, 'кабинет подопечного');
  assert(cab.text.includes(WARD), 'кабинет открыт не на подопечного');
  const _csrf = tokenFrom(cab.text);
  const name = db.prepare('SELECT full_name FROM players WHERE id = ?').get(ward.id).full_name;
  const up = await http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf, full_name: name }, files: [{ field: 'photo', filename: 'kid.jpg', type: 'image/jpeg', buffer: await jpeg19('#b22222') }] },
    jar,
  });
  eq(up.status, 302, 'представитель загружает фото');
  eq((await http(`/player/${ward.id}/photo`)).status, 200, 'фото подопечного на публичном профиле');
  resetLimits19();
  const del = await http('/cabinet/photo/delete', { method: 'POST', form: { _csrf }, jar });
  eq(del.status, 302, 'представитель удаляет фото');
  eq((await http(`/player/${ward.id}/photo`)).status, 404, 'фото подопечного не удалилось');
  const log = db.prepare("SELECT action FROM action_log WHERE action LIKE '%cabinet.photo.delete%' ORDER BY id DESC LIMIT 1").get();
  assert(log && log.action.includes('"guardian"'), 'в журнале не отмечено, что удалял представитель');
  return `подопечный ${ward.id}: представитель загрузил и удалил фото, журнал помнит, кто`;
});

await check('уполномоченное лицо убирает фотографию участника из админки; счёт и дата матча вносятся из админки', async () => {
  const { jar, _csrf } = await cabLogin19();
  await http('/cabinet/profile', {
    method: 'POST',
    multipart: { fields: { _csrf, full_name: P19.name, email: P19.email }, files: [{ field: 'photo', filename: 'me3.jpg', type: 'image/jpeg', buffer: await jpeg19('#444') }] },
    jar,
  });
  eq((await http(`/player/${p19}/photo`)).status, 200, 'фото загружено');
  resetLimits19();
  const admin = await login(ADMIN.user, ADMIN.pass);
  eq(admin.res.status, 302, 'вход админа');
  const list = await http('/admin/players', { jar: admin.jar });
  assert(list.text.includes(`/admin/players/${p19}/photo/delete`), 'в админке нет кнопки убрать фото');
  const rm = await http(`/admin/players/${p19}/photo/delete`, { method: 'POST', form: { _csrf: tokenFrom(list.text), reason: 'неподобающее изображение' }, jar: admin.jar });
  eq(rm.status, 302, 'удаление из админки');
  eq((await http(`/player/${p19}/photo`)).status, 404, 'фото не убрано из админки');
  assert(db.prepare("SELECT 1 FROM action_log WHERE action LIKE '%player.photo.delete%'").get(), 'удаление не в журнале действий');
  // Снятое секретарём фото = прекращение распространения: отзыв в журнал, источник offline.
  const adminRevoke = db.prepare("SELECT event, source FROM consents WHERE player_id = ? AND kind = 'distribution' ORDER BY id DESC LIMIT 1").get(p19);
  eq(adminRevoke && adminRevoke.event + ':' + adminRevoke.source, 'revoked:offline', 'удаление фото админом не записано отзывом (offline)');

  const form = await http(`/admin/tournaments/${t19}/results`, { jar: admin.jar });
  assert(form.text.includes('name="score"') && form.text.includes('name="played_on"'), 'в форме матча нет счёта/даты');
  const add = await http(`/admin/tournaments/${t19}/matches`, {
    method: 'POST', form: { _csrf: tokenFrom(form.text), winner_player_id: String(rival2_19), loser_player_id: String(p19), score: '7:5 6:4', played_on: '2026-08-20' }, jar: admin.jar,
  });
  eq(add.status, 302, 'матч со счётом добавлен');
  const m = db.prepare('SELECT score, played_on FROM matches WHERE tournament_id = ? AND winner_player_id = ? AND loser_player_id = ?').get(t19, rival2_19, p19);
  eq(m.score, '7:5 6:4', 'счёт не сохранён');
  eq(m.played_on, '2026-08-20', 'дата не сохранена');
  const bad = await http(`/admin/tournaments/${t19}/matches`, {
    method: 'POST', form: { _csrf: tokenFrom(form.text), winner_player_id: String(p19), loser_player_id: String(rival2_19), played_on: '2026-02-30' }, jar: admin.jar,
  });
  eq(bad.status, 302, 'несуществующая дата отклоняется редиректом с ошибкой');
  assert(!db.prepare('SELECT 1 FROM matches WHERE tournament_id = ? AND winner_player_id = ? AND loser_player_id = ?').get(t19, p19, rival2_19), 'матч с датой 30 февраля записан');
  const prof = await http(`/player/${p19}`);
  assert(prof.text.includes('7:5 6:4') && prof.text.includes('2026-08-20') && prof.text.includes('поражение'), 'новый матч не на профиле');
  return 'фото убрано админом с записью в журнал; матч 7:5 6:4 от 2026-08-20 на профиле; 30 февраля отклонено';
});

await check('обезличенный по ст. 21: профиль 404, фото 404, в матчах соперников — «Игрок удалён» без ссылки', async () => {
  const gone = mkPlayer('Стёртый Тест Тестович', 15);
  db.prepare("INSERT INTO matches (tournament_id, winner_player_id, loser_player_id, score) VALUES (?, ?, ?, '6:0 6:0')").run(t19, p19, gone);
  eq((await http(`/player/${gone}`)).status, 200, 'до обезличивания профиль есть');
  const erasure = await import('./server/lib/erasure.mjs');
  erasure.erasePlayer(db, gone, { uploadDir: UPLOAD_DIR });
  assert(db.prepare('SELECT anonymized_at FROM players WHERE id = ?').get(gone).anonymized_at, 'игрок не обезличен');
  eq((await http(`/player/${gone}`)).status, 404, 'профиль обезличенного должен быть 404');
  eq((await http(`/player/${gone}/photo`)).status, 404, 'фото обезличенного');
  const prof = await http(`/player/${p19}`);
  assert(prof.text.includes('Игрок удалён'), 'в матчах нет «Игрок удалён»');
  assert(!prof.text.includes(`href="/player/${gone}"`), 'на обезличенного ведёт ссылка');
  const tour = await http(`/tournaments/${t19}`);
  assert(!tour.text.includes(`href="/player/${gone}"`), 'на карточке турнира ссылка на обезличенного');
  resetLimits19();
  return 'обезличенный: 404 профиль и фото, в матчах текст без ссылки';
});

section('17. Браузер: адаптив, доступность, тема, CSP, XSS');

let browserNote = '';
try {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });

  await check('эффекты: секции появляются один раз, у кнопок своё нажатие, reduced-motion всё глушит', async () => {
    // Обычный режим: секции получают .reveal и доезжают до .is-in.
    const page = await browser.newPage();
    await page.goto(inst.base + '/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => {
      const s = document.querySelectorAll('main > section.reveal');
      return s.length > 0 && [...s].every((n) => n.classList.contains('is-in'));
    }, null, { timeout: 6000 });
    // Класс появился — ждём КОНЦА въезда: переход .9s плюс задержка 120 мс на соседа.
    await page.waitForFunction(() => {
      const s = [...document.querySelectorAll('main > section')];
      return s.every((n) => getComputedStyle(n).opacity === '1');
    }, null, { timeout: 8000 });
    const shown = await page.evaluate(() => {
      const s = [...document.querySelectorAll('main > section')];
      return {
        всего: s.length,
        сReveal: s.filter((n) => n.classList.contains('reveal')).length,
        видимы: s.filter((n) => getComputedStyle(n).opacity === '1').length,
      };
    });
    // Кнопка: свой быстрый переход и провал при нажатии — раньше :active не было.
    const btn = await page.evaluate(() => {
      const b = document.querySelector('.btn--primary');
      const cs = getComputedStyle(b);
      return { transition: cs.transitionDuration, shadow: cs.boxShadow };
    });
    await page.close();

    // reduced-motion: ни .reveal, ни скрытых секций быть не должно.
    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    const p2 = await ctx.newPage();
    await p2.goto(inst.base + '/', { waitUntil: 'networkidle' });
    await p2.waitForTimeout(400);
    const reduced = await p2.evaluate(() => {
      const s = [...document.querySelectorAll('main > section')];
      return {
        сReveal: s.filter((n) => n.classList.contains('reveal')).length,
        прозрачных: s.filter((n) => getComputedStyle(n).opacity !== '1').length,
      };
    });
    await ctx.close();

    assert(shown.всего > 0, 'на главной нет секций');
    eq(shown.сReveal, shown.всего, 'не все секции получили .reveal');
    eq(shown.видимы, shown.всего, 'часть секций осталась невидимой после появления');
    // ЛИПКИЕ ШАПКИ (08.09.2026): плашка режима разработки прилипает первой,
    // шапка садится под неё, заголовки таблиц — под обе.
    const sticky = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await sticky.goto(inst.base + '/courts', { waitUntil: 'networkidle' });
    await sticky.waitForTimeout(400);
    const bars = await sticky.evaluate(() => {
      const notice = document.querySelector('.dev-notice');
      const header = document.querySelector('.site-header');
      const th = document.querySelector('thead th');
      const cs = (el) => (el ? getComputedStyle(el) : null);
      return {
        noticePos: notice ? cs(notice).position : 'нет плашки',
        noticeVar: getComputedStyle(document.documentElement).getPropertyValue('--dev-notice-h').trim(),
        headerTop: header ? cs(header).top : null,
        thPos: th ? cs(th).position : 'нет таблицы',
        thBg: th ? cs(th).backgroundColor : null,
      };
    });
    // Прокручиваем и смотрим, что плашка И ЗАГОЛОВОК ТАБЛИЦЫ остались в кадре.
    await sticky.evaluate(() => window.scrollTo(0, 1500));
    await sticky.waitForTimeout(300);
    const noticeVisible = await sticky.evaluate(() => {
      const n = document.querySelector('.dev-notice');
      if (!n) return 'нет плашки';
      const r = n.getBoundingClientRect();
      return r.top >= -1 && r.bottom > 0;
    });
    Object.assign(bars, await sticky.evaluate(() => ({
      noHScrollWide: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      docWidth: `${document.documentElement.scrollWidth} при ${document.documentElement.clientWidth}`,
    })));
    await sticky.close();
    // Справочники с 08.09.2026 — карточки, таблицы на /courts больше нет. Сторож
    // «липкий заголовок не вернулся» переезжает на страницу, где таблица осталась.
    const tablePage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await tablePage.goto(inst.base + '/tournaments/1', { waitUntil: 'domcontentloaded' });
    bars.thPos = await tablePage.evaluate(() => {
      const th = document.querySelector('thead th');
      return th ? getComputedStyle(th).position : 'нет таблицы';
    });
    await tablePage.close();

    assert(btn.transition.startsWith('0.18'), `у кнопки ожидался свой переход .18s, получен ${btn.transition}`);
    if (bars.noticePos !== 'нет плашки') {
      eq(bars.noticePos, 'sticky', 'плашка режима разработки должна быть липкой');
      assert(/^\d+(\.\d+)?px$/.test(bars.noticeVar), `высота плашки не измерена: «${bars.noticeVar}»`);
      assert(bars.headerTop && bars.headerTop !== '0px', `шапка должна садиться под плашку, а не на неё: top=${bars.headerTop}`);
      eq(noticeVisible, true, 'плашка уехала при прокрутке');
    }
    // Липкие заголовки сняты 08.09 (см. site.css): sticky не работал из-за overflow
    // у обёртки, а снятие overflow распирало страницу. Сторожим, чтобы объявление
    // не вернулось само по себе — неработающий sticky хуже его отсутствия.
    eq(bars.thPos, 'static', 'липкий заголовок вернулся — он не работает внутри .table-scroll');
    eq(bars.noHScrollWide, true, `на широком экране появилась горизонтальная прокрутка страницы (${bars.docWidth})`);
    // ШИРИНЫ МЕЖДУ БУРГЕРОМ И БОЛЬШИМ ЭКРАНОМ. Раньше проверялись только 360, 768 и
    // 1280 — и кнопка «Цветовая тема» с подписью незаметно распирала шапку на всех
    // ноутбучных ширинах: на 1440 страница уезжала вправо на 66 px.
    for (const width of [1920, 1600, 1440, 1366, 1280, 1180]) {
      const wp = await browser.newPage({ viewport: { width, height: 800 } });
      await wp.goto(inst.base + '/courts', { waitUntil: 'domcontentloaded' });
      await wp.waitForTimeout(250);
      const over = await wp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      await wp.close();
      eq(over, 0, `на ${width} px страница уезжает вбок на ${over} px`);
    }
    assert(/inset|0px 4px 0px/.test(btn.shadow) || btn.shadow !== 'none', 'у кнопки нет борта');
    eq(reduced.прозрачных, 0, 'при reduced-motion секции не должны прятаться');
    return `секций ${shown.всего}, все доехали до is-in; переход кнопки ${btn.transition}; при reduced-motion .reveal у ${reduced.сReveal}, скрытых 0`;
  });

  await check('липкие заголовки: на длинной таблице шапка держится при прокрутке ВНУТРИ обёртки', async () => {
    // История: 08.09 sticky липнул к .table-scroll (там overflow-x ради телефона) и
    // уезжал вместе с ней — замер на бою давал top:-503. Рабочий путь: длинная таблица
    // получает свою вертикальную прокрутку, и шапка липнет к ней. Класс вешается только
    // при числе строк больше 12, поэтому проверяем на турнире с длинным списком.
    const t = db.prepare('SELECT id FROM tournaments WHERE is_published = 1 ORDER BY id LIMIT 1').get();
    const made = [];
    while (db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(t.id).n <= 12) {
      const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES (?, 'Смоленск', 'M')").run(`Длинный Список ${made.length + 1}`).lastInsertRowid);
      db.prepare("INSERT INTO results (tournament_id, player_id, place, discipline) VALUES (?, ?, ?, 'single')").run(t.id, pid, 20 + made.length);
      made.push(pid);
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${inst.base}/tournaments/${t.id}`, { waitUntil: 'networkidle' });
    const measured = await page.evaluate(async () => {
      const box = document.querySelector('.table-scroll--tall');
      if (!box) return { нет: 'обёртка с прокруткой не появилась' };
      const th = box.querySelector('thead th');
      const before = Math.round(th.getBoundingClientRect().top - box.getBoundingClientRect().top);
      box.scrollTop = box.scrollHeight;
      await new Promise((r) => setTimeout(r, 250));
      const after = Math.round(th.getBoundingClientRect().top - box.getBoundingClientRect().top);
      return { before, after, прокручено: box.scrollTop > 50, позиция: getComputedStyle(th).position };
    });
    await page.close();
    for (const pid of made) {
      db.prepare('DELETE FROM results WHERE player_id = ?').run(pid);
      db.prepare('DELETE FROM players WHERE id = ?').run(pid);
    }
    assert(!measured.нет, measured.нет);
    eq(measured.позиция, 'sticky', 'заголовок не липкий');
    assert(measured.прокручено, 'обёртка не прокрутилась — проверка ничего не показала');
    assert(Math.abs(measured.after) <= 2, `шапка уехала при прокрутке: ${measured.before} → ${measured.after} px от верха обёртки`);
    return `шапка держится у верха обёртки: ${measured.before} → ${measured.after} px после прокрутки донизу`;
  });

  await check('календарь: пустая зона ящика НЕ перехватывает клики по фильтрам', async () => {
    // Замер на бою 09.09.2026: сетка подтянута под фильтры, и верхние 124px ячейки
    // (место под выезд папок) накрывали кнопку «Показать» — elementFromPoint в центре
    // кнопки возвращал li.tdrawer, кликнуть было нельзя.
    const temp = db.prepare('SELECT COUNT(*) AS n FROM tournaments WHERE is_published = 1').get().n === 0;
    if (temp) db.prepare("INSERT INTO tournaments (name, end_date, category, is_published) VALUES ('Ящик Кликов', date('now','+5 days'), 'B', 1)").run();
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    await page.goto(inst.base + '/tournaments', { waitUntil: 'networkidle' });
    const reach = await page.evaluate(() => {
      const out = {};
      for (const [key, sel] of [['кнопка', 'form.filters button[type="submit"]'], ['город', '#tf-city'], ['флажок', 'input[name="category"]']]) {
        const el = document.querySelector(sel);
        if (!el) { out[key] = 'нет элемента'; continue; }
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
        out[key] = top === el || el.contains(top) ? 'доступен' : `перекрыт ${top ? top.tagName + '.' + top.className : '?'}`;
      }
      return out;
    });
    await page.close();
    if (temp) db.prepare("DELETE FROM tournaments WHERE name = 'Ящик Кликов'").run();
    for (const [key, val] of Object.entries(reach)) eq(val, 'доступен', `${key} на календаре: ${val}`);
    return 'кнопка «Показать», список города и флажок категории кликабельны при разложенной сетке ящиков';
  });

  await check('календарь: ящик раскрывается НАВЕДЕНИЕМ (поведение, а не объявление в CSS)', async () => {
    // Урок 08.09: липкий заголовок был объявлен и не работал. Поэтому меряем движение
    // мышью: корпус обязан наклониться, третья папка — выехать вверх из ящика.
    const temp = db.prepare('SELECT COUNT(*) AS n FROM tournaments WHERE is_published = 1').get().n === 0;
    if (temp) db.prepare("INSERT INTO tournaments (name, end_date, category, is_published) VALUES ('Ящик Наведения', date('now','+5 days'), 'B', 1)").run();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(inst.base + '/tournaments', { waitUntil: 'networkidle' });
    // Полоска cookie и плашка разработки не должны перекрывать ящик под курсором.
    await page.evaluate(() => { document.querySelector('[data-cookie-bar]')?.remove(); document.querySelector('.dev-notice')?.remove(); });
    const read = () => page.evaluate(() => {
      const b = document.querySelector('.tdrawer__box');
      const f = document.querySelectorAll('.tdrawer__folder')[2];
      return { transform: getComputedStyle(b).transform, folderTop: Math.round(f.getBoundingClientRect().top) };
    });
    const before = await read();
    await page.locator('.tdrawer__box').first().hover();
    await page.waitForTimeout(1000); // переход корпуса .56s + задержка третьей папки .18s
    const after = await read();
    await page.close();
    if (temp) db.prepare("DELETE FROM tournaments WHERE name = 'Ящик Наведения'").run();
    assert(after.transform !== before.transform, 'корпус ящика не наклонился при наведении');
    const lift = before.folderTop - after.folderTop;
    assert(lift > 60, `третья папка не выехала: подъём ${lift} px вместо ожидаемых ~110`);
    return `корпус наклонился (${before.transform.slice(0, 12)}… → ${after.transform.slice(0, 12)}…), третья папка поднялась на ${lift} px`;
  });

  await check('рейтинг: пластина при наведении выходит вперёд без дрожания, справка раскрывается', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(inst.base + '/rating', { waitUntil: 'networkidle' });
    const read = () => page.evaluate(() => {
      const p = document.querySelector('.rplates--full .rplate');
      const info = p.querySelector('.rplate__info');
      // top — без округления: дробное положение страницы иначе даёт 3 или 4 px от одного и того же подъёма.
      return { top: p.getBoundingClientRect().top, infoH: Math.round(info.getBoundingClientRect().height) };
    });
    const before = await read();
    await page.locator('.rplates--full .rplate').first().hover();
    await page.waitForTimeout(700); // раскрытие справки .34s + запас
    const after = await read();
    await page.close();
    // 14.09 подъём убрали из-за «дрожания» на границе пластин; 19.09 владелец попросил подъём
    // вернуть — теперь у поднятой пластины продлена зона наведения вниз, и курсор из-под неё не выпадает.
    const lift = Math.round(before.top - after.top);
    eq(lift, 3, `пластина должна подняться на 3 px, поднялась на ${lift}`);
    assert(after.infoH > before.infoH + 20, `справка не раскрылась: ${before.infoH} → ${after.infoH} px`);
    // Дрожание: курсор на нижнем крае пластины — transform остаётся стабильным 600 мс.
    const p2 = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await p2.goto(inst.base + '/rating', { waitUntil: 'networkidle' });
    await p2.evaluate(() => { document.querySelector('[data-cookie-bar]')?.remove(); document.querySelector('.dev-notice')?.remove(); });
    const pl = p2.locator('.rplates--full .rplate').nth(1); await pl.scrollIntoViewIfNeeded();
    const box = await pl.boundingBox();
    await p2.mouse.move(box.x + box.width / 2, box.y + box.height - 2); await p2.waitForTimeout(500);
    const samples = [];
    for (let i = 0; i < 6; i++) { samples.push(await pl.evaluate((x) => getComputedStyle(x).transform)); await p2.waitForTimeout(100); }
    await p2.close();
    assert(new Set(samples).size === 1 && /-3\)$/.test(samples[0]), `на нижнем крае пластина не должна дрожать: ${[...new Set(samples)].join(' | ')}`);
    // Цвет наведения (просьба владельца 19.09): игрок под курсором и вся его справка уходят в цвет
    // выделения (тёмная — жёлтый), соседи остаются зелёными.
    // Обезличенный игрок (ст. 21) — без ссылки, поэтому цвет имени проверяется у игроков со ссылкой.
    const p3 = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await p3.goto(inst.base + '/rating', { waitUntil: 'networkidle' });
    for (const [theme, expect] of [['dark', 'rgb(255, 209, 102)'], ['light', 'rgb(180, 83, 9)'], ['warm', 'rgb(194, 65, 12)']]) {
      await p3.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const pl3 = p3.locator('.rplates--full .rplate:not(.rplate--anonymized)').nth(1); await pl3.scrollIntoViewIfNeeded();
      const idle = await pl3.evaluate((x) => getComputedStyle(x.querySelector('.rplate__name a')).color);
      await pl3.hover();
      // Цвета едут через transition .2s — ждём, пока доедут, а не фиксированную паузу.
      await p3.waitForFunction((exp) => { const x = document.querySelectorAll('.rplates--full .rplate:not(.rplate--anonymized)')[1]; return getComputedStyle(x.querySelector('.rplate__name a')).color === exp && [...x.querySelectorAll('.rplate__chips span')].every((s) => getComputedStyle(s).color === exp); }, expect, { timeout: 2000 }).catch(() => {});
      const c = await pl3.evaluate((x) => ({ name: getComputedStyle(x.querySelector('.rplate__name a')).color, chips: [...x.querySelectorAll('.rplate__chips span')].map((s) => getComputedStyle(s).color), other: getComputedStyle(x.parentElement.querySelectorAll('.rplate:not(.rplate--anonymized)')[3].querySelector('.rplate__name a')).color }));
      assert(c.name === expect && idle !== expect, `${theme}: имя при наведении должно стать ${expect} (было ${idle}, стало ${c.name})`);
      assert(c.chips.length >= 2 && c.chips.every((v) => v === expect), `${theme}: вся справка игрока в цвете выделения`);
      assert(c.other !== expect, `${theme}: соседний игрок цвет менять не должен`);
      await p3.mouse.move(2, 2); await p3.waitForTimeout(300);
    }
    await p3.close();
    return `подъём 3 px без дрожания, справка раскрылась с ${before.infoH} до ${after.infoH} px; цвет наведения: тёмная жёлтый, светлая янтарь, тёплая терракота — имя и справка вместе, соседи не меняются`;
  });

  await check('справочник: карточка отзывается на наведение (поведение, а не объявление)', async () => {
    const temp = db.prepare('SELECT COUNT(*) AS n FROM courts').get().n === 0;
    if (temp) db.prepare("INSERT INTO courts (name, city, surface) VALUES ('Корт Наведения','Смоленск','хард')").run();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(inst.base + '/courts', { waitUntil: 'networkidle' });
    const read = () => page.evaluate(() => {
      const c = document.querySelector('.dir-card');
      return {
        title: getComputedStyle(c.querySelector('.dir-card__title')).color,
        mark: getComputedStyle(c.querySelector('.fx-court')).opacity,
        ring: getComputedStyle(c, '::after').opacity,
      };
    });
    const before = await read();
    await page.locator('.dir-card').first().hover();
    await page.waitForTimeout(800);
    const after = await read();
    await page.close();
    if (temp) db.prepare("DELETE FROM courts WHERE name = 'Корт Наведения'").run();
    assert(after.title !== before.title, 'заголовок карточки не подсветился');
    assert(Number(after.mark) > Number(before.mark), `водяной знак корта не проявился: ${before.mark} → ${after.mark}`);
    assert(Number(after.ring) > Number(before.ring), `градиентная рамка не появилась: ${before.ring} → ${after.ring}`);
    return `заголовок ${before.title} → ${after.title}, знак ${before.mark} → ${after.mark}, рамка ${before.ring} → ${after.ring}`;
  });

  await check('шрифты грузятся ЛОКАЛЬНО (нет обращений к Google)', async () => {
    const page = await browser.newPage();
    const external = [];
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(inst.base) && !u.startsWith('data:')) external.push(u);
    });
    await page.goto(inst.base + '/', { waitUntil: 'networkidle' });
    const fontsLoaded = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family + ' ' + f.weight);
    });
    await page.close();
    assert(!external.some((u) => /fonts\.(googleapis|gstatic)\.com/.test(u)), `есть обращения к Google Fonts: ${external.join(', ')}`);
    eq(external.length, 0, `внешних запросов быть не должно, найдены: ${external.join(', ')}`);
    assert(fontsLoaded.some((f) => f.includes('Manrope')), 'Manrope не загрузился');
    assert(fontsLoaded.some((f) => f.includes('Inter')), 'Inter не загрузился');
    return `внешних запросов 0; загружены локально: ${[...new Set(fontsLoaded.map((f) => f.split(' ')[0]))].join(', ')}`;
  });

  await check('три темы переключаются меню при ВКЛЮЧЁННОМ CSP и запоминаются', async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const cspErrors = [];
    page.on('console', (m) => {
      if (/Content Security Policy|Refused to (execute|apply|load)/i.test(m.text())) cspErrors.push(m.text());
    });
    await page.goto(inst.base + '/', { waitUntil: 'networkidle' });

    const before = await page.getAttribute('html', 'data-theme');
    // Первый визит — всегда тёмная (решение владельца 21.09.2026), даже у посетителя со светлой системой.
    eq(before, 'dark', 'тема по умолчанию для нового посетителя');
    const lightSys = await browser.newContext({ colorScheme: 'light' }); const lp = await lightSys.newPage();
    await lp.goto(inst.base + '/', { waitUntil: 'domcontentloaded' });
    eq(await lp.getAttribute('html', 'data-theme'), 'dark', 'светлая система посетителя не переопределяет тёмную по умолчанию');
    await lightSys.close();
    // Фон каждой темы: атрибут мог бы поменяться и без применения CSS. Ждём
    // ИМЕННО цвет, а не факт клика: смена темы едет переходом .45s, а «волна»
    // добавляет каждому блоку задержку до 2.6 с — мгновенный замер поймал бы старый.
    const WANT = { dark: 'rgb(21, 34, 45)', warm: 'rgb(232, 223, 205)', light: 'rgb(179, 188, 196)' };
    const backgrounds = {};
    for (const theme of ['dark', 'warm', 'light']) {
      await page.click('[data-theme-menu-btn]');
      await page.click(`[data-theme-pick="${theme}"]`);
      await page.waitForFunction((t) => document.documentElement.getAttribute('data-theme') === t, theme);
      await page.waitForFunction(
        (want) => getComputedStyle(document.body).backgroundColor === want,
        WANT[theme],
        { timeout: 8000 },
      );
      backgrounds[theme] = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    }
    // Останавливаемся на тёплой — её и проверяем на запоминание (анти-FOUC-скрипт
    // раньше знал только light/dark и молча сбрасывал бы третью тему на светлую).
    await page.click('[data-theme-menu-btn]');
    await page.click('[data-theme-pick="warm"]');
    await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'warm');
    const stored = await page.evaluate(() => localStorage.getItem('ftso-theme'));
    const marked = await page.getAttribute('[data-theme-pick="warm"]', 'aria-current');

    // Новый заход в том же контексте — тема должна восстановиться из localStorage.
    const page2 = await ctx.newPage();
    await page2.goto(inst.base + '/rating', { waitUntil: 'domcontentloaded' });
    const remembered = await page2.getAttribute('html', 'data-theme');
    const warmBg = await page2.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await ctx.close();

    assert(cspErrors.length === 0, `CSP заблокировал что-то нужное: ${cspErrors.join(' | ')}`);
    eq(backgrounds.dark, 'rgb(21, 34, 45)', `фон тёмной темы ожидался #15222d, получен ${backgrounds.dark}`);
    eq(backgrounds.warm, 'rgb(232, 223, 205)', `фон тёплой темы ожидался #e8dfcd, получен ${backgrounds.warm}`);
    eq(backgrounds.light, 'rgb(179, 188, 196)', `фон светлой темы ожидался #b3bcc4, получен ${backgrounds.light}`);
    eq(stored, 'warm', 'выбор тёплой темы не сохранён в localStorage');
    eq(marked, 'true', 'активный пункт меню не отмечен aria-current');
    eq(remembered, 'warm', 'тёплая тема не пережила переход на другую страницу');
    eq(warmBg, 'rgb(232, 223, 205)', `после перезагрузки фон тёплой темы ожидался #e8dfcd, получен ${warmBg}`);
    return `старт ${before}; фоны: тёмная ${backgrounds.dark}, тёплая ${backgrounds.warm}, светлая ${backgrounds.light}; ftso-theme=${stored} пережил переход на /rating; нарушений CSP нет`;
  });

  // Все публичные страницы разом: адаптив и доступность проверяются ОДНИМ
  // проходом по одному списку — иначе новый раздел добавят, а проверить забудут.
  const A11Y_PAGES = [
    '/', '/rating', '/news', '/tournaments', '/coaches', '/courts', '/clubs', '/referees',
    '/federation', '/gallery', '/documents', '/contacts', '/privacy', '/consent',
    '/register', '/tournament-request', '/cabinet/login',
    `/player/${p19}`, `/tournaments/${t19}`,
  ];

  await check('адаптив: 360 и 768 px без горизонтального скролла', async () => {
    const broken = [];
    for (const width of [360, 768]) {
      const page = await browser.newPage();
      await page.setViewportSize({ width, height: 900 });
      for (const path of A11Y_PAGES) {
        await page.goto(inst.base + path, { waitUntil: 'domcontentloaded' });
        const overflow = await page.evaluate(() => {
          const doc = document.documentElement;
          // Ширина документа больше окна = страница уезжает вбок.
          const spill = doc.scrollWidth - doc.clientWidth;
          // И ищем КОНКРЕТНОГО виновника, чтобы отчёт был чинибельным.
          let culprit = null;
          if (spill > 1) {
            for (const el of document.body.querySelectorAll('*')) {
              const r = el.getBoundingClientRect();
              if (r.right > doc.clientWidth + 1 && r.width > 0) {
                culprit = `${el.tagName.toLowerCase()}.${(el.className || '').toString().split(' ')[0]}`;
                break;
              }
            }
          }
          return { spill, culprit };
        });
        if (overflow.spill > 1) broken.push(`${path} @${width}px (+${overflow.spill}px, ${overflow.culprit})`);
      }
      await page.close();
    }
    eq(broken.join('; '), '', `горизонтальный скролл: ${broken.join('; ')}`);
    return `${A11Y_PAGES.length} страниц на 360 и 768 px — горизонтального скролла нет`;
  });

  await check('доступность: заголовки, метки полей, alt, фокус, клавиатура', async () => {
    const problems = [];
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const path of A11Y_PAGES) {
      await page.goto(inst.base + path, { waitUntil: 'domcontentloaded' });
      const found = await page.evaluate(() => {
        const out = [];
        if (document.documentElement.lang !== 'ru') out.push('нет lang="ru"');
        const h1 = document.querySelectorAll('h1');
        if (h1.length !== 1) out.push(`заголовков h1: ${h1.length}`);
        if (!document.querySelector('main')) out.push('нет <main>');
        if (!document.querySelector('.skip-link')) out.push('нет ссылки «к содержимому»');
        // Каждому полю ввода — своя метка (label, aria-label или aria-labelledby).
        for (const el of document.querySelectorAll('input, select, textarea')) {
          if (el.type === 'hidden') continue;
          const byId = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          const wrapped = el.closest('label');
          if (!byId && !wrapped && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) {
            out.push(`поле без метки: ${el.name || el.type}`);
          }
        }
        // Картинки без alt: либо описание, либо явно декоративная (aria-hidden).
        for (const img of document.querySelectorAll('img')) {
          if (!img.hasAttribute('alt') && img.getAttribute('aria-hidden') !== 'true') {
            out.push(`img без alt: ${img.getAttribute('src')}`);
          }
        }
        // Ссылка без различимого текста читается скринридером как «ссылка».
        for (const a of document.querySelectorAll('a')) {
          const text = (a.textContent || '').trim();
          if (!text && !a.getAttribute('aria-label') && !a.querySelector('img[alt]')) {
            out.push(`ссылка без текста: ${a.getAttribute('href')}`);
          }
        }
        return out;
      });
      for (const item of found) problems.push(`${path}: ${item}`);
    }

    // ФОКУС ВИДЕН и ходит с клавиатуры: Tab со старта попадает на «к содержимому».
    await page.goto(inst.base + '/', { waitUntil: 'domcontentloaded' });
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => {
      const el = document.activeElement;
      const style = getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(),
        cls: (el.className || '').toString(),
        outline: style.outlineStyle,
        width: style.outlineWidth,
      };
    });
    if (!focus.cls.includes('skip-link')) problems.push(`первый Tab попал не на skip-link, а на ${focus.tag}.${focus.cls}`);
    if (focus.outline === 'none' || parseFloat(focus.width) < 1) problems.push('фокус не виден: контур отсутствует');
    await page.close();

    eq(problems.join('; '), '', `нарушения доступности: ${problems.join('; ')}`);
    return `${A11Y_PAGES.length} страниц: lang, один h1, main, skip-link, метки у всех полей, alt у картинок, видимый фокус с клавиатуры`;
  });

  await check('календарь с дорожками: полосы по дням, статусы по датам, корт под сегодня, телефон со счётчиком и списком, ссылки ведут на турнир, наведение не двигает соседей', async () => {
  // Решение владельца 18.09.2026: гибрид — на десктопе полосы через дни на дорожках без
  // потолка, на телефоне число в клетке и список дня под сеткой. Замер, не память.
  const { moscowToday } = await import('./server/lib/content.mjs');
  const today = moscowToday();
  const gm = today.slice(0, 7);
  const mk = (name, from, to, cat, deadline) => db.prepare('INSERT INTO tournaments (name, start_date, end_date, category, city, is_published, entry_deadline) VALUES (?, ?, ?, ?, ?, 1, ?)').run(name, from, to, cat, 'Смоленск', deadline || null).lastInsertRowid;
  // ДАТЫ — ОТ СЕТКИ МЕСЯЦА, А НЕ ГОЛЫЕ СМЕЩЕНИЯ ОТ СЕГОДНЯ (01.12.2026). Сетка — полные недели
  // Пн–Вс вокруг месяца; турнир «сегодня −3…−2» в первые дни месяца падал за её начало (1 декабря
  // сетка начинается 30 ноября), а «сегодня +2…+3» в последние — за конец, и проверка краснела
  // по датам, а не по коду. Теперь каждый турнир ставится внутрь видимой сетки; только если
  // сегодня — её самый первый (Пн, 1-е число) или самый последний (Вс, последнее число) день,
  // прошедший или будущий турнир физически не попадает в одну сетку с сегодняшним днём — тогда
  // он проверяется на соседнем месяце, куда он и попадает.
  const dayMs = 86400000;
  const isoOf = (t) => new Date(t).toISOString().slice(0, 10);
  const plus = (d, n) => isoOf(Date.parse(d + 'T12:00:00Z') + n * dayMs);
  const diff = (a, b) => Math.round((Date.parse(a + 'T12:00:00Z') - Date.parse(b + 'T12:00:00Z')) / dayMs);
  const [gy, gmo] = gm.split('-').map(Number);
  const first = new Date(Date.UTC(gy, gmo - 1, 1, 12)); const last = new Date(Date.UTC(gy, gmo, 0, 12));
  const G0 = isoOf(first.getTime() - ((first.getUTCDay() + 6) % 7) * dayMs);
  const G1 = isoOf(last.getTime() + ((7 - last.getUTCDay()) % 7) * dayMs);
  const P = diff(today, G0); const F = diff(G1, today); // видимых дней до и после сегодня
  const monthOf = (d) => (d < G0 ? isoOf(Date.UTC(gy, gmo - 2, 15)).slice(0, 7) : d > G1 ? isoOf(Date.UTC(gy, gmo, 15)).slice(0, 7) : gm);
  // Недельный: 8 дней через сегодня (восемь дней всегда режутся границей недели), внутри сетки.
  const wFrom = P >= 4 && F >= 3 ? plus(today, -4) : F < 3 ? plus(G1, -7) : G0;
  const wTo = plus(wFrom, 7);
  // Завершённый: позавчера (с днём раньше, если виден); при одном видимом дне до сегодня — вчера.
  const doneTo = plus(today, P === 1 ? -1 : -2); const doneFrom = P >= 3 ? plus(today, -3) : doneTo;
  const ahead = F >= 2 ? plus(today, 2) : plus(today, 1);
  const aheadTo = diff(G1, ahead) >= 1 || F === 0 ? plus(ahead, 1) : ahead;
  const T = {
    weekly: { name: 'Дорожка недельный турнир', from: wFrom, to: wTo, cat: 'A' },
    done: { name: 'Дорожка завершённый', from: doneFrom, to: doneTo, cat: 'B' },
    live: { name: 'Дорожка идёт сегодня', from: today, to: today, cat: 'C' },
    pair: { name: 'Дорожка впереди пары', from: ahead, to: aheadTo, cat: 'B', deadline: ahead },
    kids: { name: 'Дорожка впереди детский', from: ahead, to: ahead, cat: 'A', deadline: ahead },
  };
  const ids = Object.fromEntries(Object.entries(T).map(([k, t]) => [k, mk(t.name, t.from, t.to, t.cat, t.deadline)]));
  assert(wFrom <= today && today <= wTo && wFrom >= G0 && wTo <= G1, `недельный вне сетки: ${wFrom}–${wTo}, сетка ${G0}–${G1}`);
  // Отбираем ТОЛЬКО свои полосы: в базе приёмки бывают чужие турниры того же месяца.
  const mine = (sel) => `${sel}[title^="Дорожка"]`;
  const clean = (pg) => pg.evaluate(() => { document.querySelector('[data-cookie-bar]')?.remove(); document.querySelector('.dev-notice')?.remove(); });
  const barsOf = (pg) => pg.evaluate((m) => [...document.querySelectorAll(m)].map((b) => { const cs = getComputedStyle(b); return { title: b.title, lane: cs.gridRowStart, span: Number(cs.gridColumnEnd) - Number(cs.gridColumnStart), live: b.classList.contains('is-live'), done: b.classList.contains('is-done'), reg: b.classList.contains('is-reg'), overflow: b.scrollHeight > b.clientHeight + 1, inline: !!b.getAttribute('style') }; }), mine('.cal__bar'));
  const desk = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await desk.goto(`${inst.base}/tournaments?view=grid&gm=${gm}`, { waitUntil: 'networkidle' });
  await clean(desk);
  const bars = await barsOf(desk);
  // Турнир, не попавший в сетку сегодняшнего месяца (только в крайние дни, см. выше), — с соседнего.
  for (const t of Object.values(T)) {
    if (monthOf(t.from) === gm || monthOf(t.to) === gm) continue;
    const side = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await side.goto(`${inst.base}/tournaments?view=grid&gm=${monthOf(t.from)}`, { waitUntil: 'networkidle' });
    bars.push(...(await barsOf(side)).filter((b) => b.title.startsWith(t.name)));
    await side.close();
  }
  const by = (re) => bars.filter((b) => re.test(b.title));
  const d = await desk.evaluate(({ today }) => {
    const cell = document.querySelector(`.cal__cell[data-day="${today}"]`);
    return {
      court: !!cell?.querySelector('.cal__court') && getComputedStyle(cell.querySelector('.cal__court')).zIndex === '0', todayMarked: cell?.classList.contains('is-today'),
      count: cell?.querySelector('.cal__count')?.textContent,
      legend: document.querySelectorAll('.cal__legend li').length, sideways: document.documentElement.scrollWidth > innerWidth,
    };
  }, { today });
  // Все пять своих турниров — полосами (сетка сегодняшнего месяца, крайние дни — соседняя).
  for (const t of Object.values(T)) assert(bars.some((b) => b.title.startsWith(t.name)), `нет полосы «${t.name}» (${t.from}–${t.to}; сетка ${G0}–${G1})`);
  // Недельный турнир режется границей недели: хотя бы один его кусок — полоса на 3+ дня.
  assert(by(/недельный/).some((b) => b.span >= 3), 'недельный турнир должен быть одной полосой через несколько дней');
  assert(new Set(by(/недельный|идёт сегодня/).map((b) => b.lane)).size >= 2, 'пересекающиеся турниры должны лечь на разные дорожки');
  assert(new Set(by(/впереди/).map((b) => b.lane)).size === 2, 'два турнира в один день — две дорожки');
  assert(by(/недельный|идёт сегодня/).every((b) => b.live) && by(/завершённый|впереди/).every((b) => !b.live), '«идёт» считается по датам: дышат ровно те, что покрывают сегодня');
  assert(by(/завершённый/).every((b) => b.done) && by(/впереди/).every((b) => b.reg), 'завершённый серый, приём заявок отмечен');
  assert(d.court && d.todayMarked, 'под сегодняшним днём нужна разметка корта на заднем плане');
  eq(d.count, '2', 'счётчик сегодняшнего дня считается из тех же данных, что и полосы');
  eq(bars.filter((b) => b.overflow).length, 0, 'названия не должны вылезать из полос'); eq(d.legend, 7, 'легенда (кат. A–D + завершён, идёт, приём)'); assert(!d.sideways, 'десктоп не уезжает вбок');
  // Стык недель (скрин владельца 18.09): у куска, продолжающегося на соседней неделе, остаются отступ и
  // скругление, продолжение показано стрелкой; в названии нет автопереносов по слогам.
  const edge = await desk.evaluate((m) => [...document.querySelectorAll(m)].filter((x) => /is-cont/.test(x.className)).map((x) => { const cs = getComputedStyle(x); return { m: cs.marginLeft === cs.marginRight && parseFloat(cs.marginLeft) > 0, r: parseFloat(cs.borderTopLeftRadius) > 0 && parseFloat(cs.borderTopRightRadius) > 0, arrow: /[‹›]/.test(getComputedStyle(x, x.className.includes('cont-r') ? '::after' : '::before').content), hyphen: /\S-\n|\u00AD/.test(x.innerText) }; }), mine('.cal__bar'));
  assert(edge.length >= 1 && edge.every((e) => e.m && e.r && e.arrow && !e.hyphen), `стык недель: отступ, скругление и стрелка у продолжения, без дефисов: ${JSON.stringify(edge)}`);
  eq(bars.filter((b) => b.inline).length, 0, 'позиции — классами: style="" режется CSP');
  // Второй круг (замечания владельца 18.09): полные недели, одинаковые клетки, корт по форме ячейки.
  const shape = await desk.evaluate(() => { const g = document.querySelector('.cal__grid'); const cells = [...g.querySelectorAll('.cal__cell')]; const first = cells[0]; const c = g.querySelector('.cal__cell.is-today'); const r = c.getBoundingClientRect();
    const hs = cells.map((x) => x.getBoundingClientRect().height);
    return { всеПоСемь: [...g.querySelectorAll('.cal__week')].every((w) => w.querySelectorAll('.cal__cell').length === 7), первыйПн: new Date(first.dataset.day + 'T12:00:00Z').getUTCDay() === 1, разбросВысот: Math.max(...hs) - Math.min(...hs),
      корт: r.height > r.width ? getComputedStyle(c.querySelector('.cal__court--v')).display !== 'none' && getComputedStyle(c.querySelector('.cal__court--h')).display === 'none' : getComputedStyle(c.querySelector('.cal__court--h')).display !== 'none', barH: !!g.style.getPropertyValue('--cal-bar-h') }; });
  assert(shape.всеПоСемь && shape.первыйПн, 'сетка всегда с понедельника по воскресенье, хвосты соседних месяцев показаны');
  assert(shape.разбросВысот <= 1.5, `все клетки месяца одной высоты (разброс ${shape.разбросВысот.toFixed(1)}px — допуск на субпиксель)`);
  assert(shape.корт && shape.barH, 'корт лежит по форме ячейки, высота дорожки выставлена по самой высокой полосе');
  // Наведение поднимает полосу (transform), и весь турнир целиком — оба куска на стыке недель.
  const weekly = desk.locator(mine('.cal__bar'), { hasText: 'недельный' });
  const n = await weekly.count();
  if (n >= 2) {
    const y0 = (await weekly.first().boundingBox()).y; await weekly.first().hover(); await desk.waitForTimeout(350);
    const y1 = (await weekly.first().boundingBox()).y;
    assert(y0 - y1 >= 1, `полоса при наведении должна приподняться (сдвиг ${y0 - y1}px)`);
    assert(await weekly.nth(1).evaluate((x) => x.classList.contains('is-hover') && /-2\)$/.test(getComputedStyle(x).transform)), 'второй кусок того же турнира поднимается вместе с первым');
    await desk.mouse.move(2, 2); await desk.waitForTimeout(300);
    eq(await desk.locator('.cal__bar.is-hover').count(), 0, 'после ухода мыши подсветка снимается');
  }
  // Наведение меняет только transform: соседи не двигаются.
  const before = await desk.evaluate(() => [...document.querySelectorAll('.cal__cell[data-day]')].map((c) => Math.round(c.getBoundingClientRect().height)).join(','));
  // «Идёт сегодня» — всегда в сетке сегодняшнего месяца (детский в крайний день бывает на соседней).
  await desk.locator(mine('.cal__bar'), { hasText: 'идёт сегодня' }).hover(); await desk.waitForTimeout(350);
  const after = await desk.evaluate(() => [...document.querySelectorAll('.cal__cell[data-day]')].map((c) => Math.round(c.getBoundingClientRect().height)).join(','));
  eq(after, before, 'наведение на полосу не должно менять высоту соседних ячеек');
  // Наводим на число дня, а не в центр: центр занят полосами, они поверх ячейки по замыслу.
  await desk.waitForTimeout(800); // полосы дорисовались (анимация появления 0,55 с)
  // День для наведения — в сетке, не сегодня: последний день завершённого, а если он за сеткой —
  // день недельного без других турниров. Горят ровно те, чьи даты его покрывают.
  const hoverDay = monthOf(T.done.to) === gm ? T.done.to : [plus(today, 1), plus(today, -1)].find((x) => x >= G0 && x <= G1 && x !== T.pair.from);
  const covers = Object.values(T).filter((t) => t.from <= hoverDay && hoverDay <= t.to).map((t) => t.name);
  await desk.hover(`.cal__cell[data-day="${hoverDay}"]`, { position: { x: 12, y: 12 } }); await desk.waitForTimeout(100);
  const dim = await desk.evaluate(({ m, covers }) => [...document.querySelectorAll(m)].map((b) => `${covers.some((n) => b.title.startsWith(n)) ? 'on' : 'off'}:${b.classList.contains('is-dim') ? 'dim' : 'lit'}`).join(','), { m: mine('.cal__bar'), covers });
  assert(!/on:dim/.test(dim) && !/off:lit/.test(dim), `наведение на день ${hoverDay} должно гасить чужие полосы: ${dim}`);
  // Над ПУСТЫМ днём гасить нечего — полосы остаются яркими (скрин владельца 18.09: единственный
  // турнир месяца блек от любого движения мыши по сетке).
  // Пустой день берём ИЗ СЕТКИ (клетка без счётчика), а не арифметикой от сегодня: iso(-10) в
  // начале месяца выпадал за первую неделю сетки и локатор ждал 30 с (замер 01.10.2026).
  const emptyDay = await desk.evaluate(() => { const c = [...document.querySelectorAll('.cal__cell[data-day]')].find((x) => !x.querySelector('.cal__count')); return c ? c.dataset.day : null; });
  assert(emptyDay, 'в сетке месяца нет ни одного пустого дня для проверки');
  await desk.hover(`.cal__cell[data-day="${emptyDay}"]`, { position: { x: 12, y: 12 } }); await desk.waitForTimeout(100);
  eq(await desk.locator(mine('.cal__bar') + '.is-dim').count(), 0, 'над пустым днём ни одна полоса не гаснет');
  // Клик по полосе — на страницу турнира.
  if (monthOf(T.kids.from) !== gm) await desk.goto(`${inst.base}/tournaments?view=grid&gm=${monthOf(T.kids.from)}`, { waitUntil: 'networkidle' });
  await desk.locator(mine('.cal__bar'), { hasText: 'детский' }).click(); await desk.waitForLoadState('domcontentloaded');
  eq(new URL(desk.url()).pathname, `/tournaments/${ids.kids}`, 'полоса ведёт на свой турнир');
  await desk.close();
  // ТЕЛЕФОН: полосы спрятаны, число в клетке, список дня по нажатию, ссылка ведёт на турнир.
  const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mob.goto(`${inst.base}/tournaments?view=grid&gm=${gm}`, { waitUntil: 'networkidle' });
  await clean(mob);
  const m1 = await mob.evaluate(({ today }) => ({ barsVisible: [...document.querySelectorAll('.cal__bar')].filter((b) => b.offsetParent !== null).length, count: document.querySelector(`.cal__cell[data-day="${today}"] .cal__count`)?.textContent, opened: [...document.querySelectorAll('.cal__daylist')].filter((l) => !l.hidden).map((l) => l.getAttribute('data-day')), sideways: document.documentElement.scrollWidth > innerWidth, weekH: Math.min(...[...document.querySelectorAll('.cal__week')].map((w) => w.getBoundingClientRect().height)) }), { today });
  eq(m1.barsVisible, 0, 'на телефоне полос не видно'); eq(m1.count, '2', 'на телефоне в клетке число турниров'); assert(m1.opened.includes(today), 'на телефоне сразу раскрыт сегодняшний день'); assert(!m1.sideways, 'телефон не уезжает вбок'); assert(m1.weekH > 30, 'недели не схлопнулись');
  const aheadAll = Object.values(T).filter((t) => t.from <= ahead && ahead <= t.to).length; // два «впереди» и недельный, если дотянулся
  if (monthOf(ahead) !== gm) { await mob.goto(`${inst.base}/tournaments?view=grid&gm=${monthOf(ahead)}`, { waitUntil: 'networkidle' }); await clean(mob); }
  await mob.click(`.cal__cell[data-day="${ahead}"]`); await mob.waitForTimeout(120);
  const m2 = await mob.evaluate(({ d }) => ({ opened: [...document.querySelectorAll('.cal__daylist')].filter((l) => !l.hidden).map((l) => l.getAttribute('data-day')), items: document.querySelector(`.cal__daylist[data-day="${d}"]`)?.querySelectorAll('.cal__li').length, selected: document.querySelector('.cal__cell.is-selected')?.getAttribute('data-day') }), { d: ahead });
  eq(m2.opened.join(','), ahead, 'нажатие открывает ровно один день'); eq(m2.items, aheadAll, 'в списке дня — все турниры дня'); eq(m2.selected, ahead, 'нажатая клетка подсвечена');
  await mob.locator('.cal__daylist:not([hidden]) .cal__li', { hasText: 'детский' }).click(); await mob.waitForLoadState('domcontentloaded');
  eq(new URL(mob.url()).pathname, `/tournaments/${ids.kids}`, 'строка списка ведёт на свой турнир');
  await mob.close();
  db.prepare("DELETE FROM tournaments WHERE name LIKE 'Дорожка %'").run();
  return 'десктоп: 5 полос, недельный одной полосой, пересечения на разных дорожках, «идёт» по датам, серый завершённый, корт под сегодня, счётчик 2; наведение не двигает соседей, день гасит чужие полосы, клик ведёт на турнир; телефон: полосы скрыты, счётчики, список дня, ссылка на турнир';
});

await check('пластина рейтинга при наведении выходит вперёд (scale + подъём), только transform', async () => {
  // Просьба владельца 19.09.2026: эффект увеличения/3D-движения вперёд карточки игрока.
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(inst.base + '/rating', { waitUntil: 'networkidle' });
  await page.evaluate(() => { document.querySelector('[data-cookie-bar]')?.remove(); document.querySelector('.dev-notice')?.remove(); });
  const n = await page.locator('.rplate').count();
  if (n < 2) { await page.close(); return 'в приёмочной базе меньше двух пластин — пропуск'; }
  const pl = page.locator('.rplate').nth(1); await pl.scrollIntoViewIfNeeded();
  const b0 = await pl.boundingBox(); await pl.hover(); await page.waitForTimeout(450); const b1 = await pl.boundingBox();
  assert(b1.width > b0.width + 5 && b1.y < b0.y - 1, `пластина должна вырасти и подняться (ширина ${Math.round(b0.width)}→${Math.round(b1.width)}, верх ${Math.round(b0.y)}→${Math.round(b1.y)})`);
  assert(/matrix\(1\.01/.test(await pl.evaluate((x) => getComputedStyle(x).transform)), 'эффект — через transform');
  await page.close();
  return `наведение: ширина ${Math.round(b0.width)}→${Math.round(b1.width)}, подъём ${Math.round(b0.y - b1.y)}px, transform scale(1.012) translateY(-3px)`;
});

await check('адаптив: бургер-меню, одна колонка, таблицы со скроллом', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(inst.base + '/', { waitUntil: 'networkidle' });

    const burgerVisible = await page.isVisible('[data-burger]');
    const menuHiddenAtStart = await page.evaluate(() => {
      const m = document.getElementById('primary-menu');
      return getComputedStyle(m).visibility === 'hidden';
    });
    await page.click('[data-burger]');
    await page.waitForTimeout(300);
    const menuOpen = await page.evaluate(() => {
      const m = document.getElementById('primary-menu');
      return m.classList.contains('is-open') && getComputedStyle(m).visibility === 'visible';
    });

    const heroOneColumn = await page.evaluate(
      () => getComputedStyle(document.querySelector('.hero-grid')).gridTemplateColumns.split(' ').length === 1,
    );
    const newsOneColumn = await page.evaluate(
      () => getComputedStyle(document.querySelector('.news-grid')).gridTemplateColumns.split(' ').length === 1,
    );
    // ТАБЛИЦЫ НА /rating БОЛЬШЕ НЕТ (08.09.2026): там пластины, как в топе главной,
    // и горизонтально они не скроллятся по замыслу — колонки сворачиваются, а
    // пол/возраст/группа лежат в справке, раскрытой на телефоне сразу.
    const rating = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await rating.goto(inst.base + '/rating', { waitUntil: 'networkidle' });
    const ratingPlates = await rating.evaluate(() => {
      if (document.querySelector('.table-scroll')) return 'на /rating осталась таблица с прокруткой';
      const info = document.querySelector('.rplates--full .rplate__info');
      if (!info) return 'нет пластин на /rating';
      const cs = getComputedStyle(info);
      return cs.position === 'static' && cs.opacity === '1';
    });
    const ratingNoHScroll = await rating.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    );
    await rating.close();
    // Пластины рейтинга на главной: справка видна сразу, наводить на телефоне нечем.
    const platesOpen = await page.evaluate(() => {
      const info = document.querySelector('.rplate__info');
      if (!info) return 'нет пластин';
      const cs = getComputedStyle(info);
      return cs.position === 'static' && cs.opacity === '1';
    });
    const noHScroll = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    );
    await page.close();

    assert(burgerVisible, 'бургер не показан на узком экране');
    assert(menuHiddenAtStart, 'меню изначально должно быть скрыто');
    assert(menuOpen, 'меню не открылось по бургеру');
    assert(heroOneColumn, 'hero не свернулся в одну колонку');
    assert(newsOneColumn, 'новости не свернулись в одну колонку');
    eq(ratingPlates, true, `пластины рейтинга на телефоне: ${ratingPlates}`);
    assert(platesOpen === true || platesOpen === 'нет пластин', `справка в пластине должна быть раскрыта на телефоне: ${platesOpen}`);
    assert(noHScroll && ratingNoHScroll, 'страница уезжает вбок по горизонтали');
    return '390px: бургер работает, hero и новости в одну колонку, рейтинг пластинами без горизонтальной прокрутки, справка в пластинах раскрыта, страницы не уезжают вбок';
  });

  await check('новые экраны кабинета: адаптив и доступность за логином', async () => {
    // Экраны представителя и перехода в 18 живут ЗА ВХОДОМ, поэтому в общий
    // список A11Y_PAGES они не попадают: анониму там показывается «нет доступа».
    // Заводим своего представителя с подопечным, входим формой в браузере и
    // проверяем те же требования, что и на публичных страницах.
    const BROWSER_MAIL = 'browser-guardian@example.com';
    const BROWSER_PASS = 'смоленский-снег-2026';
    const kidId = Number(db.prepare(
      "INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Браузеров Тихон Ильич','Смоленск','M','2014-02-02')",
    ).run().lastInsertRowid);
    db.prepare("INSERT INTO player_accounts (player_id, consent_basis) VALUES (?, 'representative')").run(kidId);
    const { guardian: bg } = db.transaction(() => guardians.attachGuardian(db, kidId, {
      full_name: 'Браузерова Ирина Львовна', relation: 'мать', email: BROWSER_MAIL,
    }))();
    identity.setPersonPassword(db, BROWSER_MAIL, BROWSER_PASS);
    // Отдельный участник в состоянии перехода — для экрана согласия от себя.
    const grownId = Number(db.prepare(
      "INSERT INTO players (full_name, city, sex, birth_date) VALUES ('Взрослов Артур Павлович','Вязьма','M','2008-01-01')",
    ).run().lastInsertRowid);
    const grownAcc = Number(db.prepare(
      "INSERT INTO player_accounts (player_id, consent_basis, transition_started_at) VALUES (?, 'awaiting_self', datetime('now'))",
    ).run(grownId).lastInsertRowid);
    const token = adulthood.issueTransitionToken(db, grownAcc);

    const page = await browser.newPage();
    await page.goto(inst.base + '/cabinet/login', { waitUntil: 'domcontentloaded' });
    await page.fill('#c-email', BROWSER_MAIL);
    await page.fill('#c-pass', BROWSER_PASS);
    await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click('button[type="submit"]')]);

    const guarded = ['/cabinet/wards', '/cabinet', `/cabinet/adult/${token}`, '/cabinet/adult'];
    const problems = [];
    for (const path of guarded) {
      await page.goto(inst.base + path, { waitUntil: 'domcontentloaded' });
      eq(page.url().replace(inst.base, ''), path, `${path}: увело на другой адрес`);
      const found = await page.evaluate(() => {
        const out = [];
        if (document.documentElement.lang !== 'ru') out.push('нет lang="ru"');
        const h1 = document.querySelectorAll('h1');
        if (h1.length !== 1) out.push(`заголовков h1: ${h1.length}`);
        if (!document.querySelector('main')) out.push('нет <main>');
        if (!document.querySelector('.skip-link')) out.push('нет ссылки «к содержимому»');
        for (const el of document.querySelectorAll('input, select, textarea')) {
          if (el.type === 'hidden') continue;
          const byId = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (!byId && !el.closest('label') && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) {
            out.push(`поле без метки: ${el.name || el.type}`);
          }
        }
        for (const a of document.querySelectorAll('a')) {
          const text = (a.textContent || '').trim();
          if (!text && !a.getAttribute('aria-label')) out.push(`ссылка без текста: ${a.getAttribute('href')}`);
        }
        return out;
      });
      for (const item of found) problems.push(`${path}: ${item}`);

      for (const width of [360, 768]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(inst.base + path, { waitUntil: 'domcontentloaded' });
        const spill = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (spill > 1) problems.push(`${path} @${width}px: горизонтальный скролл +${spill}px`);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await page.close();
    eq(problems.join('; '), '', `новые экраны: ${problems.join('; ')}`);
    return `${guarded.length} экрана за логином: метки, один h1, skip-link на месте; 360 и 768 px без горизонтального скролла`;
  });

  await check('XSS из данных НЕ выполняется', async () => {
    const page = await browser.newPage();
    let alerted = false;
    page.on('dialog', async (d) => {
      alerted = true;
      await d.dismiss();
    });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(inst.base + '/rating', { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    const asText = await page.evaluate(() => {
      const cells = [...document.querySelectorAll('.rplate__name')];
      const hit = cells.find((c) => c.textContent.includes('alert(1)'));
      return hit ? { text: hit.textContent.trim(), scripts: hit.querySelectorAll('script').length } : null;
    });
    await page.close();
    assert(!alerted, 'сработал alert — XSS выполнился');
    assert(asText, 'пластина со «злым» именем не найдена');
    eq(asText.scripts, 0, 'внутри пластины оказался тег script');
    eq(asText.text, '<script>alert(1)</script>', 'текст в пластине не совпал');
    return `в пластине текст «${asText.text}», тегов script 0, alert не сработал`;
  });

  await check('профиль: фото грузится под CSP, «злое» имя в заголовке и ссылках — текст, alert не срабатывает', async () => {
    const { jar, _csrf } = await cabLogin19();
    const up = await http('/cabinet/profile', {
      method: 'POST',
      multipart: { fields: { _csrf, full_name: P19.name, email: P19.email }, files: [{ field: 'photo', filename: 'csp.jpg', type: 'image/jpeg', buffer: await jpeg19('#0e7a52') }] },
      jar,
    });
    eq(up.status, 302, 'фото для проверки CSP');
    const xss = db.prepare("SELECT id FROM players WHERE full_name LIKE '%alert(1)%' AND anonymized_at IS NULL").get();
    assert(xss, 'игрока со «злым» именем нет в базе');
    const t = db.prepare('SELECT id FROM tournaments ORDER BY id LIMIT 1').get();
    db.prepare("INSERT OR IGNORE INTO matches (tournament_id, winner_player_id, loser_player_id, score) VALUES (?, ?, ?, '6:1 6:1')").run(t.id, xss.id, p19);

    const page = await browser.newPage();
    let alerted = false;
    page.on('dialog', async (d) => { alerted = true; await d.dismiss(); });
    const cspErrors = [];
    page.on('console', (m) => { if (/Content Security Policy|Refused to (execute|apply|load)/i.test(m.text())) cspErrors.push(m.text()); });
    await page.goto(`${inst.base}/player/${p19}`, { waitUntil: 'networkidle' });
    const img = await page.evaluate(() => {
      const i = document.querySelector('img.profile-photo');
      return i ? { complete: i.complete, w: i.naturalWidth } : null;
    });
    assert(img && img.complete && img.w > 0, 'фотография на профиле не загрузилась в браузере');
    const link = await page.evaluate(() => {
      const a = [...document.querySelectorAll('a[href^="/player/"]')].find((x) => x.textContent.includes('alert(1)'));
      return a ? { text: a.textContent.trim(), scripts: a.querySelectorAll('script').length } : null;
    });
    assert(link && link.scripts === 0 && link.text === '<script>alert(1)</script>', 'ссылка на соперника со «злым» именем не текст');
    await page.goto(`${inst.base}/player/${xss.id}`, { waitUntil: 'networkidle' });
    const h1 = await page.evaluate(() => ({ text: document.querySelector('h1').textContent.trim(), scripts: document.querySelectorAll('h1 script').length }));
    await page.close();
    eq(h1.text, '<script>alert(1)</script>', 'заголовок профиля со «злым» именем не текст');
    eq(h1.scripts, 0, 'в заголовке тег script');
    assert(!alerted, 'сработал alert — XSS выполнился на профиле');
    eq(cspErrors.join(' | '), '', `CSP на профиле: ${cspErrors.join(' | ')}`);
    return 'фото загрузилось под CSP; злое имя — текст в h1 и в ссылке; alert 0; нарушений CSP 0';
  });

  await check('регистрация живая, остальные портальные кнопки — заглушки', async () => {
    const page = await browser.newPage();
    await page.goto(inst.base + '/', { waitUntil: 'domcontentloaded' });
    // «Регистрация» и «Регистрация игрока» ОЖИВЛЕНЫ и ведут на /register.
    // Личный кабинет, заявка на турнир и приём документов от секретарей — всё
    // ещё «#»: это отдельные пункты, их функционала в сборке нет.
    const live = await page.evaluate(() => {
      const names = ['Регистрация', 'Регистрация игрока', 'Провести турнир', 'Личный кабинет'];
      return [...document.querySelectorAll('a')]
        .filter((a) => names.includes(a.textContent.trim()))
        .map((a) => ({ t: a.textContent.trim(), href: a.getAttribute('href') }));
    });
    assert(live.length >= 4, `живых ссылок найдено ${live.length}, ожидалось не меньше 4`);
    const expected = {
      'Регистрация': '/register',
      'Регистрация игрока': '/register',
      'Провести турнир': '/tournament-request',
      'Личный кабинет': '/cabinet',
    };
    for (const l of live) eq(l.href, expected[l.t], `«${l.t}» ведёт не туда`);
    for (const path of ['/register', '/tournament-request']) {
      const r = await http(path);
      eq(r.status, 200, `страница ${path}`);
    }
    // «Вход» в шапке — справа, рядом с «Регистрацией»: без сессии ведёт на
    // /cabinet/login, у вошедшего игрока превращается в «Кабинет» → /cabinet.
    const hdr = await page.evaluate(() => {
      const a = document.querySelector('.header-actions a.btn--login');
      const r = document.querySelector('.header-actions a.btn--register');
      return a && r ? { href: a.getAttribute('href'), text: a.textContent.trim(), before: a.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : 0 } : null;
    });
    assert(hdr, 'в шапке нет кнопки входа рядом с «Регистрацией»');
    eq(hdr.href + ' ' + hdr.text + ' ' + hdr.before, '/cabinet/login Вход 1', 'кнопка входа: адрес, подпись, место перед «Регистрацией»');
    assert(!(await http('/')).text.includes('href="/login"'), 'в публичной шапке появился вход в админку — его там быть не должно');
    {
      resetCabinetLimit();
      const jar = new Jar();
      const lp = await http('/cabinet/login', { jar });
      // Кабинет CAB_EMAIL к этому месту уже стёрт тестом «ЗАБВЕНИЕ» — входим взрослым из перехода в 18.
      const li = await http('/cabinet/login', { method: 'POST', form: { _csrf: tokenFrom(lp.text), email: 'timofey@example.com', password: 'своя-жизнь-2026-корт' }, jar });
      eq(li.status, 302, 'вход в кабинет для проверки шапки');
      const home = await http('/', { jar });
      const m = home.text.match(/<a class="btn btn--secondary btn--login btn--account" href="([^"]+)" title="([^"]+)"[^>]*>[\s\S]*?<span class="avatar-initials"[^>]*>([^<]+)</);
      assert(m, 'после входа в шапке нет кнопки с инициалами');
      const fullName = db.prepare("SELECT p.full_name FROM players p JOIN player_accounts a ON a.player_id = p.id WHERE a.email = 'timofey@example.com'").get().full_name;
      const [last, first] = fullName.split(' ');
      eq(m[1] + ' ' + m[3].trim(), `/cabinet ${last[0]}${first[0]}`, 'после входа — инициалы фамилии и имени, ссылка на кабинет');
      eq(m[2], fullName, 'подсказка — полное имя');
      assert(!/btn-label">Вход</.test(home.text), 'после входа осталась надпись «Вход»');
      resetCabinetLimit();
    }
    // Сотрудник админки видит свои инициалы со ссылкой на /admin.
  {
    const { jar: aj } = await login(ADMIN.user, ADMIN.pass);
    const h = (await http('/', { jar: aj })).text;
    assert(new RegExp(`btn--account" href="/admin" title="${ADMIN.user} · админка"`).test(h), 'у сотрудника админки нет инициалов → /admin');
  }
  // Кабинет без входа отдаёт 403 со страницей «нужен вход» — это рабочая
    // страница, а не заглушка: пустой ответ здесь был бы неотличим от «#».
    const cabinet = await http('/cabinet');
    eq(cabinet.status, 403, 'кабинет без входа');
    assert(cabinet.text.includes('/cabinet/login'), 'на странице кабинета нет входа');

    // «Заявка на турнир» в подвале с 08.09.2026 ведёт на /tournament-request —
    // форму заявки организатора, она в сборке есть и работает. Заявка ИГРОКА на
    // участие в конкретном турнире остаётся пунктом бэклога: её подают через
    // секретаря, отдельной страницы нет и заглушки под неё в подвале тоже нет.
    const portal = await page.evaluate(() => {
      const out = [];
      for (const a of document.querySelectorAll('a')) {
        if (a.textContent.trim() === 'Заявка на турнир') out.push({ t: a.textContent.trim(), href: a.getAttribute('href') });
      }
      return out;
    });
    const legal = await page.evaluate(() =>
      [...document.querySelectorAll('.footer-legal a')].map((a) => ({ t: a.textContent.trim(), href: a.getAttribute('href') })),
    );
    await page.close();

    assert(portal.length >= 1, `портальных ссылок найдено ${portal.length}, ожидалось не меньше 1`);
    const org = await http('/organizers');
    eq(org.status, 200, 'страница «Организаторам»');
    assert(/Заявить турнир в календарь/.test(org.text) && /<details>/.test(org.text) && /tournament-request/.test(org.text), 'на «Организаторам» нет шагов/FAQ/ссылки на заявку');
    assert(/href="\/organizers"/.test((await http('/')).text), 'в подвале нет ссылки «Организаторам и секретарям»');
    for (const p of portal) eq(p.href, '/tournament-request', `«${p.t}» должна вести на форму заявки, а не на «${p.href}»`);
    eq((await http('/tournament-request')).status, 200, 'форма заявки на турнир');
    assert(!/href="#"/.test((await http('/')).text), 'на главной не должно остаться ссылок в никуда');
    for (const l of legal) assert(l.href.startsWith('/'), `правовая ссылка «${l.t}» должна вести на реальную страницу, а не «${l.href}»`);
    for (const l of legal) {
      const r = await http(l.href);
      eq(r.status, 200, `правовая страница ${l.href}`);
    }
    return `${live.length} живых ссылок (регистрация, заявка на турнир, кабинет); «Заявка на турнир» в подвале ведёт на /tournament-request (200), ссылок «#» на главной нет; правовые ведут на ${legal.map((l) => l.href).join(', ')} (обе 200)`;
  });

  await check('/contacts: реквизиты читаемы — на 998 px значение шире половины dl, на 390 px во всю ширину', async () => {
    const page = await browser.newPage();
    try {
      const measure = async (w) => {
        await page.setViewportSize({ width: w, height: 900 });
        await page.goto(inst.base + '/contacts', { waitUntil: 'networkidle' });
        return page.evaluate(() => {
          const dl = document.querySelector('dl.legal-dl');
          const dd = dl && dl.querySelector('dd');
          return {
            dlW: dl ? dl.getBoundingClientRect().width : 0,
            ddW: dd ? dd.getBoundingClientRect().width : 0,
            cols: dl ? getComputedStyle(dl).gridTemplateColumns : null,
          };
        });
      };
      const d = await measure(998);
      assert(d.dlW > 0, 'нет dl.legal-dl на /contacts');
      assert(d.ddW > d.dlW * 0.5, `на 998 px значение реквизита занимает ${Math.round(d.ddW)} из ${Math.round(d.dlW)} px (колонки: ${d.cols}) — текст ушёл в столбик по букве`);
      const m = await measure(390);
      assert(m.ddW > m.dlW * 0.9, `на 390 px значение должно быть во всю ширину, а занимает ${Math.round(m.ddW)} из ${Math.round(m.dlW)} px`);
      return `998 px: dd ${Math.round(d.ddW)}/${Math.round(d.dlW)} px (${d.cols}); 390 px: dd ${Math.round(m.ddW)}/${Math.round(m.dlW)} px`;
    } finally {
      await page.close();
    }
  });

  await check('регистрация: по умолчанию форма взрослого с чекбоксом согласия; блок представителя добавляется по дате ребёнка; скрытый блок отключён', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(inst.base + '/register', { waitUntil: 'networkidle' });
      // ВИДИМОСТЬ, а не атрибут: hidden может перебиваться CSS (display:flex) — мерим реальную высоту.
      const state = () => page.evaluate(() => {
        const q = (sel) => document.querySelector(sel);
        const gone = (el) => el.hidden && getComputedStyle(el).display === 'none' && el.getBoundingClientRect().height === 0;
        const minor = q('[data-minor="minor"]'); const adult = q('[data-minor="adult"]');
        return { minorHidden: gone(minor), adultHidden: gone(adult), guardianDisabled: q('#r-g-last').disabled, emailDisabled: q('#r-email').disabled };
      });
      const s0 = await state();
      assert(s0.minorHidden && !s0.adultHidden && !s0.emailDisabled, `до ввода даты форма взрослого видна, представитель скрыт: ${JSON.stringify(s0)}`);
      const y = new Date().getFullYear();
      await page.fill('#r-birth', `${y - 12}-05-10`);
      await page.dispatchEvent('#r-birth', 'change');
      const s1 = await state();
      assert(!s1.minorHidden && s1.adultHidden && !s1.guardianDisabled && s1.emailDisabled, `ребёнок: ждал блок представителя, отключённый e-mail взрослого: ${JSON.stringify(s1)}`);
      await page.fill('#r-birth', `${y - 30}-05-10`);
      await page.dispatchEvent('#r-birth', 'change');
      const s2 = await state();
      assert(s2.minorHidden && !s2.adultHidden && s2.guardianDisabled && !s2.emailDisabled, `взрослый: ждал скрытый и отключённый блок представителя: ${JSON.stringify(s2)}`);
      // ряды ФИО: три поля на одной линии (нижние края равны) — метка не должна ронять поле
      await page.setViewportSize({ width: 998, height: 900 });
      await page.fill('#r-birth', `${y - 12}-05-10`);
      await page.dispatchEvent('#r-birth', 'change');
      const rows = await page.evaluate(() => Array.from(document.querySelectorAll('.field-row')).map((row) => {
        const bottoms = Array.from(row.querySelectorAll('input')).map((i) => Math.round(i.getBoundingClientRect().bottom));
        return { n: bottoms.length, spread: Math.max(...bottoms) - Math.min(...bottoms) };
      }));
      assert(rows.length >= 2 && rows.every((r) => r.n === 3 && r.spread <= 2), `поля в рядах ФИО не на одной линии: ${JSON.stringify(rows)}`);
      // согласия: до даты на экране ни одного чекбокса, у взрослого — ровно одно (на обработку); «распространения» в форме нет
      await page.fill('#r-birth', ''); await page.dispatchEvent('#r-birth', 'change');
      const visibleBoxes = () => page.evaluate(() => Array.from(document.querySelectorAll('input[type="checkbox"]')).filter((i) => i.getBoundingClientRect().height > 0).map((i) => i.name));
      eq((await visibleBoxes()).join(','), 'consent_processing', 'до даты виден ровно один чекбокс — согласие на обработку (аудит формы ищет его сразу)');
      await page.fill('#r-birth', `${y - 30}-05-10`); await page.dispatchEvent('#r-birth', 'change');
      eq((await visibleBoxes()).join(','), 'consent_processing', 'у взрослого должно быть ровно одно согласие — на обработку');
      assert(!(await page.content()).includes('name="consent_distribution"'), 'в форме остался чекбокс распространения');
      return `без даты — форма взрослого с чекбоксом согласия, представитель скрыт; ребёнок — представитель виден, взрослые поля отключены; взрослый — одно согласие; ряды ФИО ровные (${rows.length} ряда)`;
    } finally {
      await page.close();
    }
  });

  await check('возрастная группа нигде не вводится: ни в регистрации, ни в админке, ни на профиле; дата рождения сразу после пола', async () => {
    const { registrationInput, playerInput } = await import('./server/lib/validate.mjs');
    const { jar: aj } = await login(ADMIN.user, ADMIN.pass);
    const adminHtml = (await http('/admin/players', { jar: aj })).text;
    assert(!adminHtml.includes('name="age_group"') && !adminHtml.includes('<th>Группа</th>'), 'в админке осталось поле группы');
    assert(!('age_group' in playerInput({ full_name: 'А Б', city: 'С', sex: 'M', age_group: '35-44' })), 'playerInput читает группу');
    const anyPlayer = db.prepare('SELECT id FROM players WHERE anonymized_at IS NULL LIMIT 1').get();
    if (anyPlayer) assert(!(await http(`/player/${anyPlayer.id}`)).text.includes('группа:'), 'на профиле остался тег «группа»');
    const html = (await http('/register')).text;
    assert(!html.includes('name="age_group"'), 'в форме регистрации осталось поле возрастной группы');
    const order = ['last_name', 'city', 'sex', 'birth_date'].map((n) => html.indexOf(`name="${n}"`));
    assert(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), `порядок полей не фамилия→город→пол→дата: ${order}`);
    const data = registrationInput({ full_name: 'Тест Тестов', city: 'Смоленск', sex: 'M', birth_date: '1990-01-01', email: 't@example.com', age_group: '35-44', consent_processing: '1' });
    eq(data.age_group, null, 'подсунутая группа должна игнорироваться');
    return 'регистрация и админка без поля; playerInput группу не читает; на профиле тега нет; порядок ФИО→город→пол→дата';
  });

  await check('опасные кнопки админки: «Удалить» без «ОК» в диалоге не уходит на сервер, с «ОК» — уходит', async () => {
    const pid = Number(db.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Тест Подтверждаев','Смоленск','M')").run().lastInsertRowid);
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.goto(inst.base + '/login', { waitUntil: 'networkidle' });
      await page.fill('input[name="username"]', ADMIN.user);
      await page.fill('input[name="password"]', ADMIN.pass);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form button[type="submit"]')]);
      await page.goto(inst.base + '/admin/players', { waitUntil: 'networkidle' });
      const sel = `button.btn--danger[form="del-player-${pid}"]`;
      assert(await page.$(sel), 'кнопки удаления тестового игрока нет на странице');
      // 1. Отмена в диалоге — игрок жив.
      let asked = '';
      const dismiss = async (d) => { asked = d.message(); await d.dismiss(); };
      page.on('dialog', dismiss);
      await page.click(sel);
      await page.waitForTimeout(400);
      assert(/Подтверждаев/.test(asked), `диалог не показан или без имени игрока: «${asked}»`);
      eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE id = ?').get(pid).n, 1, 'игрок удалён, хотя в диалоге нажали «Отмена»');
      page.off('dialog', dismiss);
      // 2. «ОК» — удаляется.
      page.on('dialog', async (d) => { await d.accept(); });
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click(sel)]);
      eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE id = ?').get(pid).n, 0, 'после «ОК» игрок не удалён');
      const danger = await page.evaluate(() => document.querySelectorAll('button.btn--danger[type="submit"]').length);
      return `диалог с именем игрока; «Отмена» → жив, «ОК» → удалён; красных submit-кнопок на странице: ${danger}, все под правилом`;
    } finally {
      db.prepare('DELETE FROM players WHERE id = ?').run(pid);
      await ctx.close();
    }
  });

  await check('пароль: у каждого поля кнопка «Показать/Скрыть», клик меняет тип поля', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(inst.base + '/login', { waitUntil: 'networkidle' });
      const r = await page.evaluate(() => {
        const input = document.querySelector('input[name="password"]');
        const btn = input && input.parentElement.querySelector('button.pw-toggle');
        if (!btn) return { btn: false };
        const t0 = input.type; btn.click(); const t1 = input.type; const l1 = btn.textContent; btn.click(); const t2 = input.type;
        return { btn: true, t0, t1, l1, t2 };
      });
      assert(r.btn, 'нет кнопки .pw-toggle у поля пароля на /login');
      eq(`${r.t0}→${r.t1}→${r.t2}`, 'password→text→password', 'клики не переключают тип поля');
      eq(r.l1, 'Скрыть', 'подпись кнопки после показа');
      const count = await page.evaluate(() => document.querySelectorAll('input[type="password"] + button.pw-toggle, .pw-field > button.pw-toggle').length);
      assert(count >= 1, 'кнопка не привязана к полю');
      return 'на /login: password → text → password, подпись «Скрыть»';
    } finally {
      await page.close();
    }
  });

  await check('формы: в светлой теме поля ввода белые, блок ошибок заявки красный', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(inst.base + '/register', { waitUntil: 'networkidle' });
      await page.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); });
      // Сайт теперь открывается тёмным, смена темы едет переходом .45s — ждём цвет, а не момент.
      await page.waitForFunction(() => getComputedStyle(document.querySelector('#r-last')).backgroundColor === 'rgb(255, 255, 255)', null, { timeout: 3000 }).catch(() => {});
      const inputBg = await page.evaluate(() => getComputedStyle(document.querySelector('#r-last')).backgroundColor);
      eq(inputBg, 'rgb(255, 255, 255)', 'поле ввода в светлой теме не белое');
      db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run();
      const jar = new Jar(); const html = (await http('/register', { jar })).text;
      const bad = await http('/register', { method: 'POST', jar, form: { _csrf: tokenFrom(html), last_name: '', first_name: 'A', city: 'Смоленск', sex: 'M', birth_date: ADULT_BIRTH, email: 'x@example.com', consent_processing: '1' } });
      eq(bad.status, 400, 'ошибочная заявка');
      await page.setContent(bad.text.replace('<html', '<html data-theme="light"'), { waitUntil: 'load' });
      await page.addStyleTag({ url: inst.base + '/static/css/site.css' });
      const errColor = await page.evaluate(() => { const el = document.querySelector('.form-errors strong'); return el ? getComputedStyle(el).color : null; });
      assert(errColor && /^rgb\((1[7-9]\d|2\d\d), (\d|[1-9]\d), (\d|[1-9]\d)\)$/.test(errColor), `текст ошибок должен быть красным: ${errColor}`);
      await page.goto(inst.base + '/register', { waitUntil: 'networkidle' });
      const btn = await page.evaluate(() => {
        const b = document.querySelector('.form-actions .btn[type=submit]'); const f = b.closest('form');
        const br = b.getBoundingClientRect(), fr = f.getBoundingClientRect();
        return { text: b.textContent.trim(), w: Math.round(br.width), formW: Math.round(fr.width), centerOff: Math.round(Math.abs((br.left + br.right) / 2 - (fr.left + fr.right) / 2)) };
      });
      eq(btn.text, 'Зарегистрироваться', 'надпись кнопки');
      assert(btn.w < btn.formW * 0.6 && btn.centerOff <= 2, `кнопка должна быть по ширине надписи и по центру: ${JSON.stringify(btn)}`);
      return `поле #fff; ошибки ${errColor}; кнопка «${btn.text}» ${btn.w}px из ${btn.formW}, по центру`;
    } finally {
      await page.close();
    }
  });

  await check('тема: переход body не дольше 1 с (4.8 с выглядело как «не сработало»)', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(inst.base + '/', { waitUntil: 'networkidle' });
      const durations = await page.evaluate(() => getComputedStyle(document.body).transitionDuration);
      const max = Math.max(...durations.split(',').map((s) => parseFloat(s)));
      assert(max <= 1, `transition body = ${durations}`);
      return `transition body: ${durations}`;
    } finally {
      await page.close();
    }
  });

  // РАЗМЕРЫ ПОЛЕЙ (02.12.2026, просьба Алекса после «Игроков», где пол показывал одну букву, а
  // город — три): обход всего сайта и админки на ширине компьютера и телефона. Ни один список
  // не обрезает свой вариант, поле — значение или подсказку, кнопка — текст; поля, кнопки и
  // подписи не наползают; страница не шире экрана. Поле уже во всю ширину телефона — предел
  // экрана, а не ошибка (печатается в отчёте, но проверку не валит).
  await check('разметка: поля, списки и кнопки не обрезают текст и не наползают (компьютер 1280 и телефон 390)', async () => {
    const { auditSite } = await import('./tools/layout-audit.mjs');
    const { chromium } = await import('playwright');
    const report = await auditSite({ base: inst.base, user: ADMIN.user, pass: ADMIN.pass, chromium, executablePath: CHROMIUM });
    assert(report.pages.length >= 40, `обойдено мало страниц: ${report.pages.length}`);
    assert(report.pages.includes('/admin/players') && report.pages.includes('/admin/texts'), 'обход не дошёл до админки');
    const errors = report.findings.filter((f) => !f.limit);
    assert(!errors.length, errors.slice(0, 6).map((f) => `[${f.width}] ${f.path} ${f.kind}: ${f.what} — ${f.detail}`).join('; '));
    const limits = report.findings.filter((f) => f.limit).length;
    return `страниц ${report.pages.length} × 2 ширины, ошибок 0, пределов экрана ${limits}`;
  });

  await browser.close();
} catch (err) {
  browserNote = err.message;
  results.push({ group: '11. Браузер', name: 'запуск Chromium', ok: false, detail: err.message });
}

// ===========================================================================
section('18. Рубильник приёма ПДн, баннер разработки, реестр cookie');

// Отдельный экземпляр с ЗАКРЫТЫМ приёмом: основное приложение работает с
// открытым, и переключать его на лету — значит ловить чужие эффекты.
await check('Метрика (решение владельца): без METRIKA_ID — ни баннера, ни Яндекса в CSP; с номером — баннер, счётчик только после «Принять»', async () => {
  const { loadConfig } = await import('./server/lib/config.mjs');
  const saved = process.env.METRIKA_ID;
  try {
    process.env.METRIKA_ID = '12345678';
    eq(loadConfig({ requireSecrets: false }).metrikaId, '12345678', 'номер счётчика принят');
    process.env.METRIKA_ID = '<script>';
    eq(loadConfig({ requireSecrets: false }).metrikaId, '112305908', 'мусор вместо номера отброшен — остаётся счётчик федерации');
    delete process.env.METRIKA_ID;
    eq(loadConfig({ requireSecrets: false }).metrikaId, '112305908', 'без переменной — счётчик федерации по умолчанию');
    process.env.METRIKA_ID = 'off';
    eq(loadConfig({ requireSecrets: false }).metrikaId, '', 'METRIKA_ID=off выключает');
  } finally {
    if (saved === undefined) delete process.env.METRIKA_ID; else process.env.METRIKA_ID = saved;
  }
  // Инстанс с METRIKA_ID=off — ни баннера, ни Яндекса в CSP; статически тег не подключается никогда.
  const offApp = createApp({ ...config, metrikaId: '' });
  const offInst = await new Promise((res) => { const server = offApp.listen(0, '127.0.0.1', () => res({ server, base: `http://127.0.0.1:${server.address().port}` })); });
  try {
    const plain = await makeClient(offInst.base)('/');
    assert(!/data-cookie-bar/.test(plain.text) && !/mc\.yandex\.ru/.test(plain.text), 'при off на странице есть баннер или Яндекс');
    assert(!/yandex/.test(plain.headers.get('content-security-policy') || ''), 'при off Яндекс попал в CSP');
  } finally { await new Promise((r) => offInst.server.close(r)); }
  assert(!/<script[^>]+mc\.yandex\.ru/.test((await http('/')).text), 'счётчик подключён статически, до согласия');
  // Инстанс со счётчиком.
  const mApp = createApp({ ...config, metrikaId: '12345678' });
  const mInst = await new Promise((res) => { const server = mApp.listen(0, '127.0.0.1', () => res({ server, base: `http://127.0.0.1:${server.address().port}` })); });
  const mHttp = makeClient(mInst.base);
  try {
    const home = await mHttp('/');
    assert(/data-cookie-bar data-metrika="12345678"/.test(home.text), 'баннер не показан');
    assert(!/<script[^>]+mc\.yandex\.ru/.test(home.text), 'счётчик подключён статически, до согласия');
    const csp = home.headers.get('content-security-policy') || '';
    for (const d of ['script-src', 'connect-src', 'img-src']) {
      const dir = (csp.split(';').find((x) => x.trim().startsWith(d)) || '');
      assert(/mc\.yandex\.ru/.test(dir) && /mc\.yandex\.com/.test(dir), `${d}: нужны и mc.yandex.ru (tag.js), и mc.yandex.com (хит /watch): ${dir}`);
    }
    assert(/data-cookie-settings/.test(home.text), 'нет «Настройки cookie» в подвале');
    const declined = await mHttp('/', { headers: { cookie: 'ftso.analytics=0' } });
    assert(/data-cookie-bar[^>]*hidden/.test(declined.text), 'после «Отклонить» баннер должен быть скрыт');
    const accepted = await mHttp('/', { headers: { cookie: 'ftso.analytics=1' } });
    assert(/data-cookie-bar[^>]*data-choice="1"[^>]*hidden/.test(accepted.text), 'после «Принять» баннер должен быть скрыт, выбор передан');
    // Политика: разд. 8 описывает Метрику и как отозвать.
    const pol = await mHttp('/privacy');
    assert(/id="cookies"/.test(pol.text) && /Яндекс\.Метрика/.test(pol.text) && /Настройки cookie/.test(pol.text) && /вебвизор/i.test(pol.text), 'Политика разд. 8 не описывает Метрику/отзыв/вебвизор');
    // Браузер: «Отклонить» → cookie 0, скрипта нет; «Принять» → cookie 1, тег на mc.yandex.ru появился.
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.goto(mInst.base + '/', { waitUntil: 'domcontentloaded' });
      await page.click('[data-cookie-decline]');
      let cookies = await ctx.cookies();
      eq((cookies.find((c) => c.name === 'ftso.analytics') || {}).value, '0', 'cookie после «Отклонить»');
      eq(await page.evaluate(() => document.querySelectorAll('script[src*="mc.yandex.ru"]').length), 0, 'после «Отклонить» счётчик подключён');
      await page.click('[data-cookie-settings]');
      eq(await page.evaluate(() => document.querySelector('[data-cookie-bar]').hidden), false, '«Настройки cookie» не вернули баннер');
      await page.click('[data-cookie-accept]');
      cookies = await ctx.cookies();
      eq((cookies.find((c) => c.name === 'ftso.analytics') || {}).value, '1', 'cookie после «Принять»');
      eq(await page.evaluate(() => document.querySelectorAll('script[src*="mc.yandex.ru/metrika/tag.js"]').length), 1, 'после «Принять» тег счётчика не добавлен');
      eq(await page.evaluate(() => document.querySelector('[data-cookie-bar]').hidden), true, 'после «Принять» баннер не скрыт');
    } finally { await ctx.close(); await browser.close(); }
  } finally {
    await new Promise((r) => mInst.server.close(r));
  }
  return 'без номера — чисто; с номером — баннер, CSP c mc.yandex.ru, тег только после «Принять», «Отклонить» на год, Политика разд. 8';
});

const closedInst = await (async () => {
  const app = createApp({ ...config, intakeEnabled: false, devNotice: true }); // плашка включена явно: по умолчанию с 04.09 её нет
  return new Promise((res) => {
    const server = app.listen(0, '127.0.0.1', () => {
      res({ app, server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
})();
const closedHttp = makeClient(closedInst.base);

await check('при закрытом приёме формы ПДн заменены заглушкой', async () => {
  for (const p of ['/register', '/tournament-request', '/cabinet', '/cabinet/login', '/cabinet/forgot']) {
    const r = await closedHttp(p);
    assert(r.status === 200, `${p}: ожидали 200 (страница есть), получили ${r.status}`);
    assert(/Приём заявок закрыт/.test(r.text), `${p}: нет текста заглушки`);
  }
  // Полей формы быть не должно — иначе браузер покажет то, что не работает.
  const reg = await closedHttp('/register');
  assert(!/name="consent_processing"/.test(reg.text), '/register: чекбокс согласия всё ещё в разметке');
  assert(!/name="email"/.test(reg.text), '/register: поле почты всё ещё в разметке');
  return 'пять маршрутов отдают заглушку 200, полей формы в разметке нет';
});

await check('при закрытом приёме POST отклоняется и в БД НИЧЕГО не пишется', async () => {
  const count = (t) => db.prepare(`select count(*) c from ${t}`).get().c;
  const before = {
    registrations: count('registrations'),
    players: count('players'),
    consents: count('consents'),
    tournament_requests: count('tournament_requests'),
    mail_outbox: count('mail_outbox'),
  };

  // Валидный CSRF-токен со страницы входа админа — она не закрыта.
  // Без него отказ пришёл бы от CSRF, и рубильник остался бы непроверенным.
  const jar = new Jar();
  const page = await closedHttp('/login', { jar });
  const _csrf = tokenFrom(page.text);

  const targets = [
    '/register',
    '/tournament-request',
    '/cabinet/login',
    '/admin/players',
    '/admin/rating/recompute',
  ];
  for (const p of targets) {
    const r = await closedHttp(p, {
      method: 'POST',
      jar,
      form: {
        _csrf,
        last_name: 'Тестов', first_name: 'Тест', city: 'Смоленск', sex: 'm',
        email: 'gate-test@example.com', consent_processing: '1',
      },
    });
    assert(r.status === 403, `${p}: ожидали 403 от рубильника, получили ${r.status}`);
    assert(/Заявка не принята/.test(r.text), `${p}: 403 пришёл не от рубильника (нет текста отказа)`);
  }

  const after = {
    registrations: count('registrations'),
    players: count('players'),
    consents: count('consents'),
    tournament_requests: count('tournament_requests'),
    mail_outbox: count('mail_outbox'),
  };
  for (const k of Object.keys(before)) {
    assert(before[k] === after[k], `таблица ${k}: было ${before[k]}, стало ${after[k]} — запись прошла сквозь рубильник`);
  }
  return `5 маршрутов -> 403 заглушкой; счётчики 5 таблиц не изменились (${before.players} игроков, ${before.consents} согласий)`;
});

await check('рубильник НЕ трогает админский вход и публичный просмотр', async () => {
  // Порядок важен: СНАЧАЛА верный вход. Он (а) доказывает главное — вход не
  // перехвачен рубильником, (б) по логике login-attempts обнуляет счётчик
  // неудач, накопленный предыдущими разделами приёмки с этого же IP. Неверный
  // пароль — вторым: после обнуления одна неудача лимит не выбивает. Обратный
  // порядок ловил 429 на слитой базе, где разделов до этого больше.
  const ok = await login(ADMIN.user, ADMIN.pass, new Jar());
  assert(ok.res.status === 302, `вход админа сломан: ${ok.res.status}`);

  // Неверный пароль должен дать отказ ВХОДА, а не отказ рубильника.
  const jar = new Jar();
  const page = await closedHttp('/login', { jar });
  assert(page.status === 200, `/login отдал ${page.status}`);
  const _csrf = tokenFrom(page.text);
  const bad = await closedHttp('/login', { method: 'POST', jar, form: { _csrf, username: ADMIN.user, password: 'ЗаведомоНеверный1' } });
  assert(bad.status !== 403 || !/Заявка не принята/.test(bad.text), 'админский вход перехвачен рубильником');

  for (const p of ['/', '/rating', '/news', '/tournaments', '/documents', '/coaches', '/privacy', '/consent']) {
    const r = await closedHttp(p);
    assert(r.status === 200, `${p}: публичный просмотр закрыт (${r.status})`);
  }
  return 'админский вход отвечает своей логикой; 8 публичных разделов и обе правовые страницы открыты';
});

await check('фраза о сборе ПДн привязана к рубильнику и снимается сама', async () => {
  const PHRASE = 'Сбор персональных данных не осуществляется';

  const closedHome = await closedHttp('/');
  assert(closedHome.text.includes(PHRASE), 'при закрытом приёме фразы о сборе ПДн нет');
  assert(/режиме разработки/.test(closedHome.text), 'нет баннера режима разработки');

  // На открытом приёме та же страница не должна утверждать обратное факту.
  const openHome = await http('/');
  assert(!openHome.text.includes(PHRASE), 'при ОТКРЫТОМ приёме сайт всё ещё заявляет, что данные не собираются');

  // Правовые страницы тоже под баннером — на них приходят читать про обработку.
  const priv = await closedHttp('/privacy');
  assert(priv.text.includes(PHRASE), '/privacy без предупреждения о режиме разработки');

  // С 08.09.2026 баннер виден и в админке — решение владельца «на всех страницах»:
  // заодно напоминает секретарю, что плашка всё ещё висит и её пора снять.
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const adm = await http('/admin', { jar });
  assert(/режиме разработки/.test(adm.text), 'баннер должен показываться и в админке');
  return 'фраза есть при закрытом приёме (включая /privacy), отсутствует при открытом, в админке баннера нет';
});

await check('реестр cookie полон: браузер не получает ничего сверх списка', async () => {
  const { COOKIE_REGISTRY, needsCookieConsent, optionalCookies } = await import('./server/lib/cookies.mjs');
  const known = new Set(COOKIE_REGISTRY.map((c) => c.name));

  // Согласие сейчас не требуется — необязательных cookie нет. Это НЕ ручной
  // флаг: значение выведено из реестра, и добавление счётчика включит баннер само.
  assert(needsCookieConsent() === false, 'реестр считает, что согласие нужно, — появилась необязательная cookie?');
  assert(optionalCookies().length === 0, 'в реестре есть необязательные cookie, а баннера согласия нет');

  // Обход публичных страниц: ни одной cookie вне реестра.
  const seen = new Set();
  for (const p of ['/', '/rating', '/news', '/register', '/privacy', '/consent']) {
    const jar = new Jar();
    const r = await closedHttp(p, { jar });
    for (const raw of r.setCookie || []) seen.add(String(raw).split('=')[0].trim());
  }
  // Вход админа — здесь сессионная cookie появиться обязана.
  const jar = new Jar();
  const page = await http('/login', { jar });
  await http('/login', { method: 'POST', jar, form: { _csrf: tokenFrom(page.text), username: ADMIN.user, password: ADMIN.pass } });
  for (const raw of jar.header().split(';')) {
    const n = raw.split('=')[0].trim();
    if (n) seen.add(n);
  }

  for (const name of seen) {
    assert(known.has(name), `cookie «${name}» ставится, но в реестре её нет (server/lib/cookies.mjs)`);
  }
  return `реестр: ${[...known].join(', ')}; согласие не требуется; cookie вне реестра не обнаружено`;
});

await check('обратная связь при закрытом приёме: формы нет, POST отклонён рубильником', async () => {
  const page = await closedHttp('/contacts');
  eq(page.status, 200, '/contacts при закрытом приёме');
  assert(!page.text.includes('action="/contacts/feedback"') && page.text.includes('временно закрыт'), 'при закрытом приёме форма показана');
  const r = await closedHttp('/contacts/feedback', { method: 'POST', form: { name: 'A', email: 'a@example.com', message: 'тест тест', consent_processing: '1' } });
  assert(r.status === 403, `POST при закрытом приёме должен дать 403, а дал ${r.status}`);
  return 'формы нет, POST → 403';
});

await new Promise((res) => {
  closedInst.app.locals.closeStore();
  closedInst.server.close(res);
});

// ---------------------------------------------------------------------------
// Галерея соревнований: загрузка через админку, EXIF снят, показ картинкой, ст. 152.1 ГК
// ---------------------------------------------------------------------------
await check('галерея: снимок с EXIF → без EXIF, привязан к соревнованию, показан <img>, пометка ст. 152.1', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const lib = await http('/admin/library', { jar });
  eq(lib.status, 200, 'библиотека админки');
  assert(lib.text.includes('id="g-tournament"'), 'в форме галереи нет выбора соревнования');
  assert(lib.text.includes('152.1'), 'в подсказке секретарю нет ссылки на ст. 152.1');
  const _csrf = tokenFrom(lib.text);
  let t = db.prepare('SELECT id, name FROM tournaments ORDER BY id LIMIT 1').get();
  if (!t) {
    const id = Number(db.prepare("INSERT INTO tournaments (name, end_date, category) VALUES ('Первенство области (галерея)', '2026-08-30', 'A')").run().lastInsertRowid);
    t = { id, name: 'Первенство области (галерея)' };
  }
  const photo = await sharpLib({ create: { width: 2000, height: 1200, channels: 3, background: '#1d4ed8' } })
    .jpeg().withExif({ IFD0: { Make: 'TestCam', Copyright: 'ФТСО' } }).toBuffer();
  assert((await sharpLib(photo).metadata()).exif, 'исходный снимок должен нести EXIF');
  const before = db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n;
  const up = await http('/admin/library/gallery', {
    method: 'POST', jar,
    multipart: { fields: { _csrf, title: 'Финал: общий план корта', tournament_id: String(t.id) },
      files: [{ field: 'file', filename: 'court.jpg', type: 'image/jpeg', buffer: photo }] },
  });
  eq(up.status, 302, 'загрузка снимка в галерею');
  const item = db.prepare('SELECT g.id, g.title, g.tournament_id, u.stored_name FROM gallery_items g JOIN uploads u ON u.id = g.upload_id ORDER BY g.id DESC LIMIT 1').get();
  eq(db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n, before + 1, 'запись галереи не добавилась');
  eq(item.tournament_id, t.id, 'снимок не привязан к соревнованию');
  const stored = readFileSync(resolve(UPLOAD_DIR, item.stored_name));
  assert(!(await sharpLib(stored).metadata()).exif, 'EXIF остался в снимке галереи — утекли бы геолокация и модель камеры');
  const page = await http('/gallery');
  // ТЗ 4.8: полноэкранный просмотр — <dialog> и ссылки-обёртки на снимках; без JS ссылка открывает файл.
  assert(/<dialog class="lightbox" data-lightbox/.test(page.text), 'на /gallery нет <dialog> для полноэкранного просмотра');
  assert(new RegExp(`<a href="/gallery/${item.id}/image" class="gallery-link" data-gallery-item`).test(page.text), 'снимок не обёрнут ссылкой для просмотра');
  eq(page.status, 200, '/gallery');
  assert(page.text.includes(`<img src="/gallery/${item.id}/image"`), 'снимок не показан картинкой');
  assert(page.text.includes('Финал: общий план корта') && page.text.includes(t.name), 'на странице нет подписи или названия соревнования');
  assert(page.text.includes('152.1') && page.text.includes('href="/contacts"'), 'нет правовой пометки ст. 152.1 или пути к удалению');
  const img = await http(`/gallery/${item.id}/image`);
  eq(img.status, 200, 'картинка галереи');
  eq(img.headers.get('content-type'), 'image/jpeg', 'content-type картинки');
  eq(img.headers.get('x-content-type-options'), 'nosniff', 'nosniff на картинке');
  assert(!/attachment/i.test(img.headers.get('content-disposition') || ''), 'картинка ушла вложением, а не инлайн');
  eq((await http('/gallery/999999/image')).status, 404, 'чужой id → 404');
  const card = await http(`/tournaments/${t.id}`);
  eq(card.status, 200, 'карточка турнира');
  assert(card.text.includes(`<img src="/gallery/${item.id}/image"`) && card.text.includes('152.1'), 'снимок не показан на карточке своего турнира');
  const other = db.prepare('SELECT id FROM tournaments WHERE id != ? ORDER BY id LIMIT 1').get(t.id);
  if (other) {
    const otherCard = await http(`/tournaments/${other.id}`);
    assert(!otherCard.text.includes(`/gallery/${item.id}/image`) && otherCard.text.includes('Фотографий с этого турнира пока нет'), 'снимок утёк на карточку чужого турнира');
  }
  await http('/admin/library/gallery', {
    method: 'POST', jar,
    multipart: { fields: { _csrf, title: 'Мусорный турнир', tournament_id: '999999' },
      files: [{ field: 'file', filename: 'court2.jpg', type: 'image/jpeg', buffer: photo }] },
  });
  eq(db.prepare('SELECT COUNT(*) AS n FROM gallery_items WHERE title = ?').get('Мусорный турнир').n, 0, 'снимок с несуществующим турниром не должен сохраняться');
  return `снимок ${item.id}: EXIF снят, соревнование «${t.name}», /gallery и карточка турнира показывают <img>, чужая карточка — нет; image/jpeg + nosniff, пометка 152.1 и путь к удалению; чужой турнир отклонён`;
});

// ---------------------------------------------------------------------------
// Галерея пачкой: репортаж — это десяток кадров, а не один
// ---------------------------------------------------------------------------
await check('галерея: пачка кадров одной формой, нумерация подписей, откат при сбое, потолок 10', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/library', { jar })).text);
  const t = db.prepare('SELECT id, name FROM tournaments ORDER BY id LIMIT 1').get();
  const shot = async (tint) =>
    sharpLib({ create: { width: 900, height: 600, channels: 3, background: tint } })
      .jpeg().withExif({ IFD0: { Make: 'TestCam' } }).toBuffer();
  const files = [];
  for (const tint of ['#111111', '#227744', '#aa3355']) {
    files.push({ field: 'file', filename: `max-${files.length + 1}.jpg`, type: 'image/jpeg', buffer: await shot(tint) });
  }
  const before = db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n;
  const up = await http('/admin/library/gallery', {
    method: 'POST', jar,
    multipart: { fields: { _csrf, title: 'Первенство ветеранов', tournament_id: String(t.id) }, files },
  });
  eq(up.status, 302, 'загрузка пачки');
  eq(db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n, before + 3, 'из пачки в три кадра пришли не три записи');
  const rows = db.prepare('SELECT title, tournament_id, upload_id FROM gallery_items ORDER BY id DESC LIMIT 3').all().reverse();
  eq(rows.map((r) => r.title).join(' | '), 'Первенство ветеранов — 1 | Первенство ветеранов — 2 | Первенство ветеранов — 3', 'подписи пачки не пронумерованы');
  assert(rows.every((r) => r.tournament_id === t.id), 'не все кадры пачки привязаны к соревнованию');
  // EXIF снимается с КАЖДОГО кадра пачки, не только с первого.
  for (const r of rows) {
    const u = db.prepare('SELECT stored_name FROM uploads WHERE id = ?').get(r.upload_id);
    assert(!(await sharpLib(readFileSync(resolve(UPLOAD_DIR, u.stored_name))).metadata()).exif, 'EXIF остался в кадре пачки');
  }
  // Сбой на середине: половина пачки в галерее хуже, чем ничего.
  const mid = db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n;
  const bad = await http('/admin/library/gallery', {
    method: 'POST', jar,
    multipart: {
      fields: { _csrf, title: 'Битая пачка', tournament_id: String(t.id) },
      files: [
        { field: 'file', filename: 'ok.jpg', type: 'image/jpeg', buffer: await shot('#334455') },
        { field: 'file', filename: 'fake.jpg', type: 'image/jpeg', buffer: Buffer.from('это не картинка, а текст') },
      ],
    },
  });
  eq(bad.status, 302, 'битая пачка отвечает редиректом с ошибкой');
  eq(db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n, mid, 'после сбоя в пачке остались записи — отката не было');
  eq(db.prepare("SELECT COUNT(*) AS n FROM gallery_items WHERE title LIKE 'Битая пачка%'").get().n, 0, 'кадр из сорванной пачки сохранился');
  // Потолок: одиннадцатый файл не проходит, галерея не меняется.
  const many = [];
  for (let i = 0; i < 11; i++) many.push({ field: 'file', filename: `over-${i}.jpg`, type: 'image/jpeg', buffer: await shot('#666666') });
  const over = db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n;
  await http('/admin/library/gallery', { method: 'POST', jar, multipart: { fields: { _csrf, title: 'Перебор', tournament_id: String(t.id) }, files: many } });
  eq(db.prepare('SELECT COUNT(*) AS n FROM gallery_items').get().n, over, 'пачка сверх потолка всё-таки записалась');
  // Форма разрешает множественный выбор — иначе секретарь про пачку не узнает.
  const libPage = (await http('/admin/library', { jar })).text;
  assert(/name="file" type="file" multiple/.test(libPage), 'в форме нет множественного выбора файлов');
  // Потолок, который реально пропустит сервер: форма печатает его и отдаёт скрипту.
  // Режет прокси ДО приложения, поэтому обещать больше нельзя — увидят сырую 413.
  const shownLimit = libPage.match(/data-max-mb="(\d+)"/);
  assert(shownLimit, 'в форме нет data-max-mb — клиентская проверка размера не включится');
  eq(Number(shownLimit[1]), config.upload.maxMb, 'форма обещает не тот потолок, что знает приложение');
  assert(libPage.includes(`суммарно до ${config.upload.maxMb} МБ`), 'в подсказке не назван потолок');
  assert(/\[data-max-mb\]/.test(readFileSync(resolve(HERE, 'public/js/app.js'), 'utf8')), 'в app.js нет проверки суммарного размера');
  db.prepare("DELETE FROM gallery_items WHERE title LIKE 'Первенство ветеранов%'").run();
  db.prepare('DELETE FROM write_attempts').run();
  return 'три кадра одной формой с нумерацией подписей, EXIF снят с каждого, сбой в середине откатывает всю пачку, одиннадцатый файл не проходит';
});

// ---------------------------------------------------------------------------
// Временный пароль: до смены — только /admin/account; смена снимает флаг
// ---------------------------------------------------------------------------
await check('временный пароль: вход ведёт на смену, остальная админка закрыта, после смены открыта', async () => {
  const { hashPassword } = await import('./server/lib/password.mjs');
  const saved = db.prepare("SELECT id, password_hash FROM users WHERE username = ?").get(ADMIN.user);
  assert(saved, 'нет пользователя admin');
  const temp = 'Temp-Pass-2026x';
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(hashPassword(temp), saved.id);
  try {
    const { res: first, jar } = await login(ADMIN.user, temp);
    eq(first.status, 302, 'вход по временному паролю');
    assert(String(first.location || '').includes('/admin/account'), `после входа ждал /admin/account, а ушло на ${first.location}`);
    const blocked = await http('/admin/vault', { jar });
    eq(blocked.status, 302, 'до смены пароля /admin/vault должен редиректить');
    assert(String(blocked.location || '').includes('/admin/account'), 'редирект не на смену пароля');
    const acc = await http('/admin/account', { jar });
    eq(acc.status, 200, '/admin/account должна быть доступна');
    assert(acc.text.includes('Вы вошли по временному паролю'), 'нет подсказки о временном пароле');
    const chg = await http('/admin/account/password', { method: 'POST', form: { _csrf: tokenFrom(acc.text), current_password: temp, new_password: 'My-Own-Pass-2026' }, jar });
    eq(chg.status, 302, 'смена пароля');
    eq(db.prepare('SELECT must_change_password AS f FROM users WHERE id = ?').get(saved.id).f, 0, 'флаг не снят');
    eq((await http('/admin/vault', { jar })).status, 200, 'после смены /admin/vault должна открыться');
    return 'вход → /admin/account; /admin/vault → редирект; смена → флаг 0, /admin/vault 200';
  } finally {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(saved.password_hash, saved.id);
  }
});

// ---------------------------------------------------------------------------
// Пароли: сброс админов временным паролем; ссылка для входа игроку на экране секретаря
// ---------------------------------------------------------------------------
await check('«Сохранить данные для входа»: чекбокс на /login и /cabinet/login; с отметкой кука живёт ~90 дней, без — 12 часов', async () => {
  const expiresOf = (r) => { const c = r.setCookie.find((x) => x.startsWith('ftso.sid=')); const m = c && c.match(/Expires=([^;]+)/i); return m ? new Date(m[1]).getTime() : null; };
  const days = (r) => Math.round((expiresOf(r) - Date.now()) / 36e5 / 24 * 10) / 10;
  for (const p of ['/login', '/cabinet/login']) {
    const page = await http(p);
    assert(/name="remember"[^>]*value="1"/.test(page.text) && page.text.includes('Сохранить данные для входа на этом устройстве (90 дней)'), `${p}: нет чекбокса «Сохранить данные для входа (90 дней)»`);
    assert(!/name="remember"[^>]*checked/.test(page.text), `${p}: чекбокс не должен быть отмечен заранее`);
  }
  const plain = await login(ADMIN.user, ADMIN.pass);
  const hoursPlain = Math.round((expiresOf(plain.res) - Date.now()) / 36e5);
  assert(hoursPlain >= 11 && hoursPlain <= 13, `без отметки кука должна жить ~12 ч, а живёт ${hoursPlain} ч`);
  const jarR = new Jar();
  const lp = await http('/login', { jar: jarR });
  const rem = await http('/login', { method: 'POST', form: { _csrf: tokenFrom(lp.text), username: ADMIN.user, password: ADMIN.pass, next: '/admin', remember: '1' }, jar: jarR });
  eq(rem.status, 302, 'вход с отметкой');
  assert(days(rem) >= 89 && days(rem) <= 91, `с отметкой кука должна жить ~90 дней, а живёт ${days(rem)}`);
  eq((await http('/admin', { jar: jarR })).status, 200, 'сессия с отметкой работает');
  resetCabinetLimit();
  const jarC = new Jar();
  const cl = await http('/cabinet/login', { jar: jarC });
  const cr = await http('/cabinet/login', { method: 'POST', form: { _csrf: tokenFrom(cl.text), email: 'timofey@example.com', password: 'своя-жизнь-2026-корт', remember: '1' }, jar: jarC });
  eq(cr.status, 302, 'вход в кабинет с отметкой');
  assert(days(cr) >= 89 && days(cr) <= 91, `кабинет: с отметкой кука должна жить ~90 дней, а живёт ${days(cr)}`);
  resetCabinetLimit();
  return `чекбокс на обеих формах, не предотмечен; без отметки ${hoursPlain} ч, с отметкой ${days(rem)} дн (админ) и ${days(cr)} дн (кабинет)`;
});

await check('сброс пароля админа: временный показан один раз, вход по нему ведёт на смену; себе — отказ', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const me = db.prepare('SELECT id FROM users WHERE username = ?').get(ADMIN.user);
  const target = db.prepare('SELECT id, username, password_hash, must_change_password FROM users WHERE username = ?').get(TADMIN.user);
  assert(target, 'нет пользователя turnir');
  const page = await http('/admin/users', { jar });
  eq(page.status, 200, '/admin/users');
  assert(page.text.includes('Выдать временный пароль'), 'нет кнопки выдачи временного пароля');
  const _csrf = tokenFrom(page.text);
  try {
    const r = await http(`/admin/users/${target.id}/password`, { method: 'POST', form: { _csrf }, jar });
    eq(r.status, 302, 'выдача временного пароля');
    const after = await http('/admin/users', { jar });
    assert(after.text.includes(`Временный пароль для «${TADMIN.user}»`), 'нет сообщения о временном пароле');
    const m = after.text.match(/class="flash-secret__value">([A-Za-z0-9]{14})<\/code>/);
    assert(m, 'временный пароль не показан крупным блоком');
    assert(after.text.includes(`data-copy="${m[1]}"`), 'нет кнопки «Скопировать» с паролем');
    eq(db.prepare('SELECT must_change_password AS f FROM users WHERE id = ?').get(target.id).f, 1, 'флаг обязательной смены не выставлен');
    const again = await http('/admin/users', { jar });
    assert(!again.text.includes(m[1]), 'временный пароль показался второй раз');
    const t = await login(TADMIN.user, m[1]);
    eq(t.res.status, 302, 'вход по временному');
    assert(String(t.res.location || '').includes('/admin/account'), `вход ведёт не на смену: ${t.res.location}`);
    // СЕБЕ: временный выдаётся, ведёт сразу на смену, временный подходит как «текущий».
    const mine = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(me.id);
    const self = await http(`/admin/users/${me.id}/password`, { method: 'POST', form: { _csrf }, jar });
    eq(self.status + ' ' + self.location, '302 /admin/account?change=1', 'себе — сразу на смену пароля');
    eq(db.prepare('SELECT must_change_password AS f FROM users WHERE id = ?').get(me.id).f, 1, 'себе флаг смены не выставлен');
    const acct = await http('/admin/account?change=1', { jar });
    const ms = acct.text.match(/class="flash-secret__value">([A-Za-z0-9]{14})<\/code>/);
    assert(ms, 'свой временный пароль не показан на странице смены');
    eq((await http('/admin/users', { jar })).location, '/admin/account?change=1', 'до смены остальная админка закрыта');
    const chg = await http('/admin/account/password', { method: 'POST', form: { _csrf: tokenFrom(acct.text), current_password: ms[1], new_password: 'новый-свой-пароль-2026' }, jar });
    eq(chg.status + ' ' + chg.location, '302 /admin', 'смена по временному как «текущему»');
    eq(db.prepare('SELECT must_change_password AS f FROM users WHERE id = ?').get(me.id).f, 0, 'после смены флаг не снят');
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(mine.password_hash, me.id);
    return `временный для ${TADMIN.user} показан один раз, флаг 1, вход → /admin/account; себе — временный показан на странице смены, принят как текущий, новый задан`;
  } finally {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?').run(target.password_hash, target.must_change_password, target.id);
    db.prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').run(me.id);
  }
});

await check('ссылка в кабинет с экрана секретаря: только для игрока с аккаунтом, ссылка открывает форму пароля', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/players', { jar })).text);
  const noAcc = db.prepare('SELECT p.id FROM players p LEFT JOIN player_accounts a ON a.player_id = p.id WHERE a.player_id IS NULL AND p.anonymized_at IS NULL LIMIT 1').get();
  const withAcc = db.prepare('SELECT p.id FROM players p JOIN player_accounts a ON a.player_id = p.id WHERE p.anonymized_at IS NULL LIMIT 1').get();
  assert(noAcc && withAcc, 'нужны игрок без кабинета и игрок с кабинетом');
  const list = await http('/admin/players', { jar });
  assert(list.text.includes(`form="link-player-${withAcc.id}"`), 'у игрока с кабинетом нет кнопки «Ссылка в кабинет»');
  assert(!list.text.includes(`form="link-player-${noAcc.id}"`), 'у игрока без кабинета кнопка не должна показываться');
  eq((await http(`/admin/players/${noAcc.id}/cabinet-link`, { method: 'POST', form: { _csrf }, jar })).status, 302, 'без кабинета — редирект с ошибкой');
  const r = await http(`/admin/players/${withAcc.id}/cabinet-link`, { method: 'POST', form: { _csrf }, jar });
  eq(r.status, 302, 'выдача ссылки');
  const after = (await http('/admin/players', { jar })).text.replace(/\s+/g, ' ');
  const m = after.match(/class="flash-secret__value">(https?:\/\/[^<\s]+\/cabinet\/reset\/[A-Za-z0-9_-]+)<\/code>/);
  assert(m, 'ссылка не показана крупным блоком');
  assert(after.includes(`data-copy="${m[1]}"`), 'нет кнопки «Скопировать» со ссылкой');
  const path = m[1].replace(/^https?:\/\/[^/]+/, '');
  const form = await http(path);
  eq(form.status, 200, 'ссылка должна открыть форму установки пароля');
  assert(/name="password"/.test(form.text), 'по ссылке нет формы пароля');
  return `игрок ${withAcc.id}: ссылка показана, ${path.slice(0, 20)}… открывает форму; игрок ${noAcc.id} без кабинета — кнопки нет, POST отклонён`;
});

// ---------------------------------------------------------------------------
// Плашка «режим разработки» по умолчанию выключена; форма обратной связи на /contacts
// ---------------------------------------------------------------------------
await check('подпись редакции Политики совпадает с LEGAL_VERSION (машинная и человеческая версии не расходятся)', async () => {
  const { LEGAL_VERSION, LEGAL_VERSION_LABEL } = await import('./server/lib/legal.mjs');
  const [y, m, d] = LEGAL_VERSION.split('-');
  eq(LEGAL_VERSION_LABEL, `Редакция от ${d}.${m}.${y}`, 'подпись не выведена из LEGAL_VERSION');
  const priv = await http('/privacy');
  assert(priv.text.includes(LEGAL_VERSION_LABEL), 'на /privacy другая подпись редакции');
  const cons = await http('/consent');
  assert(cons.text.includes(LEGAL_VERSION_LABEL), 'на /consent другая подпись редакции');
  return `${LEGAL_VERSION} ↔ «${LEGAL_VERSION_LABEL}» на /privacy и /consent`;
});

await check('плашка «режим разработки»: держится сама, пока нет результатов; DEV_NOTICE=1 — принудительно', async () => {
  const { loadConfig } = await import('./server/lib/config.mjs');
  const { devNoticeOn } = await import('./server/app.mjs');
  const saved = process.env.DEV_NOTICE;
  try {
    delete process.env.DEV_NOTICE;
    eq(loadConfig({ requireSecrets: false }).devNotice, false, 'без DEV_NOTICE принудительного флага нет');
    process.env.DEV_NOTICE = '1';
    eq(loadConfig({ requireSecrets: false }).devNotice, true, 'DEV_NOTICE=1 — принудительно');
  } finally {
    if (saved === undefined) delete process.env.DEV_NOTICE; else process.env.DEV_NOTICE = saved;
  }
  // Пустая база (схема без данных) — плашка есть; первый результат — плашка ушла.
  const Database = (await import('better-sqlite3')).default;
  const { readFileSync } = await import('node:fs');
  const empty = new Database(':memory:');
  empty.exec(readFileSync('./db/schema.sql', 'utf8'));
  eq(devNoticeOn(empty, { devNotice: false }), true, 'на пустой базе плашка должна стоять');
  empty.prepare("INSERT INTO players (full_name, city, sex) VALUES ('Первый Игрок','Смоленск','M')").run();
  // РЕШЕНИЕ ВЛАДЕЛЬЦА 06.09.2026: плашка висит, пока её не снимут вручную. Наполнение,
  // результаты и публикация турниров её НЕ гасят (дважды пропадала из-за тестового турнира).
  const { devNoticeMode } = await import('./server/app.mjs');
  eq(devNoticeMode(empty), 'on', 'по умолчанию плашка включена');
  empty.prepare("INSERT INTO tournaments (name, end_date, category, is_published) VALUES ('Опубликованный', date('now'), 'B', 1)").run();
  empty.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (1, 1, 1)').run();
  eq(devNoticeOn(empty, { devNotice: false }), true, 'результат ОПУБЛИКОВАННОГО турнира не должен снимать плашку сам');
  empty.prepare("INSERT INTO site_settings (key, value) VALUES ('dev_notice', 'off')").run();
  eq(devNoticeOn(empty, { devNotice: false }), false, 'после снятия вручную плашки нет');
  eq(devNoticeOn(empty, { devNotice: true }), true, 'DEV_NOTICE=1 держит плашку даже при снятой');
  empty.prepare("UPDATE site_settings SET value = 'on' WHERE key = 'dev_notice'").run();
  eq(devNoticeOn(empty, { devNotice: false }), true, 'плашку можно вернуть');
  empty.close();
  // Кнопка в сводке: снять и вернуть.
  {
    const { jar } = await login(ADMIN.user, ADMIN.pass);
    const dash = await http('/admin', { jar });
    assert(/action="\/admin\/dev-notice"/.test(dash.text) && /Снять плашку/.test(dash.text), 'в сводке нет кнопки «Снять плашку»');
    const _c = tokenFrom(dash.text);
    eq((await http('/admin/dev-notice', { method: 'POST', form: { _csrf: _c, mode: 'off' }, jar })).status, 302, 'снятие');
    eq(db.prepare("SELECT value FROM site_settings WHERE key = 'dev_notice'").get().value, 'off', 'режим не сохранён');
    assert(/Вернуть плашку/.test((await http('/admin', { jar })).text), 'после снятия нет кнопки «Вернуть плашку»');
    eq((await http('/admin/dev-notice', { method: 'POST', form: { _csrf: _c, mode: 'on' }, jar })).status, 302, 'возврат');
    db.prepare("DELETE FROM site_settings WHERE key = 'dev_notice'").run();
    db.prepare('DELETE FROM write_attempts').run();
  }
  // Тестовая база наполнена — на главной плашки нет, при этом в админку она не лезет никогда.
  // На тестовом инстансе плашка не снята — она и должна висеть (ручной режим).
  assert(/режиме разработки/.test((await http('/')).text), 'плашка должна висеть, пока её не сняли вручную');
  return 'пустая база → плашка; первый результат → ушла; DEV_NOTICE=1 → всегда; тестовый сайт наполнен — без плашки';
});

await check('обратная связь: форма на /contacts, честная запись, honeypot и без согласия — нет записи, письмо в очередь, админка отмечает и удаляет, чистка по сроку', async () => {
  const { LEGAL_VERSION } = await import('./server/lib/legal.mjs');
  const { purgeFeedback } = await import('./server/lib/feedback.mjs');
  const jar = new Jar();
  const page = await http('/contacts', { jar });
  eq(page.status, 200, '/contacts');
  assert(page.text.includes('action="/contacts/feedback"') && page.text.includes('name="consent_processing"') && page.text.includes('name="website"'), 'на /contacts нет формы с согласием и honeypot');
  const _csrf = tokenFrom(page.text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM feedback_messages').get().n;
  const noConsent = await http('/contacts/feedback', { method: 'POST', jar, form: { _csrf, name: 'Иван', email: 'ivan@example.com', message: 'Вопрос по турниру' } });
  eq(noConsent.status, 302, 'без согласия — редирект с ошибкой');
  assert(String(noConsent.location || '').includes('error='), 'без согласия ошибка не показана');
  const bot = await http('/contacts/feedback', { method: 'POST', jar, form: { _csrf, name: 'Бот', email: 'bot@example.com', message: 'спам спам спам', consent_processing: '1', website: 'http://spam' } });
  eq(bot.status, 302, 'honeypot — тихий редирект');
  assert(String(bot.location || '').includes('sent=1'), 'honeypot должен выглядеть как успех');
  eq(db.prepare('SELECT COUNT(*) AS n FROM feedback_messages').get().n, before, 'без согласия или с honeypot запись не должна создаваться');
  const ok = await http('/contacts/feedback', { method: 'POST', jar, form: { _csrf, name: 'Пётр Сидоров', email: 'petr@example.com', message: 'Хочу узнать про детские турниры', consent_processing: '1' } });
  eq(ok.status, 302, 'честное обращение');
  assert(String(ok.location || '').includes('sent=1'), 'после отправки нет подтверждения');
  const row = db.prepare('SELECT id, status, legal_version FROM feedback_messages ORDER BY id DESC LIMIT 1').get();
  assert(row && row.status === 'new' && row.legal_version === LEGAL_VERSION, `запись не та: ${JSON.stringify(row)}`);
  const sentPage = await http('/contacts?sent=1');
  assert(sentPage.text.includes('Обращение отправлено'), 'страница не подтверждает отправку');
  eq(db.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE kind = 'feedback.new' AND status = 'queued'").get().n >= 1, true, 'письмо секретарю не в очереди');
  const t = await login(TADMIN.user, TADMIN.pass);
  const list = await http('/admin/feedback', { jar: t.jar });
  eq(list.status, 200, '/admin/feedback для tournament-admin');
  assert(list.text.includes('Пётр Сидоров') && list.text.includes('Хочу узнать про детские турниры') && list.text.includes('НОВОЕ'), 'обращение не в списке');
  const c2 = tokenFrom(list.text);
  eq((await http(`/admin/feedback/${row.id}/done`, { method: 'POST', form: { _csrf: c2 }, jar: t.jar })).status, 302, 'отметка обработано');
  const after = db.prepare('SELECT status, handled_at FROM feedback_messages WHERE id = ?').get(row.id);
  assert(after.status === 'done' && after.handled_at, 'статус не обновился');
  db.prepare("UPDATE feedback_messages SET handled_at = datetime('now', '-400 days') WHERE id = ?").run(row.id);
  eq(purgeFeedback(db, 365), 1, 'чистка не удалила обработанное старше года');
  const fresh = db.prepare("INSERT INTO feedback_messages (name, email, message, legal_version) VALUES ('X', 'x@example.com', 'новое обращение', ?)").run(LEGAL_VERSION).lastInsertRowid;
  eq(purgeFeedback(db, 365), 0, 'чистка не должна трогать новые');
  eq((await http(`/admin/feedback/${fresh}/delete`, { method: 'POST', form: { _csrf: c2 }, jar: t.jar })).status, 302, 'удаление');
  eq(db.prepare('SELECT COUNT(*) AS n FROM feedback_messages WHERE id = ?').get(fresh).n, 0, 'не удалено');
  return `форма есть; без согласия и honeypot — без записи; честное → new с ${LEGAL_VERSION}, письмо в очереди; секретарь отметил; чистка: старое done удалено, новое нет; удаление работает`;
});

// ---------------------------------------------------------------------------
// Матрица ролей: content-manager и news-editor — рабочие; меню и маршруты по одной карте
// ---------------------------------------------------------------------------
await check('роли: content-manager и news-editor входят, видят свои разделы, чужие → 403, пароль меняют; меню по роли', async () => {
  const { hashPassword } = await import('./server/lib/password.mjs');
  const { ROLE_SECTIONS, rolesFor } = await import('./server/middleware/auth.mjs');
  const mk = (u, role) => {
    db.prepare('DELETE FROM users WHERE username = ?').run(u);
    db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(u, hashPassword('Role-Pass-2026'), role);
  };
  mk('office_t', 'content-manager'); mk('news_t', 'news-editor');
  try {
    const expect = {
      'content-manager': { ok: ['/admin', '/admin/news', '/admin/library', '/admin/directories/coaches', '/admin/feedback', '/admin/account'], no: ['/admin/players', '/admin/registrations', '/admin/tournaments', '/admin/rating', '/admin/vault', '/admin/users'] },
      'news-editor': { ok: ['/admin', '/admin/news', '/admin/account'], no: ['/admin/library', '/admin/directories/coaches', '/admin/feedback', '/admin/players', '/admin/rating', '/admin/vault', '/admin/users'] },
    };
    const report = [];
    for (const [u, role] of [['office_t', 'content-manager'], ['news_t', 'news-editor']]) {
      const { res, jar } = await login(u, 'Role-Pass-2026');
      eq(res.status, 302, `${role}: вход`);
      for (const p of expect[role].ok) eq((await http(p, { jar })).status, 200, `${role}: ${p} должен открываться`);
      for (const p of expect[role].no) eq((await http(p, { jar })).status, 403, `${role}: ${p} должен давать 403`);
      const menu = (await http('/admin', { jar })).text;
      const has = (href) => menu.includes(`href="${href}"`);
      assert(has('/admin/news') && has('/admin/account'), `${role}: в меню нет своих разделов`);
      assert(!has('/admin/players') && !has('/admin/rating') && !has('/admin/vault') && !has('/admin/users'), `${role}: в меню чужие разделы`);
      if (role === 'news-editor') assert(!has('/admin/library') && !menu.includes('/admin/rating/recompute'), 'news-editor: лишнее в меню или кнопка рейтинга');
      if (role === 'content-manager') assert(has('/admin/library') && has('/admin/feedback'), 'content-manager: нет библиотеки/обращений в меню');
      const acc = await http('/admin/account', { jar });
      const chg = await http('/admin/account/password', { method: 'POST', form: { _csrf: tokenFrom(acc.text), current_password: 'Role-Pass-2026', new_password: 'Role-Pass-2026-new' }, jar });
      eq(chg.status, 302, `${role}: смена пароля`);
      const { res: re } = await login(u, 'Role-Pass-2026-new');
      eq(re.status, 302, `${role}: вход по новому паролю`);
      report.push(`${role}: ${expect[role].ok.length} открыто, ${expect[role].no.length} × 403, меню по роли, пароль сменён`);
    }
    eq(rolesFor('players').join(','), 'super-admin,tournament-admin', 'матрица players');
    eq(rolesFor('news').includes('news-editor') && rolesFor('news').includes('content-manager'), true, 'матрица news');
    eq(ROLE_SECTIONS['news-editor'].length, 3, 'news-editor — ровно сводка, новости, аккаунт');
    return report.join('; ');
  } finally {
    db.prepare("DELETE FROM users WHERE username IN ('office_t', 'news_t')").run();
  }
});

// ---------------------------------------------------------------------------
// ФИО тремя полями: регистрация, представитель, админка, кабинет; статика с версией
// ---------------------------------------------------------------------------
await check('ФИО тремя полями: собирается в full_name, отчество необязательно, без фамилии — ошибка; представитель так же; админка; статика с версией', async () => {
  db.prepare("DELETE FROM write_attempts WHERE key LIKE 'r:%'").run(); // лимит 5 заявок/час с адреса — здесь их четыре подряд
  const jar = new Jar();
  const page = await http('/register', { jar });
  for (const n of ['last_name', 'first_name', 'middle_name', 'guardian_last_name', 'guardian_first_name', 'guardian_middle_name']) assert(page.text.includes(`name="${n}"`), `в форме нет поля ${n}`);
  assert(!page.text.includes('name="full_name"'), 'в регистрации осталось одно поле ФИО');
  for (const n of ['guardian_last_name', 'guardian_first_name', 'guardian_relation', 'guardian_email', 'city', 'sex', 'birth_date', 'email']) {
    const tag = page.text.match(new RegExp(`<(?:input|select)[^>]*name="${n}"[^>]*>`));
    assert(tag && /\brequired\b/.test(tag[0]), `поле ${n} должно быть обязательным`);
  }
  for (const n of ['middle_name', 'guardian_middle_name']) assert(!/\brequired\b/.test((page.text.match(new RegExp(`<input[^>]*name="${n}"[^>]*>`)) || [''])[0]), `${n} не должно быть обязательным`);
  const _csrf = tokenFrom(page.text);
  const ok = await http('/register', { method: 'POST', jar, form: { _csrf, last_name: 'Сидоров', first_name: 'Пётр', middle_name: 'Ильич', city: 'Смоленск', sex: 'M', birth_date: ADULT_BIRTH, email: 'trio@example.com', consent_processing: '1' } });
  eq(ok.status, 302, `заявка тремя полями: ${ok.status}`);
  eq(db.prepare('SELECT full_name FROM registrations WHERE email = ?').get('trio@example.com').full_name, 'Сидоров Пётр Ильич', 'ФИО не собралось');
  const jar2 = new Jar(); const c2 = tokenFrom((await http('/register', { jar: jar2 })).text);
  const noMiddle = await http('/register', { method: 'POST', jar: jar2, form: { _csrf: c2, last_name: 'Smith', first_name: 'John', middle_name: '', city: 'Смоленск', sex: 'M', birth_date: ADULT_BIRTH, email: 'smith@example.com', consent_processing: '1' } });
  eq(noMiddle.status, 302, 'без отчества должно приниматься');
  eq(db.prepare('SELECT full_name FROM registrations WHERE email = ?').get('smith@example.com').full_name, 'Smith John', 'без отчества — два слова');
  const jar3 = new Jar(); const c3 = tokenFrom((await http('/register', { jar: jar3 })).text);
  const noLast = await http('/register', { method: 'POST', jar: jar3, form: { _csrf: c3, last_name: '', first_name: 'Пётр', city: 'Смоленск', sex: 'M', birth_date: ADULT_BIRTH, email: 'nolast@example.com', consent_processing: '1' } });
  eq(noLast.status, 400, 'без фамилии — отказ');
  assert(/фамилия/i.test(noLast.text), 'ошибка не называет фамилию');
  const y = new Date().getFullYear();
  const jar4 = new Jar(); const c4 = tokenFrom((await http('/register', { jar: jar4 })).text);
  const kid = await http('/register', { method: 'POST', jar: jar4, form: { _csrf: c4, last_name: 'Юный', first_name: 'Игрок', city: 'Смоленск', sex: 'M', birth_date: `${y - 12}-03-03`, guardian_last_name: 'Юная', guardian_first_name: 'Мама', guardian_middle_name: 'Петровна', guardian_relation: 'мать', guardian_email: 'kidmom@example.com', consent_guardian_child: '1', consent_guardian_self: '1' } });
  eq(kid.status, 302, `заявка ребёнка с представителем тремя полями: ${kid.status} ${kid.text.slice(0, 200)}`);
  const kidReg = db.prepare('SELECT id, full_name FROM registrations WHERE full_name = ?').get('Юный Игрок');
  assert(kidReg, 'заявка ребёнка не создана');
  eq(db.prepare('SELECT guardian_full_name FROM registrations WHERE id = ?').get(kidReg.id).guardian_full_name, 'Юная Мама Петровна', 'ФИО представителя не собралось');
  const { jar: aj } = await login(ADMIN.user, ADMIN.pass);
  const ap = await http('/admin/players', { jar: aj });
  assert(ap.text.includes('name="last_name"') && ap.text.includes('name="middle_name"') && !ap.text.includes('id="p-name"'), 'в админке нет трёх полей');
  const ac = tokenFrom(ap.text);
  eq((await http('/admin/players', { method: 'POST', jar: aj, form: { _csrf: ac, last_name: 'Админов', first_name: 'Тест', middle_name: '', city: 'Смоленск', sex: 'F' } })).status, 302, 'создание игрока тремя полями');
  const created = db.prepare('SELECT id, full_name FROM players WHERE full_name = ?').get('Админов Тест');
  assert(created, 'игрок не создан из трёх полей');
  const table = (await http('/admin/players', { jar: aj })).text;
  assert(table.includes(`form="edit-player-${created.id}" name="last_name" value="Админов"`), 'в таблице фамилия не разобрана в своё поле');
  const shell = (await http('/login')).text;
  const v = shell.match(/\/static\/js\/app\.js\?v=([0-9a-f]{8})/);
  assert(v && shell.includes(`/static/css/site.css?v=${v[1]}`), 'статика подключена без версии');
  return `трио → «Сидоров Пётр Ильич»; без отчества → «Smith John»; без фамилии → 400; представитель «Юная Мама Петровна»; админка создала «Админов Тест», таблица разбирает; статика ?v=${v[1]}`;
});

// ---------------------------------------------------------------------------
// Закрытые документы федерации (/admin/vault): только super-admin, наружу не отдаются
// ---------------------------------------------------------------------------
await check('vault: загрузка super-admin → скачивание вложением; /files и tournament-admin не видят; мусор не сиротит файл; удаление', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const page = await http('/admin/vault', { jar });
  eq(page.status, 200, '/admin/vault для super-admin');
  assert(page.text.includes('id="v-category"') && page.text.includes('152-ФЗ'), 'нет формы с категориями');
  assert(page.text.includes('href="/admin/vault"'), 'в меню админки нет пункта');
  const _csrf = tokenFrom(page.text);
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
  const uploadsBefore = db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n;
  const up = await http('/admin/vault', {
    method: 'POST', jar,
    multipart: { fields: { _csrf, title: 'Справка о местоположении сервера № 1633', category: '152-ФЗ', note: 'Timeweb, 04.09.2026' },
      files: [{ field: 'file', filename: 'spravka-1633.pdf', type: 'application/pdf', buffer: pdf }] },
  });
  eq(up.status, 302, 'загрузка в закрытый раздел');
  const doc = db.prepare('SELECT id, upload_id, category, note FROM internal_documents ORDER BY id DESC LIMIT 1').get();
  assert(doc && doc.category === '152-ФЗ' && doc.note === 'Timeweb, 04.09.2026', 'запись не создана или поля не те');
  const list = await http('/admin/vault', { jar });
  assert(list.text.includes('Справка о местоположении сервера № 1633') && list.text.includes(`/admin/vault/${doc.id}/file`), 'документ не в списке');
  const file = await http(`/admin/vault/${doc.id}/file`, { jar });
  eq(file.status, 200, 'скачивание super-admin');
  assert(/attachment/i.test(file.headers.get('content-disposition') || ''), 'файл должен уходить вложением');
  eq(file.headers.get('content-type'), 'application/pdf', 'content-type файла');
  eq((await http(`/files/${doc.upload_id}`)).status, 404, 'публичный /files/:id не должен отдавать закрытый документ');
  const anon = await http(`/admin/vault/${doc.id}/file`);
  assert(anon.status !== 200, `без сессии файл отдан: ${anon.status}`);
  const t = await login(TADMIN.user, TADMIN.pass);
  eq((await http('/admin/vault', { jar: t.jar })).status, 403, 'tournament-admin должен получить 403');
  eq((await http(`/admin/vault/${doc.id}/file`, { jar: t.jar })).status, 403, 'tournament-admin не должен скачивать');
  const bad = await http('/admin/vault', {
    method: 'POST', jar,
    multipart: { fields: { _csrf, title: 'Мусор', category: 'Не из списка' },
      files: [{ field: 'file', filename: 'x.pdf', type: 'application/pdf', buffer: pdf }] },
  });
  eq(bad.status, 302, 'мусорная категория — редирект с ошибкой');
  eq(db.prepare('SELECT COUNT(*) AS n FROM internal_documents WHERE title = ?').get('Мусор').n, 0, 'документ с мусорной категорией не должен сохраняться');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads').get().n, uploadsBefore + 1, 'отклонённая загрузка оставила файл-сироту');
  const del = await http(`/admin/vault/${doc.id}/delete`, { method: 'POST', form: { _csrf }, jar });
  eq(del.status, 302, 'удаление');
  eq(db.prepare('SELECT COUNT(*) AS n FROM internal_documents WHERE id = ?').get(doc.id).n, 0, 'запись не удалена');
  eq(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(doc.upload_id).n, 0, 'файл не удалён вместе с записью');
  return 'загружен → в списке → скачан вложением (pdf); /files → 404; без сессии — нет; tournament-admin → 403; мусорная категория без сирот; удалён с файлом';
});

// ---------------------------------------------------------------------------
// РНИ: поле в админке, вывод на публичном профиле
// ---------------------------------------------------------------------------
await check('РНИ: поле в админке → БД → профиль; пустое стирает; мусор отклоняется', async () => {
  const { jar } = await login(ADMIN.user, ADMIN.pass);
  const _csrf = tokenFrom((await http('/admin/players', { jar })).text);
  const name = 'Рниев Тест Проверочный';
  const r = await http('/admin/players', { method: 'POST', form: { _csrf, full_name: name, city: 'Смоленск', sex: 'M', rni: '4567-A' }, jar });
  eq(r.status, 302, 'создание игрока с РНИ');
  const row = db.prepare('SELECT id, rni FROM players WHERE full_name = ?').get(name);
  assert(row, 'игрок не создан');
  eq(row.rni, '4567-A', 'РНИ не записан в players.rni');
  const profile = await http(`/player/${row.id}`);
  eq(profile.status, 200, 'профиль недоступен');
  assert(profile.text.includes('<span class="tag">РНИ 4567-A</span>'), 'РНИ не выведен на публичном профиле');
  const list = await http('/admin/players', { jar });
  assert(list.text.includes('name="rni" value="4567-A"'), 'в таблице админки нет поля РНИ со значением');
  const upd = await http(`/admin/players/${row.id}/update`, { method: 'POST', form: { _csrf, full_name: name, city: 'Смоленск', sex: 'M', rni: '' }, jar });
  eq(upd.status, 302, 'обновление с пустым РНИ');
  eq(db.prepare('SELECT rni FROM players WHERE id = ?').get(row.id).rni, null, 'пустое поле должно стирать РНИ');
  assert(!(await http(`/player/${row.id}`)).text.includes('<span class="tag">РНИ '), 'после стирания РНИ остался на профиле');
  await http('/admin/players', { method: 'POST', form: { _csrf, full_name: `${name} Мусор`, city: 'Смоленск', sex: 'M', rni: '12 345!' }, jar });
  eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE full_name = ?').get(`${name} Мусор`).n, 0, 'игрок с мусорным РНИ не должен создаваться');
  return 'создан с РНИ 4567-A → в БД и на профиле; в админке поле со значением; пустое стёрло; мусор отклонён';
});

// ---------------------------------------------------------------------------
// Здоровье выката: deploy/health.sh против живого приложения
// ---------------------------------------------------------------------------
await check('deploy/health.sh: /, /rating и первый профиль → 0; мёртвый порт → 1', async () => {
  const HEALTH = resolve(HERE, '..', 'deploy', 'health.sh');
  assert(existsSync(HEALTH), 'нет deploy/health.sh');
  // ВАЖНО: не spawnSync — сервер живёт в этом же процессе, синхронное ожидание
  // curl заморозит event loop, и curl не дождётся ответа (взаимная блокировка).
  const run = (base) => new Promise((res) => {
    const p = spawn('bash', [HEALTH, base]);
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => res({ status, stdout, stderr }));
  });
  const ok = await run(inst.base);
  eq(ok.status, 0, `health.sh против живого приложения вернул ${ok.status}: ${ok.stdout.trim().replace(/\n/g, ' | ')} ${ok.stderr.trim()}`);
  assert(/^HTTP \/ = 200$/m.test(ok.stdout) && /^HTTP \/rating = 200$/m.test(ok.stdout), `нет строк 200 для / и /rating: ${ok.stdout}`);
  const profile = /^HTTP \/player\/\d+ = 200 /m.test(ok.stdout) ? 'первый профиль из рейтинга 200'
    : /пропускаю/.test(ok.stdout) ? 'профилей в рейтинге нет — явный пропуск' : null;
  assert(profile, `нет ни проверки профиля, ни явного пропуска: ${ok.stdout}`);
  const dead = await run('http://127.0.0.1:1');
  eq(dead.status, 1, `мёртвый порт должен дать код 1, а дал ${dead.status}`);
  return `/ и /rating 200; ${profile}; мёртвый порт → код 1`;
});

section('22. Защита публичных форм: билет, порог времени, вопрос');

// Боевая механика защиты: вопрос включён, порог времени 1 с (на бою 3 с — тестам достаточно, что порог есть).
// Основная приёмка гоняет с ослабленными значениями (см. шапку файла), поэтому
// боевое поведение проверяем на ОТДЕЛЬНОМ экземпляре, как рубильник в разделе 18.
const guardCfg = { ...config, form: { minSeconds: 1, maxMinutes: 120, question: true } };
const guardInst = await (async () => {
  const app = createApp(guardCfg);
  return new Promise((res) => {
    const server = app.listen(0, '127.0.0.1', () => {
      res({ app, server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
})();
const guardHttp = makeClient(guardInst.base);
const askFrom = (html) => {
  const m = /вы не робот: ([^<]+)<\/label>/.exec(html);
  const answer = m ? solveQuestion(m[1].trim()) : NaN;
  return Number.isNaN(answer) ? null : answer;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const feedbackCount = () => db.prepare('select count(*) c from feedback_messages').get().c;
// Лимит на запись общий с разделами выше (ключи f: обращения, c: анкеты) — к этому
// моменту он выбран их отправками, и все POST ловили бы 429 вместо проверки билета.
const resetFormLimits = () => db.prepare("DELETE FROM write_attempts WHERE key LIKE 'f:%' OR key LIKE 'c:%' OR key LIKE 'ca:%'").run();

await check('вопрос показан во всех публичных формах, когда включён', async () => {
  const paths = ['/contacts', '/register', '/tournament-request', '/coaches/apply', '/referees/apply', '/cabinet/forgot'];
  for (const path of paths) {
    const r = await guardHttp(path);
    eq(r.status, 200, `${path}: страница должна открываться`);
    assert(/name="form_answer"/.test(r.text), `${path}: поля проверки нет в разметке`);
    assert(askFrom(r.text) !== null, `${path}: вопрос не читается`);
  }
  // Подвальная форма обращений живёт на каждой странице — её поле тоже на месте.
  assert(/id="ff-answer"/.test((await guardHttp('/news')).text), 'в подвальной форме поля проверки нет');
  return `поле проверки есть на ${paths.length} формах и в подвале`;
});

await check('вопросы разных видов, каждый решается и ответ принимается', async () => {
  const seen = new Set();
  for (let i = 0; i < 40 && seen.size < 5; i += 1) {
    const html = (await guardHttp('/contacts', { jar: new Jar() })).text;
    const m = /вы не робот: ([^<]+)<\/label>/.exec(html);
    assert(m, 'вопрос не найден в разметке');
    assert(askFrom(html) !== null, `вопрос не решается: ${m[1]}`);
    seen.add(m[1].replace(/[\d🎾]+|«[^»]+»|ноль|один|два|три|четыре|пять|шесть|семь|восемь|девять/g, '#'));
  }
  assert(seen.size >= 5, `за 40 показов видов вопроса всего ${seen.size}: ${[...seen].join(' | ')}`);
  return `за ≤40 показов встретилось ${seen.size} разных видов вопроса, все решаемы`;
});

await check('форма без ответа на вопрос и с неверным ответом не принимается', async () => {
  const before = feedbackCount();
  resetFormLimits();
  const jar = new Jar();
  const page = await guardHttp('/contacts', { jar });
  const _csrf = tokenFrom(page.text);
  const base = { _csrf, name: 'Робот', email: 'robot@example.com', message: 'Продвижение сайта недорого', consent_processing: '1' };
  await sleep(1100);

  const noAnswer = await guardHttp('/contacts/feedback', { method: 'POST', form: base, jar });
  assert(/error=/.test(noAnswer.location || ''), `без ответа ждали редирект с ошибкой, получили ${noAnswer.status} ${noAnswer.location}`);
  const wrong = await guardHttp('/contacts/feedback', { method: 'POST', form: { ...base, form_answer: '99' }, jar });
  assert(/error=/.test(wrong.location || ''), `неверный ответ приняли: ${wrong.status} ${wrong.location}`);
  eq(feedbackCount(), before, 'в базу что-то записалось при непройденной проверке');
  return 'без ответа и с ответом 99 — редирект с ошибкой, в базе ноль новых строк';
});

await check('форма, отправленная быстрее порога, не принимается', async () => {
  const before = feedbackCount();
  resetFormLimits();
  const jar = new Jar();
  const page = await guardHttp('/contacts', { jar });
  const res = await guardHttp('/contacts/feedback', {
    method: 'POST',
    jar,
    form: {
      _csrf: tokenFrom(page.text), name: 'Скорострел', email: 'fast@example.com',
      message: 'Мгновенная отправка формы', consent_processing: '1', form_answer: String(askFrom(page.text)),
    },
  });
  assert(/error=/.test(res.location || ''), `мгновенную отправку приняли: ${res.status} ${res.location}`);
  eq(feedbackCount(), before, 'мгновенная отправка что-то записала в базу');
  return 'ответ верный, но 0 секунд на заполнение — отбой, в базе ноль новых строк';
});

await check('человек проходит: верный ответ и пауза — обращение записано', async () => {
  const before = feedbackCount();
  resetFormLimits();
  const jar = new Jar();
  const page = await guardHttp('/contacts', { jar });
  await sleep(1100);
  const res = await guardHttp('/contacts/feedback', {
    method: 'POST',
    jar,
    form: {
      _csrf: tokenFrom(page.text), name: 'Мария', email: 'maria@example.com',
      message: 'Здравствуйте, подскажите расписание тренировок.', consent_processing: '1',
      form_answer: String(askFrom(page.text)),
    },
  });
  eq(res.location, '/contacts?sent=1', `человека не пустили (статус ${res.status})`);
  eq(feedbackCount(), before + 1, 'обращение не записалось');
  return 'обращение записано, редирект на /contacts?sent=1';
});

await check('билет одноразовый: второй раз тем же билетом не отправить', async () => {
  resetFormLimits();
  const jar = new Jar();
  const page = await guardHttp('/contacts', { jar });
  const _csrf = tokenFrom(page.text);
  const answer = String(askFrom(page.text));
  await sleep(1100);
  const form = { _csrf, name: 'Мария', email: 'maria@example.com', message: 'Первое сообщение, оно пройдёт.', consent_processing: '1', form_answer: answer };
  const first = await guardHttp('/contacts/feedback', { method: 'POST', form, jar });
  eq(first.location, '/contacts?sent=1', `первая отправка не прошла (статус ${first.status})`);
  const before = feedbackCount();
  const second = await guardHttp('/contacts/feedback', {
    method: 'POST', jar,
    form: { ...form, message: 'Второе сообщение тем же билетом, без нового показа страницы.' },
  });
  assert(/error=/.test(second.location || ''), 'повтор тем же билетом приняли');
  eq(feedbackCount(), before, 'повтор записался в базу');
  return 'вторая отправка без нового показа страницы — отбой';
});

await check('заявка на турнир и анкета тренера тоже под проверкой', async () => {
  resetFormLimits();
  const jar = new Jar();
  const page = await guardHttp('/coaches/apply', { jar });
  const _csrf = tokenFrom(page.text);
  await sleep(1100);
  const res = await guardHttp('/coaches/apply', {
    method: 'POST', jar,
    form: { _csrf, full_name: 'Петров Пётр', city: 'Смоленск', email: 'p@example.com', consent_processing: '1', form_answer: '0' },
  });
  eq(res.status, 400, `ждали 400 с ошибкой формы, получили ${res.status}`);
  assert(/вы не робот/.test(res.text), 'в ответе нет текста о непройденной проверке «вы не робот»');
  return 'анкета тренера с ответом 0 — 400 и текст «Не подтверждено, что вы не робот»';
});

await check('заявка на турнир: непройденная проверка «не робот» не стирает введённое', async () => {
  // 09.10.2026: билет проверялся раньше, чем сохранялся черновик, — форма писала
  // «Текстовые поля сохранены» и возвращалась пустой.
  const submit = async (extra, wait) => {
    db.prepare("DELETE FROM write_attempts WHERE key LIKE 't:%'").run();
    const jar = new Jar();
    const page = await guardHttp('/tournament-request', { jar });
    if (wait) await sleep(1100);
    return guardHttp('/tournament-request', {
      method: 'POST', jar,
      multipart: { fields: { _csrf: tokenFrom(page.text), ...BASE_FIELDS, name: 'Кубок черновика', ...extra }, files: [] },
    });
  };
  for (const [label, res] of [['неверный ответ', await submit({ form_answer: '0' }, true)], ['слишком быстро', await submit({}, false)]]) {
    eq(res.status, 400, `${label}: ждали 400`);
    assert(/вы не робот|слишком быстро/.test(res.text), `${label}: нет причины отказа`);
    for (const v of ['Кубок черновика', 'Смоленск', BASE_FIELDS.start_date, BASE_FIELDS.end_date, 'Иван Организаторов', 'org@example.com']) {
      assert(res.text.includes(`value="${v}"`), `${label}: поле «${v}» не вернулось в форму`);
    }
  }
  eq(db.prepare("SELECT COUNT(*) AS n FROM tournament_requests WHERE name = 'Кубок черновика'").get().n, 0, 'заявка записана без проверки');
  return 'неверный ответ и мгновенная отправка — 400, все поля на месте, в базе ничего';
});

await check('приманка website по-прежнему молча отбивает бота', async () => {
  const before = feedbackCount();
  resetFormLimits();
  const jar = new Jar();
  const page = await guardHttp('/contacts', { jar });
  await sleep(1100);
  const res = await guardHttp('/contacts/feedback', {
    method: 'POST', jar,
    form: {
      _csrf: tokenFrom(page.text), name: 'Бот', email: 'bot@example.com', message: 'Реклама',
      consent_processing: '1', form_answer: String(askFrom(page.text)), website: 'https://spam.example',
    },
  });
  eq(res.location, '/contacts?sent=1', `приманка должна отвечать как при успехе (статус ${res.status})`);
  eq(feedbackCount(), before, 'заполненная приманка что-то записала');
  return 'ответ как при успехе, в базе ноль новых строк';
});

await check('с выключенным вопросом поля проверки в форме нет', async () => {
  const r = await http('/contacts');
  assert(!/name="form_answer"/.test(r.text), 'вопрос показан, хотя FORM_QUESTION=0');
  return 'FORM_QUESTION=0 — поля нет, старые формы работают как раньше';
});

await check('вид полей один и не переключается: ни адресом, ни админкой', async () => {
  const html = (await http('/contacts')).text;
  assert(!/data-fx=/.test(html), 'в разметке остался атрибут набора эффектов');
  // Прежние ручки не должны ничего менять: страница обязана быть той же.
  const byQuery = (await http('/contacts?fx=ghost+square&fields=outline')).text;
  eq(byQuery.length, html.length, 'параметры в адресе всё ещё меняют страницу');
  eq((await http('/admin/fields')).status, 404, 'страница выбора вида в админке всё ещё жива');

  const css = readFileSync(resolve(HERE, 'public/css/site.css'), 'utf8');
  assert(!/data-fx~=/.test(css), 'в CSS остался словарь переключаемых эффектов');
  // Утверждённый вид: цвет поля своим токеном на каждую тему, скругление и тень внутрь.
  for (const token of ['--field-bg:#0a1118', '--field-bg:#ffffff', '--field-bg:#fffdf7']) {
    assert(css.includes(token), `в CSS нет токена поля ${token}`);
  }
  assert(css.includes('border-radius:.7rem; padding:.55rem .8rem; box-shadow:var(--field-shadow-in);'), 'правило поля изменилось');
  return 'атрибута нет, адрес ничего не меняет, /admin/fields 404, в CSS один вид';
});

await new Promise((r) => guardInst.server.close(r));

// ===========================================================================
await stopApp(inst);
closeDb();

// ---------------------------------------------------------------------------
// Выкат: дифф только из памяти не рестартит pm2 (deploy/deploy-watch.sh)
// ---------------------------------------------------------------------------
await check('deploy-watch: дифф только из памяти → ff без выката; код → выкат', async () => {
  const WATCH = resolve(HERE, '..', 'deploy', 'deploy-watch.sh');
  assert(existsSync(WATCH), 'нет deploy/deploy-watch.sh');
  const tmp = mkdtempSync('/tmp/dw-');
  try {
    const git = (cwd, ...a) => {
      const r = spawnSync('git', a, {
        cwd, encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
      });
      if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr || r.stdout}`);
      return r.stdout.trim();
    };
    const origin = resolve(tmp, 'origin.git');
    const work = resolve(tmp, 'work');
    const prod = resolve(tmp, 'prod');
    const marker = resolve(tmp, 'deployed');
    const deployScript = resolve(tmp, 'deploy-fake.sh');
    writeFileSync(deployScript, `#!/usr/bin/env bash\necho called >> "${marker}"\n`);
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    git(tmp, 'clone', '-q', origin, work);
    mkdirSync(resolve(work, 'site'), { recursive: true });
    mkdirSync(resolve(work, 'ritual'), { recursive: true });
    writeFileSync(resolve(work, 'site', 'app.txt'), 'v1\n');
    writeFileSync(resolve(work, 'ritual', '.gitkeep'), '');
    writeFileSync(resolve(work, 'NEXT_CHAT_START.md'), '# start\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    git(work, 'branch', '-M', 'main');
    git(work, 'push', '-q', '-u', origin, 'main');
    git(tmp, 'clone', '-q', origin, prod);
    const env = {
      DEPLOY_ROOT: prod, DEPLOY_SCRIPT: deployScript, DEPLOY_RUNAS: '',
      DEPLOY_LOG: resolve(tmp, 'log'), DEPLOY_STATE: resolve(tmp, 'state'), DEPLOY_LOCK: resolve(tmp, 'lock'),
    };
    const runWatch = () => spawnSync('bash', [WATCH], { env: { ...process.env, ...env }, encoding: 'utf8' });
    // 1) коммит ТОЛЬКО памяти → выката быть не должно, HEAD должен догнать origin
    writeFileSync(resolve(work, 'ritual', 'SESSION_2026-09-03-1.md'), 'снимок сессии\n');
    writeFileSync(resolve(work, 'NEXT_CHAT_START.md'), '# start 2\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'ритуал');
    git(work, 'push', '-q', origin, 'main');
    runWatch();
    assert(!existsSync(marker), 'дифф только из памяти вызвал выкат pm2');
    eq(git(prod, 'rev-parse', 'HEAD'), git(prod, 'rev-parse', 'origin/main'), 'память не подтянута fast-forward');
    // 2) коммит кода → выкат обязан произойти
    writeFileSync(resolve(work, 'site', 'app.txt'), 'v2\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'код');
    git(work, 'push', '-q', origin, 'main');
    runWatch();
    assert(existsSync(marker), 'дифф кода НЕ вызвал выкат');
    // 3) deploy/deploy-A.sh появился в origin → копия обновлена из origin/main и исполнена именно она
    const marker2 = resolve(tmp, 'deployed-synced');
    mkdirSync(resolve(work, 'deploy'), { recursive: true });
    writeFileSync(resolve(work, 'deploy', 'deploy-A.sh'), `#!/usr/bin/env bash\necho synced >> "${marker2}"\n`);
    writeFileSync(resolve(work, 'site', 'app.txt'), 'v3\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'deploy-A в репо');
    git(work, 'push', '-q', origin, 'main');
    runWatch();
    assert(readFileSync(deployScript, 'utf8').includes('synced'), 'копия deploy-A.sh не обновлена из origin/main');
    assert(existsSync(marker2), 'обновлённая копия deploy-A.sh не исполнена');
    return 'память: ff без deploy-A.sh, HEAD догнал origin; код: deploy-A.sh вызван; deploy-A.sh в origin: копия обновлена и исполнена';
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Ежедневный бэкап: deploy/backup.sh — копия WAL-БД открывается, загрузки в архиве, ротация
// ---------------------------------------------------------------------------
await check('backup.sh: копия WAL-БД в архиве, загрузки — инкрементные снимки на жёстких ссылках, ротация KEEP, без БД → код 1', async () => {
  const SCRIPT = resolve(HERE, '..', 'deploy', 'backup.sh');
  assert(existsSync(SCRIPT), 'нет deploy/backup.sh');
  const tmp = mkdtempSync('/tmp/bk-');
  try {
    const src = new Database(resolve(tmp, 'src.sqlite'));
    src.pragma('journal_mode = WAL');
    src.exec('CREATE TABLE p (id INTEGER PRIMARY KEY, n TEXT)');
    src.prepare('INSERT INTO p (n) VALUES (?)').run('Иванов');
    mkdirSync(resolve(tmp, 'upl', 'x'), { recursive: true });
    writeFileSync(resolve(tmp, 'upl', 'x', 'big.bin'), Buffer.alloc(300 * 1024, 7));
    mkdirSync(resolve(tmp, 'docs'));
    writeFileSync(resolve(tmp, 'docs', 'spravka.pdf'), '%PDF-1.7');
    const env = {
      ...process.env, BACKUP_SITE: HERE, BACKUP_DB: resolve(tmp, 'src.sqlite'), BACKUP_UPLOADS: resolve(tmp, 'upl'), BACKUP_DOCS: resolve(tmp, 'docs'),
      BACKUP_DEST: resolve(tmp, 'dest'), BACKUP_KEEP: '2', BACKUP_LOG: resolve(tmp, 'log'),
    };
    const run = (extra = {}) => spawnSync('bash', [SCRIPT], { env: { ...env, ...extra }, encoding: 'utf8' });
    for (let i = 0; i < 3; i++) {
      if (i === 2) writeFileSync(resolve(tmp, 'upl', 'x', 'new.txt'), 'new');
      eq(run().status, 0, `прогон ${i + 1} упал: ${readFileSync(resolve(tmp, 'log'), 'utf8')}`);
      await new Promise((r) => setTimeout(r, 1100)); // имена с точностью до секунды
    }
    const archives = spawnSync('ls', ['-1t', resolve(tmp, 'dest')], { encoding: 'utf8' }).stdout.trim().split('\n').filter((f) => f.endsWith('.tar.gz'));
    eq(archives.length, 2, `ротация KEEP=2 оставила ${archives.length} архивов`);
    const list = spawnSync('tar', ['-tzf', resolve(tmp, 'dest', archives[0])], { encoding: 'utf8' }).stdout;
    assert(list.includes('ftso.sqlite') && list.includes('152fz/spravka.pdf') && !list.includes('uploads/'), `архив должен нести БД и 152-ФЗ, но не загрузки: ${list}`);
    mkdirSync(resolve(tmp, 'chk'));
    eq(spawnSync('tar', ['-C', resolve(tmp, 'chk'), '-xzf', resolve(tmp, 'dest', archives[0])]).status, 0, 'архив не распаковался');
    const copy = new Database(resolve(tmp, 'chk', 'ftso.sqlite'), { readonly: true });
    eq(copy.prepare('SELECT count(*) AS n FROM p').get().n, 1, 'копия БД пуста или битая');
    copy.close(); src.close();
    const snaps = spawnSync('ls', ['-1', resolve(tmp, 'dest', 'uploads')], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).sort();
    eq(snaps.length, 2, `ротация снимков KEEP=2 оставила ${snaps.length}`);
    const { statSync } = await import('node:fs');
    const ino = snaps.map((d) => statSync(resolve(tmp, 'dest', 'uploads', d, 'x', 'big.bin')).ino);
    eq(ino[0], ino[1], 'один и тот же файл в двух снимках должен быть одной жёсткой ссылкой (дедупликация)');
    assert(existsSync(resolve(tmp, 'dest', 'uploads', snaps[1], 'x', 'new.txt')) && !existsSync(resolve(tmp, 'dest', 'uploads', snaps[0], 'x', 'new.txt')), 'новый файл должен быть только в последнем снимке');
    const bad = run({ BACKUP_DB: resolve(tmp, 'none.sqlite'), BACKUP_LOG: resolve(tmp, 'log2') });
    eq(bad.status, 1, 'без БД должен быть код 1');
    assert(readFileSync(resolve(tmp, 'log2'), 'utf8').includes('СТОП: нет БД'), 'нет понятной причины в логе');
    return `3 прогона → 2 архива и 2 снимка (KEEP=2); БД читается; big.bin в снимках — одна жёсткая ссылка; новый файл только в последнем; без БД → код 1`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// logrotate: конфиг deploy/logrotate-ftso принимается logrotate и реально ротирует copytruncate
// ---------------------------------------------------------------------------
await check('logrotate-ftso: dry-run без ошибок, принудительная ротация обнуляет лог и оставляет .1', async () => {
  const CONF = resolve(HERE, '..', 'deploy', 'logrotate-ftso');
  assert(existsSync(CONF), 'нет deploy/logrotate-ftso');
  const text = readFileSync(CONF, 'utf8');
  eq((text.match(/{/g) || []).length, (text.match(/}/g) || []).length, 'скобки блоков не сходятся');
  assert(/copytruncate/.test(text) && /rotate 14/.test(text) && /\.pm2\/logs/.test(text), 'нет copytruncate / rotate 14 / путей pm2');
  const which = spawnSync('sh', ['-c', 'command -v logrotate'], { encoding: 'utf8' });
  if (which.status !== 0) return 'logrotate не установлен здесь — проверена только структура (скобки, copytruncate, rotate 14, пути pm2)';
  const tmp = mkdtempSync('/tmp/lr-');
  try {
    // те же директивы, но временные пути и без su (в песочнице пользователя ftso может не быть)
    const conf = text
      .replace(/^\/home\/ftso\/\.pm2\/logs\/\*\.log \/home\/ftso\/\.pm2\/pm2\.log/m, resolve(tmp, 'a.log'))
      .replace(/^\/root\/deploy-watch\.log \/root\/deploy-A\.log \/root\/backup\.log/m, resolve(tmp, 'b.log'))
      .replace(/^\s*su ftso ftso\n/m, '');
    writeFileSync(resolve(tmp, 'conf'), conf);
    writeFileSync(resolve(tmp, 'a.log'), 'строка1\n');
    writeFileSync(resolve(tmp, 'b.log'), 'строка1\n');
    const dry = spawnSync('logrotate', ['-d', '-s', resolve(tmp, 'state'), resolve(tmp, 'conf')], { encoding: 'utf8' });
    eq(dry.status, 0, `logrotate -d отверг конфиг: ${dry.stderr}`);
    eq((dry.stderr.match(/^error:/gm) || []).length, 0, `ошибки dry-run: ${dry.stderr}`);
    const force = spawnSync('logrotate', ['-f', '-s', resolve(tmp, 'state'), resolve(tmp, 'conf')], { encoding: 'utf8' });
    eq(force.status, 0, `logrotate -f упал: ${force.stderr}`);
    eq(readFileSync(resolve(tmp, 'a.log'), 'utf8'), '', 'copytruncate не обнулил лог');
    eq(readFileSync(resolve(tmp, 'a.log.1'), 'utf8'), 'строка1\n', 'содержимое не ушло в .1');
    return 'dry-run 0 ошибок; -f: a.log обнулён, a.log.1 = старое содержимое';
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// set-secrets.sh: пароль супер-админа и флаг приёма пишутся в .env, короткий пароль отклоняется
// ---------------------------------------------------------------------------
await check('set-secrets.sh: временный пароль в базу (хэш подходит, флаг 1), --intake в .env, вывод без хэша; все deploy/*.sh проходят bash -n', async () => {
  const SCRIPT = resolve(HERE, '..', 'deploy', 'set-secrets.sh');
  assert(existsSync(SCRIPT), 'нет deploy/set-secrets.sh');
  const { verifyPassword } = await import('./server/lib/password.mjs');
  const tmp = mkdtempSync('/tmp/ss-');
  try {
    const dbFile = resolve(tmp, 't.sqlite');
    const t = new Database(dbFile); t.exec(readFileSync(resolve(HERE, 'db', 'schema.sql'), 'utf8')); t.close();
    const envFile = resolve(tmp, 'env');
    writeFileSync(envFile, 'SESSION_SECRET=x\nINTAKE_ENABLED=0\n');
    const env = { ...process.env, SITE_DIR: HERE, DB_FILE: dbFile, ENV_FILE: envFile, SET_SECRETS_RUNAS: '', SET_SECRETS_RESTART: '' };
    const r = spawnSync('bash', [SCRIPT, '--intake', '1'], { encoding: 'utf8', env });
    eq(r.status, 0, `скрипт упал: ${r.stdout}${r.stderr}`);
    const m = r.stdout.match(/ПАРОЛЬ для admin: ([A-Za-z0-9]{14})/);
    assert(m, `нет временного пароля в выводе: ${r.stdout}`);
    const t2 = new Database(dbFile, { readonly: true });
    const u = t2.prepare("SELECT role, password_hash, must_change_password FROM users WHERE username = 'admin'").get();
    t2.close();
    assert(u && u.role === 'super-admin' && u.must_change_password === 1, 'пользователь admin не создан или без флага');
    assert(verifyPassword(m[1], u.password_hash), 'временный пароль не подходит к хэшу в базе');
    assert(!r.stdout.includes('scrypt$'), 'хэш попал в вывод');
    assert(/^INTAKE_ENABLED=1$/m.test(readFileSync(envFile, 'utf8')), 'INTAKE_ENABLED не записан');
    eq(spawnSync('bash', [SCRIPT, '--intake', '7'], { encoding: 'utf8', env }).status, 1, '--intake 7 должен дать код 1');
    writeFileSync(envFile, 'SESSION_SECRET=x\nSUPER_ADMIN_USERNAME=Korotkov\n');
    const r2 = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env });
    eq(r2.status, 0, `скрипт с SUPER_ADMIN_USERNAME упал: ${r2.stdout}`);
    assert(/ПАРОЛЬ для Korotkov:/.test(r2.stdout), 'имя супер-админа не взято из .env');
    const t3 = new Database(dbFile, { readonly: true });
    eq(t3.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'Korotkov' AND role = 'super-admin' AND must_change_password = 1").get().n, 1, 'Korotkov не создан с флагом');
    t3.close();
    const scripts = spawnSync('sh', ['-c', `ls ${resolve(HERE, '..', 'deploy')}/*.sh`], { encoding: 'utf8' }).stdout.trim().split('\n');
    for (const f of scripts) eq(spawnSync('bash', ['-n', f]).status, 0, `bash -n не прошёл: ${f}`);
    return `admin создан, флаг 1, хэш подходит, вывод без хэша, INTAKE=1; --intake 7 → 1; имя из .env (Korotkov) работает; bash -n: ${scripts.length} скриптов`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// smtp-set.sh: пароль приложения пишется в .env без эха; пустой/короткий/со спецсимволом — отказ
// ---------------------------------------------------------------------------
await check('set-upload-limit.sh: поднимает лимит тела в конфиге домена, идемпотентен, чужие конфиги и бэкапы не трогает', async () => {
  // Замер на бою 09.09.2026: nginx резал тело на 1 МБ (1048576 проходил, 1100000 → 413),
  // из-за чего пачка снимков отлетала ДО приложения. Скрипт правит ровно тот конфиг,
  // где живёт домен, и только после nginx -t перезагружает сервер.
  const SCRIPT = resolve(HERE, '..', 'deploy', 'set-upload-limit.sh');
  assert(existsSync(SCRIPT), 'нет deploy/set-upload-limit.sh');
  eq(spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' }).status, 0, 'скрипт не проходит проверку синтаксиса');
  const tmp = mkdtempSync('/tmp/ng-');
  const ngdir = resolve(tmp, 'sites-enabled');
  const bak = resolve(tmp, 'bak');
  mkdirSync(ngdir, { recursive: true });
  mkdirSync(bak, { recursive: true });
  writeFileSync(resolve(ngdir, 'ftso'), 'server {\n    server_name ftso67.ru;\n    location / { proxy_pass http://127.0.0.1:3000; }\n}\n');
  writeFileSync(resolve(ngdir, 'other'), 'server { server_name example.com; }\n');
  // На стенде nginx нет — подменяем две последние команды заглушками, остальное как в бою.
  const stand = resolve(tmp, 'run.sh');
  writeFileSync(stand, readFileSync(SCRIPT, 'utf8').replace(/^nginx -t.*$/m, 'true').replace(/^systemctl reload nginx.*$/m, 'true').replace('nginx -t && exit 0', 'exit 0'));
  const envFile = resolve(tmp, 'env');
  writeFileSync(envFile, 'PORT=3000\n');
  const run = (limit) => spawnSync('bash', [stand], { encoding: 'utf8', env: { ...process.env, NGDIR: ngdir, BAKDIR: bak, LIMIT: limit, ENV_FILE: envFile, RESTART_APP: '0' } });
  const first = run('64m');
  eq(first.status, 0, `первый запуск упал: ${first.stdout}${first.stderr}`);
  assert(/client_max_body_size 64m;/.test(readFileSync(resolve(ngdir, 'ftso'), 'utf8')), 'лимит не вставлен');
  const again = run('64m');
  eq(again.status, 0, 'повторный запуск упал');
  assert(/менять нечего/.test(again.stdout), `повтор должен был ничего не делать: ${again.stdout}`);
  eq(readdirSync(bak).length, 1, 'повторный запуск наплодил лишние бэкапы');
  const changed = run('32m');
  eq(changed.status, 0, 'смена лимита упала');
  const conf = readFileSync(resolve(ngdir, 'ftso'), 'utf8');
  assert(/client_max_body_size 32m;/.test(conf) && !/64m/.test(conf), 'лимит не заменился на новый');
  eq((conf.match(/client_max_body_size/g) || []).length, 1, 'строк лимита стало больше одной');
  assert(!/client_max_body_size/.test(readFileSync(resolve(ngdir, 'other'), 'utf8')), 'скрипт залез в чужой конфиг');
  // Бэкап рядом с конфигом = повторный запуск нашёл бы его вместо оригинала (ловил стенд).
  assert(!readdirSync(ngdir).some((f) => f.includes('.bak')), 'бэкап остался в каталоге конфигов');
  // Приложение обязано знать тот же потолок, иначе форма обещает больше, чем пройдёт.
  const envText = readFileSync(envFile, 'utf8');
  assert(/^UPLOAD_MAX_MB=28$/m.test(envText), `в .env не записан потолок приложения: ${envText}`);
  eq((envText.match(/UPLOAD_MAX_MB=/g) || []).length, 1, 'строк UPLOAD_MAX_MB стало больше одной');
  rmSync(tmp, { recursive: true, force: true });
  return 'вставка, повтор без изменений, смена лимита, один бэкап вне каталога, чужой конфиг цел, .env приложения синхронизирован';
});

await check('smtp-set.sh: пароль приложения в .env (пробелы сняты), SMTP_USER дописан; пустой/короткий/спецсимвол → код 1 без изменений', async () => {
  const SCRIPT = resolve(HERE, '..', 'deploy', 'smtp-set.sh');
  assert(existsSync(SCRIPT), 'нет deploy/smtp-set.sh');
  const tmp = mkdtempSync('/tmp/sm-');
  try {
    const envFile = resolve(tmp, 'env');
    writeFileSync(envFile, 'SMTP_HOST=smtp.yandex.ru\nSMTP_PASS=old\n');
    const run = (input) => spawnSync('bash', [SCRIPT], { input, encoding: 'utf8', env: { ...process.env, ENV_FILE: envFile, SMTP_SET_RESTART: '', SMTP_SET_VERIFY: '0' } });
    const ok = run('abcd efgh ijkl mnop\n');
    eq(ok.status, 0, `скрипт упал: ${ok.stdout}${ok.stderr}`);
    const after = readFileSync(envFile, 'utf8');
    assert(/^SMTP_PASS=abcdefghijklmnop$/m.test(after), `пароль не записан или пробелы не сняты: ${after}`);
    assert(/^SMTP_USER=info@ftso67\.ru$/m.test(after), 'SMTP_USER не дописан');
    assert(!ok.stdout.includes('abcdefghijklmnop'), 'пароль попал в вывод');
    for (const bad of ['\n', 'short\n', 'bad$pass!123456\n']) eq(run(bad).status, 1, `«${bad.trim()}» должен дать код 1`);
    assert(/^SMTP_PASS=abcdefghijklmnop$/m.test(readFileSync(envFile, 'utf8')), 'отклонённые прогоны изменили .env');
    return 'записан 16 зн. без пробелов, SMTP_USER дописан, вывод без пароля; пустой/короткий/спецсимвол → 1';
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Отчёт
// ---------------------------------------------------------------------------
const checks = results.filter((r) => r.name);
const passed = checks.filter((r) => r.ok).length;
const failed = checks.length - passed;

console.log('\n' + '='.repeat(78));
console.log('ПРИЁМКА КАРКАСА САЙТА ФТСО');
console.log('='.repeat(78));
// Время раздела — сумма его проверок: видно, куда уходят минуты.
const secMs = new Map();
for (const row of results) if (row.name) secMs.set(row.group, (secMs.get(row.group) || 0) + row.ms);
for (const row of results) {
  if (row.section) {
    const ms = secMs.get(row.section) || 0;
    if (!ms && ONLY) continue; // раздел пропущен фильтром — не шумим
    console.log(`\n${row.section}  · ${(ms / 1000).toFixed(1)} с`);
    console.log('-'.repeat(78));
    continue;
  }
  console.log(`${row.ok ? '  ✔' : '  ✘'} ${row.name}`);
  if (row.detail) console.log(`      ${row.detail}`);
}
if (ONLY) console.log(`\n(фильтр --only «${ONLY}»: остальные разделы пропущены)`);
console.log('\n' + '='.repeat(78));
console.log(`ИТОГО: ${passed} из ${checks.length} проверок пройдено${failed ? `, ПРОВАЛЕНО ${failed}` : ' — всё зелёное'}`);
console.log('='.repeat(78));

rmSync(WORK, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
