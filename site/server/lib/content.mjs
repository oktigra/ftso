// КОНТЕНТ ВИТРИНЫ: новости, документы турниров и Федерации, галерея.
//
// Общая идея доступа к файлам: файл виден публично ТОЛЬКО если он привязан к
// опубликованной сущности. Проверка одна (publicUploadIds) — иначе «а вот тут
// ещё один маршрут» рано или поздно отдаст наружу документ с модерации.
import { str, multiline, isoDate, oneOf, intAtLeast, ValidationError } from './validate.mjs';
import { viewableAs } from './uploads.mjs';

// --- новости ---------------------------------------------------------------

export const NEWS_CATEGORIES = { tournament: 'Турниры', federation: 'Федерация', education: 'Обучение' };

export function newsInput(body) {
  return {
    category: body.category ? oneOf(body.category, 'Категория', Object.keys(NEWS_CATEGORIES)) : 'federation',
    title: str(body.title, 'Заголовок', { max: 200 }),
    summary: str(body.summary, 'Короткое описание', { max: 500, required: false }),
    // Как набрано, так и показано: абзацы, пробелы, значки (02.12.2026).
    body: multiline(body.body, 'Текст', { max: 20000 }),
    is_published: oneOf(String(body.is_published ?? '0'), 'Публикация', ['0', '1']) === '1' ? 1 : 0,
    published_at: body.published_at ? isoDate(body.published_at, 'Дата публикации') : null,
    // ТЗ 4.2 — автор материала; пусто = Федерация.
    author: str(body.author, 'Автор', { max: 120, required: false }) || null,
  };
}

/** Вложения новости (ТЗ 4.2): файлы и ссылки, в порядке добавления. */
export function newsAttachments(db, newsId) {
  return db
    .prepare(
      `SELECT a.id, a.title, a.url, a.upload_id, u.kind, u.mime, u.stored_name, u.original_name, u.size_bytes
         FROM news_attachments a LEFT JOIN uploads u ON u.id = a.upload_id
        WHERE a.news_id = ? ORDER BY a.id`,
    )
    .all(newsId);
}

/**
 * ФОТО И ДОКУМЕНТЫ НОВОСТИ (02.12.2026). Фото — все вложения-изображения: они показываются
 * галереей миниатюр с просмотром на экране. Так и прикреплённые раньше одной кнопкой «Прикрепить
 * файл» снимки сами переехали в галерею, без переноса данных. Документы — остальные файлы и
 * ссылки; у файла есть view: 'pdf' | 'docx' | null — можно ли его открыть на экране.
 */
export function newsMaterials(db, newsId) {
  const photos = [];
  const documents = [];
  for (const a of newsAttachments(db, newsId)) {
    if (a.upload_id && a.kind === 'image') photos.push(a);
    else documents.push({ ...a, view: a.upload_id ? viewableAs(a) : null, type: a.upload_id ? fileTypeLabel(a.original_name) : '' });
  }
  return { photos, documents };
}

/**
 * СМЕНА ФОТО НА ГЛАВНОЙ (18.10.2026): обложки опубликованных новостей (свежие первыми),
 * а если их меньше лимита — фото из галереи. Адрес картинки несёт ?v=<номер загрузки>, чтобы
 * замена фото сразу была видна. Новые обложки попадают в смену сами, без правок кода.
 */
export function heroSlides(db, limit = 10) {
  const news = db
    .prepare(
      `SELECT id, title, cover_upload_id FROM news WHERE is_published = 1 AND cover_upload_id IS NOT NULL
        ORDER BY COALESCE(published_at, date(created_at)) DESC, id DESC LIMIT ?`,
    )
    .all(limit)
    .map((n) => ({ src: `/news/${n.id}/cover?v=${n.cover_upload_id}`, href: `/news/${n.id}`, caption: n.title }));
  const rest = limit - news.length;
  const gallery = rest > 0
    ? db.prepare('SELECT id, title, upload_id FROM gallery_items ORDER BY id DESC LIMIT ?').all(rest)
      .map((g) => ({ src: `/gallery/${g.id}/image?v=${g.upload_id}`, href: '/gallery', caption: g.title }))
    : [];
  return [...news, ...gallery];
}

export function publishedNews(db, limit = 50, q = '', category = '') {
  const cat = NEWS_CATEGORIES[category] ? category : '';
  const rows = db
    .prepare(
      `SELECT * FROM news WHERE is_published = 1 ${cat ? 'AND category = ?' : ''}
        ORDER BY COALESCE(published_at, date(created_at)) DESC, id DESC ${q ? '' : 'LIMIT ?'}`,
    )
    .all(...(cat ? [cat] : []), ...(q ? [] : [limit]));
  if (!q) return rows;
  // Поиск (ТЗ 4.2) — в JS, а не LIKE: SQLite не знает регистра кириллицы
  // («ракетки» и «РАКЕТКИ» для LIKE — разные строки). Новостей — сотни, не миллионы.
  const needle = q.toLowerCase();
  return rows
    .filter((n) => [n.title, n.summary, n.body].some((v) => String(v || '').toLowerCase().includes(needle)))
    .slice(0, limit);
}

export function newsById(db, id, { publishedOnly = false } = {}) {
  const row = db.prepare('SELECT * FROM news WHERE id = ?').get(id);
  if (!row) return null;
  if (publishedOnly && !row.is_published) return null;
  return row;
}

export function allNews(db) {
  return db.prepare('SELECT * FROM news ORDER BY id DESC').all();
}

// --- турниры ---------------------------------------------------------------

/** Публичный список турниров: свежие сверху, как в календаре. */
export function tournamentStatus(t, today = new Date().toISOString().slice(0, 10)) {
  if (t.held_status === 'not_held') return 'not_held'; // документов ко дню начала не было (lib/tournament-day.mjs)
  if (t.end_date < today) return 'finished';
  if (t.start_date && t.start_date <= today) return 'ongoing';
  if (!t.start_date && t.end_date === today) return 'ongoing';
  return 'upcoming';
}

/**
 * ПРИЁМ ЗАЯВОК (задача 3 сессии 11.09.2026, правило владельца): «open» — приём
 * открыт, сегодня не позже дедлайна включительно; «late» — поздняя заявка, после
 * дедлайна, но до дня старта; «closed» — приём закрыт, со дня старта и дальше.
 * Дедлайн — дата в tournaments.entry_deadline (ГГГГ-ММ-ДД); не задан → накануне
 * старта (старт = start_date, без него — end_date).
 */
//
// ОТКРЫТИЕ ПРИЁМА (10.10.2026, правило владельца): категория A — за месяц до первого
// игрового дня, остальные — за две недели. Раньше — «soon», приём ещё не открыт.
export const ENTRY_STATUSES = ['soon', 'open', 'late', 'closed'];
export const ENTRY_STATUS_RU = { soon: 'Приём ещё не открыт', open: 'Приём открыт', late: 'Поздняя заявка', closed: 'Приём закрыт' };

export function entryOpens(t) {
  const start = t.start_date || t.end_date;
  if (!start) return null;
  const [y, m, d] = start.split('-').map(Number);
  if (t.category === 'A') {
    // Календарный месяц назад; 31 марта → 28/29 февраля, а не 3 марта.
    const last = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, m - 2, Math.min(d, last))).toISOString().slice(0, 10);
  }
  return new Date(Date.UTC(y, m - 1, d - 14)).toISOString().slice(0, 10);
}

export function entryDeadline(t) {
  if (t.entry_deadline) return t.entry_deadline;
  const start = t.start_date || t.end_date;
  if (!start) return null;
  const [y, m, d] = start.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

export function entryStatus(t, today = new Date().toISOString().slice(0, 10)) {
  const start = t.start_date || t.end_date;
  const deadline = entryDeadline(t);
  if (!start || !deadline || t.held_status === 'not_held') return 'closed';
  if (today < entryOpens(t)) return 'soon';
  if (today <= deadline && today < start) return 'open';
  if (today < start) return 'late';
  return 'closed';
}

/**
 * Календарь турниров с фильтрами ТЗ п. 4.3: дата (год-месяц), город, категория,
 * возраст, статус (вычисляется от дат), тип. Фильтры — в SQL, где это дёшево,
 * статус — в JS (зависит от «сегодня»). Значения для селектов берутся из базы:
 * города и возраста — только те, что реально есть.
 */
export function tournamentList(db, filters = {}) {
  const where = ['t.is_published = 1'];
  const args = [];
  if (filters.month) { where.push("substr(t.end_date, 1, 7) = ?"); args.push(filters.month); }
  if (filters.city) { where.push('t.city = ?'); args.push(filters.city); }
  // КАТЕГОРИЯ — СПИСОК (09.09.2026): «покажи B и C разом» было нельзя, выбиралась одна.
  // Строку принимаем по-прежнему: старые ссылки и закладки не должны отвалиться.
  const cats = Array.isArray(filters.category) ? filters.category : (filters.category ? [filters.category] : []);
  if (cats.length) {
    where.push(`t.category IN (${cats.map(() => '?').join(', ')})`);
    args.push(...cats);
  }
  if (filters.age) { where.push('t.age_group = ?'); args.push(filters.age); }
  if (filters.kind) { where.push('t.kind = ?'); args.push(filters.kind); }
  if (filters.format) { where.push('t.format = ?'); args.push(filters.format); }
  if (filters.sex) { where.push('t.sex = ?'); args.push(filters.sex); }
  const rows = db
    .prepare(
      `SELECT t.id, t.name, t.end_date, t.start_date, t.category, t.city, t.kind, t.format, t.age_group, t.sex, t.entry_deadline, t.held_status,
              (SELECT COUNT(*) FROM results r WHERE r.tournament_id = t.id) AS participants
         FROM tournaments t ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY t.end_date DESC, t.id DESC`,
    )
    .all(...args)
    .map((t) => ({ ...t, status: tournamentStatus(t), entry: entryStatus(t), entryDeadline: entryDeadline(t), entryOpens: entryOpens(t) }));
  let out = filters.status ? rows.filter((t) => t.status === filters.status) : rows;
  if (filters.entry) out = out.filter((t) => t.entry === filters.entry);
  return out;
}

/**
 * МЕСЯЧНАЯ СЕТКА КАЛЕНДАРЯ (задача 4 START15, как у РТТ): недели с понедельника,
 * турнир стоит в каждом дне своего интервала start_date..end_date (без start —
 * в день end_date). Берём турниры, ПЕРЕСЕКАЮЩИЕ месяц, а не только с концом в нём —
 * фильтр «месяц» списка тут не применяется, остальные фильтры — те же.
 */
export function calendarGrid(db, filters = {}, month) {
  const [y, m] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const iso = (dt) => dt.toISOString().slice(0, 10);
  const addDays = (dt, n) => new Date(dt.getTime() + n * 86400000);
  // ПОЛНЫЕ НЕДЕЛИ (решение владельца 18.09.2026): сетка всегда с понедельника по
  // воскресенье, хвосты соседних месяцев показываются приглушённо, турниры на них —
  // тоже. Диапазон выборки — вся сетка, а не календарный месяц.
  const lead = (first.getUTCDay() + 6) % 7; // понедельник = 0
  const gridStart = addDays(first, -lead);
  const last = new Date(Date.UTC(y, m - 1, daysInMonth));
  const tail = (7 - ((last.getUTCDay() + 6) % 7) - 1) % 7;
  const gridEnd = addDays(last, tail);
  const gridStartIso = iso(gridStart); const gridEndIso = iso(gridEnd);
  const monthStart = month + '-01';
  const monthEnd = iso(last);
  const inMonth = (t) => (t.start_date || t.end_date) <= monthEnd && t.end_date >= monthStart;
  const rows = tournamentList(db, { ...filters, month: '' })
    .filter((t) => (t.start_date || t.end_date) <= gridEndIso && t.end_date >= gridStartIso);
  const today = moscowToday();
  const cells = [];
  for (let dt = gridStart; dt <= gridEnd; dt = addDays(dt, 1)) {
    const d = iso(dt);
    const items = rows.filter((t) => (t.start_date || t.end_date) <= d && t.end_date >= d).map((t) => ({ ...t, first: (t.start_date || t.end_date) === d }));
    cells.push({ day: dt.getUTCDate(), iso: d, other: d < monthStart || d > monthEnd, items });
  }
  const weeks = [];
  let maxLanes = 0;
  for (let i = 0; i < cells.length; i += 7) {
    const week = cells.slice(i, i + 7);
    const segs = [];
    for (const t of rows) {
      const from = t.start_date || t.end_date; const to = t.end_date;
      let col = -1; let colEnd = -1;
      week.forEach((c, k) => { if (c.iso >= from && c.iso <= to) { if (col < 0) col = k; colEnd = k; } });
      if (col < 0) continue;
      const status = tournamentStatus(t, today);
      segs.push({
        id: t.id, name: t.name, city: t.city, category: t.category, col: col + 1, colEnd: colEnd + 1, from, to,
        live: status === 'ongoing', done: status === 'finished', entryOpen: status !== 'finished' && t.entry === 'open',
        continuesLeft: week[col].iso > from, continuesRight: week[colEnd].iso < to, lane: 0,
      });
    }
    // Длинные и ранние — выше: недельный турнир на первой дорожке, короткие под ним.
    segs.sort((a, b) => a.col - b.col || (b.colEnd - b.col) - (a.colEnd - a.col) || a.id - b.id);
    const lanes = [];
    for (const sg of segs) {
      let l = 0;
      while (lanes[l] && lanes[l].some((o) => !(sg.colEnd < o.col || sg.col > o.colEnd))) l++;
      (lanes[l] = lanes[l] || []).push(sg); sg.lane = l;
    }
    maxLanes = Math.max(maxLanes, lanes.length);
    weeks.push({ cells: week, bars: segs, lanes: lanes.length });
  }
  const shift = (k) => { const dt = new Date(Date.UTC(y, m - 1 + k, 1)); return dt.toISOString().slice(0, 7); };
  // «Турниров: N» — по-прежнему про сам месяц, хвосты соседних не считаем.
  return { month, weeks, prev: shift(-1), next: shift(1), count: rows.filter(inMonth).length, today, maxLanes: Math.min(Math.max(maxLanes, 1), 16) };
}

/** Сегодняшняя дата по Москве в виде ГГГГ-ММ-ДД — сервер может жить в UTC. */
export function moscowToday(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const g = (t) => p.find((x) => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}

/** Картинка сайта по ключу (например, 'home-hero') → id загрузки либо null. */
export function siteAsset(db, key) {
  const row = db.prepare('SELECT upload_id FROM site_assets WHERE key = ?').get(key);
  return row ? row.upload_id : null;
}

/**
 * ЖИВЫЕ ЦИФРЫ ГЛАВНОЙ (05.09.2026): вместо «318 игроков» из макета — счёт по базе.
 * Турниров за 12 месяцев, игроков в текущем снимке рейтинга, городов (игроки + турниры).
 */
export function homeStats(db, standings) {
  const year = db.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE is_published = 1 AND end_date >= date('now', '-12 months')").get().n;
  const cities = db.prepare(
    `SELECT COUNT(*) AS n FROM (SELECT city FROM players WHERE anonymized_at IS NULL AND city IS NOT NULL AND city <> ''
       UNION SELECT city FROM tournaments WHERE is_published = 1 AND city IS NOT NULL AND city <> '')`,
  ).get().n;
  return [
    // Окно скользящее — последние 12 месяцев, а не календарный год: 1 января витрина
    // не обнуляется (замечание владельца 19.09.2026). Подпись говорит об этом честно.
    { value: String(year), label: 'турниров за 12 месяцев' },
    { value: String(standings ? standings.players.length : 0), label: 'игроков в рейтинге' },
    { value: String(cities), label: cities === 1 ? 'город области' : 'городов области' },
  ];
}

const RU_MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
/** Ближайший турнир (не завершённый) — для карточки на главной; null, если нет. */
export function homeNextEvent(db) {
  const today = new Date().toISOString().slice(0, 10);
  const t = db.prepare("SELECT id, name, start_date, end_date FROM tournaments WHERE is_published = 1 AND end_date >= ? AND held_status IS NOT 'not_held' ORDER BY COALESCE(start_date, end_date), id LIMIT 1").get(today);
  if (!t) return null;
  const d = t.start_date || t.end_date;
  const status = tournamentStatus(t, today);
  return {
    id: t.id, name: t.name,
    date: `${Number(d.slice(8, 10))} ${RU_MONTHS[Number(d.slice(5, 7)) - 1]}`,
    status: status === 'ongoing' ? 'Идёт' : 'Предстоящий',
    statusClass: status === 'ongoing' ? 'status--live' : 'status--open',
  };
}

/** Ближайшие/идущие турниры для карточек главной (опубликованные, не завершённые), затем последние завершённые. */
export function homeTournaments(db, limit = 4) {
  const today = new Date().toISOString().slice(0, 10);
  const up = db.prepare(`SELECT id, name, start_date, end_date, category, city, kind, age_group, sex, held_status,
      (SELECT COUNT(*) FROM results r WHERE r.tournament_id = t.id) AS participants
     FROM tournaments t WHERE is_published = 1 AND end_date >= ? ORDER BY COALESCE(start_date, end_date), id LIMIT ?`).all(today, limit);
  const rest = limit - up.length;
  const past = rest > 0 ? db.prepare(`SELECT id, name, start_date, end_date, category, city, kind, age_group, sex, held_status,
      (SELECT COUNT(*) FROM results r WHERE r.tournament_id = t.id) AS participants
     FROM tournaments t WHERE is_published = 1 AND end_date < ? ORDER BY end_date DESC, id DESC LIMIT ?`).all(today, rest) : [];
  return [...up, ...past].map((t) => ({ ...t, status: tournamentStatus(t, today) }));
}

/**
 * «СЕГОДНЯ НА КОРТЕ» (идея ленты «Текущий счёт» ФТР): матчи сеток и групп опубликованных
 * турниров, сыгранные сегодня/вчера (по дате матча либо по датам турнира, если он идёт).
 */
export function recentMatches(db, limit = 8) {
  return db.prepare(`
    SELECT m.id, m.score, m.kind, m.stage, COALESCE(m.played_on, t.end_date) AS played_on, t.id AS tournament_id, t.name AS tournament,
           w.id AS w_id, w.full_name AS w_name, w.anonymized_at AS w_anon, l.id AS l_id, l.full_name AS l_name, l.anonymized_at AS l_anon
      FROM matches m JOIN tournaments t ON t.id = m.tournament_id
      JOIN players w ON w.id = m.winner_player_id JOIN players l ON l.id = m.loser_player_id
     WHERE t.is_published = 1 AND m.stage <> 'manual'
       AND (COALESCE(m.played_on, t.end_date) >= date('now', '-1 day') OR (t.start_date IS NOT NULL AND t.start_date <= date('now') AND t.end_date >= date('now')))
     ORDER BY m.id DESC LIMIT ?`).all(limit);
}

export function tournamentFilterOptions(db) {
  return {
    cities: db.prepare("SELECT DISTINCT city FROM tournaments WHERE is_published = 1 AND city IS NOT NULL AND city <> '' ORDER BY city").all().map((r) => r.city),
    ages: db.prepare("SELECT DISTINCT age_group FROM tournaments WHERE is_published = 1 AND age_group IS NOT NULL AND age_group <> '' ORDER BY age_group").all().map((r) => r.age_group),
    months: db.prepare("SELECT DISTINCT substr(end_date, 1, 7) AS m FROM tournaments WHERE is_published = 1 ORDER BY m DESC").all().map((r) => r.m),
  };
}

/**
 * Участники турнира по местам. Ссылки ведут на публичный профиль /player/:id
 * (ТЗ ред. 6, модель РТТ): результаты соревнований публикуются на основании
 * участия, согласие на витрину не влияет. Обезличенный по ст. 21 — «Игрок
 * удалён» без ссылки и без города. discipline: одиночный / парный разряд.
 */
export function tournamentParticipants(db, tournamentId, { erasedLabel }) {
  return db
    .prepare(
      `SELECT r.place, r.discipline, p.id AS player_id, p.full_name, p.city, p.anonymized_at
         FROM results r JOIN players p ON p.id = r.player_id
        WHERE r.tournament_id = ? ORDER BY r.discipline, r.place`,
    )
    .all(tournamentId)
    .map((row) => {
      const erased = Boolean(row.anonymized_at);
      return {
        place: row.place,
        discipline: row.discipline,
        playerId: erased ? null : row.player_id,
        name: erased ? erasedLabel : row.full_name,
        city: erased ? '' : row.city,
        anonymized: erased ? 'erased' : null,
      };
    });
}

/** Сетка: сыгранные матчи турнира — стороны со ссылками, счёт, дата, разряд. */
export function tournamentMatches(db, tournamentId, { erasedLabel }) {
  const rows = db
    .prepare(
      `SELECT m.id, m.kind, m.score, COALESCE(m.played_on, t.end_date) AS played_on,
              m.winner_player_id, m.loser_player_id, m.winner_partner_id, m.loser_partner_id
         FROM matches m JOIN tournaments t ON t.id = m.tournament_id
        WHERE m.tournament_id = ? ORDER BY played_on, m.id`,
    )
    .all(tournamentId);
  const ids = [...new Set(rows.flatMap((m) => [m.winner_player_id, m.loser_player_id, m.winner_partner_id, m.loser_partner_id]).filter(Boolean))];
  const names = new Map();
  if (ids.length) {
    db.prepare(`SELECT id, full_name, anonymized_at FROM players WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids)
      .forEach((p) => names.set(p.id, p));
  }
  const ref = (id) => {
    if (!id) return null;
    const p = names.get(id);
    if (!p || p.anonymized_at) return { id: null, name: erasedLabel };
    return { id: p.id, name: p.full_name };
  };
  return rows.map((m) => ({
    id: m.id,
    kind: m.kind,
    score: m.score || '',
    playedOn: m.played_on,
    winners: [ref(m.winner_player_id), ref(m.winner_partner_id)].filter(Boolean),
    losers: [ref(m.loser_player_id), ref(m.loser_partner_id)].filter(Boolean),
    // Совместимость со старой витриной/тестами: имена сторон строкой.
    winner: [ref(m.winner_player_id), ref(m.winner_partner_id)].filter(Boolean).map((r) => r.name).join(' / '),
    loser: [ref(m.loser_player_id), ref(m.loser_partner_id)].filter(Boolean).map((r) => r.name).join(' / '),
  }));
}

export function tournamentFiles(db, tournamentId) {
  return db
    .prepare(
      `SELECT u.*, f.title AS doc_title FROM tournament_files f
         JOIN uploads u ON u.id = f.upload_id
        WHERE f.tournament_id = ? ORDER BY f.id`,
    )
    .all(tournamentId);
}

/** Перевешивает файлы согласованной заявки на сам турнир. */
export function attachRequestFiles(db, requestId, tournamentId) {
  const files = db
    .prepare('SELECT upload_id FROM tournament_request_files WHERE request_id = ?')
    .all(requestId);
  const ins = db.prepare(
    'INSERT OR IGNORE INTO tournament_files (tournament_id, upload_id) VALUES (?, ?)',
  );
  for (const f of files) ins.run(tournamentId, f.upload_id);
  return files.length;
}

// --- документы Федерации и галерея ----------------------------------------

/**
 * Категории документов Федерации — список, а не свободный ввод (01.12.2026): категорию
 * печатали руками, опечатка давала отдельную группу, а на «О Федерации» документ
 * попадал, только если в категории случайно оказалось «устав» или «учредит».
 * «Регламенты» и «Бланки» — те же, что у стартовых документов. Порядок — порядок групп
 * в разделе «Документы».
 */
export const FEDERATION_DOC_CATEGORIES = ['Учредительные документы', 'Регламенты', 'Бланки', 'Отчёты', 'Прочее'];

/** Категория, документы которой показываются на странице «О Федерации». */
export const FOUNDING_DOC_CATEGORY = FEDERATION_DOC_CATEGORIES[0];

/**
 * Выбор категории: список плюс категории, которые уже есть в базе (документы,
 * загруженные до списка, сохраняют свою категорию, и её можно выбрать снова).
 */
export function documentCategories(db) {
  const used = db.prepare('SELECT DISTINCT category FROM federation_documents ORDER BY category').all().map((r) => r.category);
  return [...FEDERATION_DOC_CATEGORIES, ...used.filter((c) => !FEDERATION_DOC_CATEGORIES.includes(c))];
}

export function federationDocuments(db) {
  const rows = db
    .prepare(
      `SELECT d.id, d.title, d.category, d.created_at, u.id AS upload_id, u.original_name, u.mime, u.size_bytes
         FROM federation_documents d JOIN uploads u ON u.id = d.upload_id
        ORDER BY d.id DESC`,
    )
    .all();
  // Группы — в порядке списка категорий, прочие (старые) — после, по алфавиту.
  const order = documentCategories(db);
  return rows.sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
}

/** Документы, сгруппированные по категориям: [[категория, [документы]], …] в порядке списка. */
export function groupDocuments(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.category)) groups.set(row.category, []);
    groups.get(row.category).push(row);
  }
  return [...groups.entries()];
}

/** Подпись типа файла для плитки документа: PDF, DOCX, JPG… — по расширению сохранённого имени. */
export function fileTypeLabel(originalName) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(originalName || ''));
  return m ? m[1].toUpperCase() : 'файл';
}

/** Снимки галереи; с { tournamentId } — только привязанные к этому соревнованию (карточка турнира). */
export function galleryItems(db, { tournamentId = null } = {}) {
  return db
    .prepare(
      `SELECT g.id, g.title, u.id AS upload_id, u.original_name, u.mime,
              g.tournament_id, t.name AS tournament_name, t.end_date AS tournament_date
         FROM gallery_items g JOIN uploads u ON u.id = g.upload_id
         LEFT JOIN tournaments t ON t.id = g.tournament_id
        WHERE (? IS NULL OR g.tournament_id = ?)
        ORDER BY g.id DESC`,
    )
    .all(tournamentId, tournamentId);
}

/**
 * ЕДИНСТВЕННАЯ проверка публичной доступности файла: он публичен, если привязан
 * к опубликованной сущности. Документы заявки, ждущей модерации, сюда не
 * попадают — их по-прежнему видит только модератор через /admin/files.
 */
export function isPubliclyVisibleUpload(db, uploadId) {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM (
         SELECT upload_id FROM tournament_files
         UNION ALL SELECT upload_id FROM federation_documents
         UNION ALL SELECT upload_id FROM gallery_items
         UNION ALL SELECT cover_upload_id AS upload_id FROM news WHERE is_published = 1
         UNION ALL SELECT a.upload_id FROM news_attachments a JOIN news n ON n.id = a.news_id WHERE n.is_published = 1
         UNION ALL SELECT upload_id FROM site_assets
       ) WHERE upload_id = ? LIMIT 1`,
    )
    .get(uploadId);
  return Boolean(row);
}

export function documentInput(body, db) {
  const category = str(body.category, 'Категория', { max: 80 });
  if (!documentCategories(db).includes(category)) throw new ValidationError('Категория: выберите из списка');
  return {
    title: str(body.title, 'Заголовок', { max: 200 }),
    category,
  };
}

/** Категории закрытых документов — фиксированный список, чтобы папка не расползалась. */
export const INTERNAL_DOC_CATEGORIES = ['152-ФЗ', 'РКН', 'Приказы', 'Договоры', 'Хостинг и домен', 'Прочее'];

export function internalDocuments(db) {
  return db
    .prepare(
      `SELECT d.id, d.title, d.category, d.note, d.created_at,
              u.id AS upload_id, u.original_name, u.mime, u.size_bytes
         FROM internal_documents d JOIN uploads u ON u.id = d.upload_id
        ORDER BY d.category, d.id DESC`,
    )
    .all();
}

export function internalDocInput(body) {
  const category = str(body.category, 'Категория', { max: 80 });
  if (!INTERNAL_DOC_CATEGORIES.includes(category)) throw new ValidationError('Категория: выберите из списка');
  return {
    title: str(body.title, 'Название', { max: 200 }),
    category,
    note: str(body.note, 'Примечание', { max: 500, required: false }) || null,
  };
}

export function galleryInput(body) {
  return {
    title: str(body.title, 'Подпись', { max: 200 }),
    // Соревнование необязательно: общие снимки федерации тоже бывают.
    tournament_id: body.tournament_id ? intAtLeast(body.tournament_id, 'Турнир') : null,
  };
}

export { ValidationError };
