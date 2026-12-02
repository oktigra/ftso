import { randomBytes } from 'node:crypto';
import { requireRole, ROLES, ACTIVE_ROLES, rolesFor, ROLE_SECTIONS } from '../middleware/auth.mjs';
import { parseMultipart } from '../lib/multipart.mjs';
import { rowsFromXlsx, rowsFromCsv, protocolTextFromRows } from '../lib/xlsx.mjs';
import { listGroups, setCell, writeGroupPlaces } from '../lib/groups.mjs';
import { listBrackets, seed, unseed, decide, undo, bracketPlaces, BRACKET_SIZES, seedFromGroups, placesWithGroups, seedByRating, swapSeeds, resolveEntrant } from '../lib/brackets.mjs';
import { rowsFromXlsx as protoRowsFromXlsx } from '../lib/xlsx.mjs';
import { mountTournamentSheets } from '../lib/tournament-sheet-routes.mjs';
import { protocolKeyFromLabel } from '../lib/tournament-export.mjs';
import { postInBackground } from '../lib/max-post.mjs';
import { importTournament } from '../lib/tournament-import.mjs';
import { assertAgeAllowed, AGE_LIMIT_PRESETS, ageRangeLabel } from '../lib/age.mjs';
import { mergePlayers } from '../lib/player-merge.mjs';
import { SPORT_RANKS, sportRankInput } from '../lib/sport-rank.mjs';
import { RATING_GROUP_RU, pointsFor } from '../lib/rating-method.mjs';
import { planRanks, applyRanks } from '../lib/sport-rank-bulk.mjs';
import { devNoticeMode, devNoticeOn } from '../app.mjs';
import { ERASED_LABEL, snapshotSize, drawSizeFromCategory } from '../lib/rating-service.mjs';
import { safeRefererPath } from '../lib/safe-path.mjs';
import { hashPassword, verifyPassword, temporaryPassword } from '../lib/password.mjs';
import { logAction, recentActions } from '../lib/action-log.mjs';
import {
  playerInput,
  tournamentInput,
  intAtLeast,
  isoDate,
  str,
  oneOf,
  SEXES,
  CATEGORIES,
  CATEGORY_RU,
  TOURNAMENT_KIND_RU,
  TOURNAMENT_FORMAT_RU,
  TOURNAMENT_AGES,
  TOURNAMENT_SEX_RU,
  ValidationError,
  splitName,
} from '../lib/validate.mjs';
import {
  recompute,
  currentStandings,
  lastSnapshots,
  lockState,
  statusLabel,
  pendingChanges,
  ratingTournaments,
  withPlayerCards,
  LIST_KEYS,
  LIST_DISCIPLINE_RU,
} from '../lib/rating-service.mjs';
import { setDistributionConsent, consentState, eraseConsents } from '../lib/consent-journal.mjs';
import {
  pendingRegistrations,
  decidedRegistrations,
  findNameMatches,
  findDuplicate,
  resolvePlayer,
  checkBulkResults,
  approveRegistration,
  rejectRegistration,
  byId as registrationById,
} from '../lib/registrations.mjs';
import {
  pendingRequests,
  decidedRequests,
  requestFiles,
  approveRequest,
  rejectRequest,
  byId as tournamentRequestById,
} from '../lib/tournament-requests.mjs';
import { sendUpload, uploadById, deleteUpload } from '../lib/uploads.mjs';
import { attachRequestFiles, entryOpens } from '../lib/content.mjs';
import { createAccount, issueResetToken, accountByPlayer } from '../lib/player-accounts.mjs';
import {
  activeGuardianFor,
  attachGuardian,
  guardianByEmail,
  guardianHistoryFor,
  issueGuardianResetToken,
  recordGuardianConsent,
  revokeWard,
} from '../lib/guardians.mjs';
import { revokeGuardianSessions, revokePlayerSessions } from '../lib/erasure.mjs';
import { withConsentErasure } from '../lib/consent-journal.mjs';
import { guardianInput, isMinor, ageOn } from '../lib/validate.mjs';
import { buildGuideDocx } from '../lib/guide-docx.mjs';
import {
  listApplications, approveApplication, rejectApplication, REGISTRIES,
} from '../lib/coach-applications.mjs';
import {
  queueMail,
  flushOutbox,
  outboxSummary,
  recentMail,
  mailApproved,
  mailRejected,
  mailCabinetInvite,
  mailCabinetLinked,
  mailGuardianInvite,
  mailGuardianWardAdded,
  mailGuardianChanged,
  mailTournamentApproved,
  mailTournamentRejected,
} from '../lib/mailer.mjs';

// Кто ведёт данные рейтинга: турниры, игроков, результаты, пересчёт.
const DATA_ROLES = rolesFor('players'); // игроки, заявки, турниры, рейтинг — данные спортсменов
const ANY_ROLE = [...ROLES]; // сводка и «Мой аккаунт» — всем, кто может войти
// Управление пользователями — ТОЛЬКО super-admin (tournament-admin получит 403).
const OWNER_ROLE = ['super-admin'];

// secret — одноразовое значение (временный пароль, ссылка): показывается крупным блоком с кнопкой «Скопировать».
const flash = (req, res, kind, text, back, secret = null) => {
  req.session.flash = secret ? { kind, text, secret } : { kind, text };
  req.session.save(() => res.redirect(back));
};

/** Пост о турнире в MAX: название, даты, город, категория + кнопка на страницу. */
function tournamentPost(db, req, id, prefix) {
  const t = db.prepare('SELECT id, name, start_date, end_date, city, category, age_group FROM tournaments WHERE id = ?').get(id);
  if (!t) return null;
  const when = t.start_date && t.start_date !== t.end_date ? `${t.start_date} — ${t.end_date}` : t.end_date;
  const text = `${prefix} **${t.name}**\n${when}${t.city ? ' · ' + t.city : ''} · категория ${t.category}${t.age_group ? ' · ' + t.age_group : ''}`;
  return { text, url: `${req.protocol}://${req.get('host')}/tournaments/${t.id}` };
}

/** Кто действует: сотрудник (id) либо судья по временной ссылке (null; в журнале — ссылка). */
const actorId = (req) => (req.session && req.session.user ? req.session.user.id : null);

export default function mountAdmin(app, { db, config, limitWrites }) {
  // Флеш-сообщение достаётся один раз.
  app.use('/admin', (req, res, next) => {
    res.locals.flash = req.session.flash || null;
    if (req.session.flash) delete req.session.flash;
    // Счётчик в меню: заявка, про которую забыли, — это человек без ответа.
    res.locals.pendingCount = db
      .prepare("SELECT COUNT(*) AS n FROM registrations WHERE status = 'pending'")
      .get().n;
    res.locals.pendingTournamentCount = db
      .prepare("SELECT COUNT(*) AS n FROM tournament_requests WHERE status = 'pending'")
      .get().n;
    res.locals.pendingCoachCount = db
      .prepare("SELECT COUNT(*) AS n FROM coach_applications WHERE status = 'pending'")
      .get().n;
    res.locals.pendingRefereeCount = db
      .prepare("SELECT COUNT(*) AS n FROM referee_applications WHERE status = 'pending'")
      .get().n;
    // Обращения с формы обратной связи (21.09.2026: владелец не нашёл своё — счётчика не было).
    res.locals.pendingFeedbackCount = db
      .prepare("SELECT COUNT(*) AS n FROM feedback_messages WHERE status = 'new'")
      .get().n;
    // Сводка «требует внимания» — на входе в админку видно всё новое одним взглядом.
    res.locals.attention = [
      ['/admin/registrations', 'заявки игроков', res.locals.pendingCount],
      ['/admin/tournament-requests', 'заявки на турниры', res.locals.pendingTournamentCount],
      ['/admin/coach-applications', 'анкеты тренеров', res.locals.pendingCoachCount],
      ['/admin/referee-applications', 'анкеты судей', res.locals.pendingRefereeCount],
      ['/admin/feedback', 'обращения', res.locals.pendingFeedbackCount],
    ].filter(([, , n]) => n > 0).map(([href, title, n]) => ({ href, title, n }));
    // РЕЙТИНГ ЖДЁТ ПЕРЕСЧЁТА (02.12.2026): внесли результаты, а кнопку не нажали — видно с
    // любой страницы админки тем, кому пересчёт доступен. Считается вхолостую, только на показ.
    const role = req.session.user && req.session.user.role;
    if (req.method === 'GET' && role && (ROLE_SECTIONS[role] || []).includes('rating')) {
      try {
        const n = new Set(pendingChanges(db).changes.map((c) => c.playerId)).size;
        if (n > 0) res.locals.attention.push({ href: '/admin/rating', title: 'рейтинг ждёт пересчёта, изменится у игроков', n });
      } catch {
        // Битые данные покажет сам раздел «Рейтинг»; остальная админка работает.
      }
    }
    next();
  });

  // Ошибку валидации внутри админки показываем сообщением, сервер жив.
  const guard = (handler) => (req, res, next) => {
    try {
      handler(req, res, next);
    } catch (err) {
      if (err instanceof ValidationError) {
        // Referer управляется клиентом — берём из него только НАШ локальный путь,
        // иначе получился бы открытый редирект.
        return flash(req, res, 'error', err.message, safeRefererPath(req, '/admin'));
      }
      return next(err);
    }
  };

  // --- дашборд ------------------------------------------------------------
  app.get('/admin', requireRole(...ANY_ROLE), (req, res) => {
    const counts = {
      players: db.prepare('SELECT COUNT(*) AS n FROM players').get().n,
      tournaments: db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n,
      results: db.prepare('SELECT COUNT(*) AS n FROM results').get().n,
      matches: db.prepare('SELECT COUNT(*) AS n FROM matches').get().n,
      snapshots: db.prepare('SELECT COUNT(*) AS n FROM rating_cache').get().n,
    };
    const standings = currentStandings(db);
    res.render('admin/dashboard', {
      title: 'Админка — ФТСО',
      counts,
      devNoticeAdmin: { mode: devNoticeMode(db), shown: devNoticeOn(db, config), forced: config.devNotice },
      standings,
      statusText: standings ? statusLabel(standings.status) : null,
    });
  });

  // --- игроки -------------------------------------------------------------
  app.get('/admin/players', requireRole(...DATA_ROLES), (req, res) => {
    // ПОИСК (21.09.2026): ?q= — фамилия/имя, город, РНИ или #id; без JS работает так же.
    const q = String(req.query.q || '').trim().slice(0, 80);
    const total = db.prepare('SELECT COUNT(*) AS n FROM players').get().n;
    let players = db.prepare('SELECT * FROM players ORDER BY full_name').all();
    if (q) {
      const needle = q.toLowerCase().replace(/ё/g, 'е');
      const norm = (v) => String(v || '').toLowerCase().replace(/ё/g, 'е');
      const idQ = /^#?(\d+)$/.exec(q);
      players = players.filter((p) => (idQ && p.id === Number(idQ[1])) || norm(p.full_name).includes(needle) || norm(p.city).includes(needle) || norm(p.rni).includes(needle));
    }
    res.render('admin/players', {
      title: 'Игроки — админка ФТСО',
      q, total,
      // Состояние согласий рядом с игроком: секретарь должен видеть, ПОЧЕМУ
      // игрок не публикуется, а не гадать по флагу.
      players: players.map((p) => ({
        ...p,
        // Несовершеннолетие — ВЫЧИСЛЯЕМАЯ отметка, а не показ даты рождения:
        // секретарю нужно знать, нужен ли представитель, а не сама дата.
        minor: Boolean(p.birth_date) && isMinor(p.birth_date),
        guardian: activeGuardianFor(db, p.id) || null,
        guardianHistory: guardianHistoryFor(db, p.id),
        consent: consentState(db, p.id),
        // Кабинет: есть ли аккаунт — для кнопки «ссылка для входа» (когда почта не доходит).
        account: accountByPlayer(db, p.id) || null,
        nameParts: splitName(p.full_name),
      })),
      sexes: SEXES,
      sportRanks: SPORT_RANKS,
    });
  });

  // РАЗРЯДЫ ПО ПРИКАЗУ (17.10.2026): список ФИО → разряд карточкам, недостающие — новые карточки.
  app.get('/admin/players/ranks', requireRole(...DATA_ROLES), (req, res) => {
    res.render('admin/player-ranks', { title: 'Разряды по приказу — админка ФТСО', sportRanks: SPORT_RANKS, plan: null, form: {} });
  });
  app.post(
    '/admin/players/ranks',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      let rank;
      try { rank = sportRankInput(req.body); } catch (e) { throw new ValidationError(e.message); }
      if (!rank.sport_rank) throw new ValidationError('Выберите разряд');
      const plan = planRanks(db, req.body.names);
      if (!plan.length) throw new ValidationError('Вставьте список ФИО — по одному на строку');
      if (req.body.apply !== '1') {
        return res.render('admin/player-ranks', { title: 'Разряды по приказу — админка ФТСО', sportRanks: SPORT_RANKS, plan, form: req.body });
      }
      const done = applyRanks(db, plan, rank);
      logAction(db, actorId(req), 'player.ranks', null, { ...rank, ...done });
      flash(req, res, 'ok', `Разряд внесён: обновлено ${done.updated}, новых карточек ${done.created}, пропущено ${done.skipped}.`, '/admin/players');
    }),
  );

  app.post(
    '/admin/players',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const data = playerInput(req.body);
      // Публикация результатов — по факту участия (п. 5 ч. 1 ст. 6), поэтому
      // ни флага «публикуется», ни основания публикации у карточки нет.
      // Согласие по ст. 10.1 — только на фото, и оно даётся в кабинете.
      // ДУБЛИ: ФИО + дата рождения и РНИ — стоп; тёзка с другой датой — можно.
      const dup = findDuplicate(db, { full_name: data.full_name, birth_date: data.birth_date });
      if (dup) throw new ValidationError(dup.replace(/ Если у вас.*$/, ''));
      // ПОХОЖИЙ ИГРОК (19.09.2026, бой: #111 «коротков олег» создан руками при живом #2
      // «Коротков Олег Александрович»): совпали фамилия и имя — стоп с подсказкой; тёзку
      // добавляют осознанно, отметкой «это другой человек».
      if (req.body.namesake !== '1') {
        // С 01.12.2026 похожим считается и карточка с одной фамилией (или с инициалами)
        // того же пола — так заводятся игроки из протоколов.
        const alike = findNameMatches(db, data.full_name, data.birth_date, { sex: data.sex });
        if (alike.length) {
          throw new ValidationError(`Похожий игрок уже есть: ${alike.slice(0, 3).map((p) => `#${p.id} ${p.full_name} (${p.city || '—'})${p.partial ? ' — в карточке неполное ФИО' : ''}`).join(', ')}. Если это тот же человек — не добавляйте, а поправьте его карточку; если другой — поставьте отметку «Это другой человек, тёзка» и добавьте снова.`);
        }
      }
      if (data.rni && db.prepare('SELECT id FROM players WHERE rni = ?').get(data.rni)) {
        throw new ValidationError(`РНИ ${data.rni} уже у игрока #${db.prepare('SELECT id FROM players WHERE rni = ?').get(data.rni).id}`);
      }
      const info = db
        .prepare('INSERT INTO players (full_name, city, sex, birth_date, rni) VALUES (?, ?, ?, ?, ?)')
        .run(data.full_name, data.city, data.sex, data.birth_date, data.rni);
      const id = Number(info.lastInsertRowid);
      logAction(db, actorId(req), 'player.create', id, data);
      flash(req, res, 'ok', `Игрок «${data.full_name}» добавлен.`, '/admin/players');
    }),
  );

  app.post(
    '/admin/players/:id/update',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      // При ПРАВКЕ имя не обязательно: карточки из импорта заводятся одной фамилией,
      // и требование имени запирало их целиком — ни пол, ни город поменять нельзя.
      // При СОЗДАНИИ игрока имя по-прежнему обязательно.
      const data = playerInput(req.body, { requireFirst: false });
      const before = db.prepare('SELECT id, birth_date FROM players WHERE id = ?').get(id);
      if (!before) throw new ValidationError('Игрок не найден');
      // ДУБЛИ при правке: ФИО + дата (с учётом сохраняемой даты) и РНИ — не про себя.
      // Неполная запись (одна фамилия) двойником не считается: это не те же ФИО.
      const twin = findNameMatches(db, data.full_name, data.birth_date || before.birth_date)
        .find((p) => p.id !== id && !p.partial && p.birth_date && p.birth_date === (data.birth_date || before.birth_date));
      if (twin) throw new ValidationError(`Игрок с такими ФИО и датой рождения уже есть (#${twin.id})`);
      if (data.rni) {
        const rniOwner = db.prepare('SELECT id FROM players WHERE rni = ? AND id <> ?').get(data.rni, id);
        if (rniOwner) throw new ValidationError(`РНИ ${data.rni} уже у игрока #${rniOwner.id}`);
      }
      // COALESCE, а не присваивание: пустое поле формы значит «не менять».
      // Затереть дату рождения случайным сохранением карточки нельзя — по ней
      // работает снятие гейта представителя.
      const info = db
        .prepare(
          'UPDATE players SET full_name = ?, city = ?, sex = ?, birth_date = COALESCE(?, birth_date), rni = ? WHERE id = ?',
        )
        .run(data.full_name, data.city, data.sex, data.birth_date, data.rni, id);
      if (!info.changes) throw new ValidationError('Игрок не найден');
      // Спортивный разряд — только если поле есть в форме (строка таблицы его несёт).
      if (Object.prototype.hasOwnProperty.call(req.body, 'sport_rank')) {
        let rank;
        try { rank = sportRankInput(req.body); } catch (e) { throw new ValidationError(e.message); }
        db.prepare('UPDATE players SET sport_rank = ?, sport_rank_order = ?, sport_rank_date = ?, sport_rank_until = ? WHERE id = ?')
          .run(rank.sport_rank, rank.sport_rank_order, rank.sport_rank_date, rank.sport_rank_until, id);
        Object.assign(data, rank);
      }
      logAction(db, actorId(req), 'player.update', id, data);
      flash(req, res, 'ok', 'Игрок обновлён.', '/admin/players');
    }),
  );

  /**
   * ОБЪЕДИНЕНИЕ КАРТОЧЕК (19.09.2026): :id — дубль, into — карточка, которая остаётся.
   * Переезжает всё, что ссылается на дубль (результаты, матчи, кабинет, согласия, посевы,
   * заявки, представители, фото), дубль удаляется. См. lib/player-merge.mjs.
   */
  app.post(
    '/admin/players/:id/merge',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const dropId = intAtLeast(req.params.id, 'id');
      const raw = String(req.body.into || '').trim();
      const keepId = resolvePlayer(db, raw, { ValidationError });
      if (!keepId) throw new ValidationError('Укажите, в какую карточку объединить: «#2» или «Фамилия Имя Отчество (Город)»');
      if (keepId === dropId) throw new ValidationError('Карточку нельзя объединить саму с собой');
      let summary;
      try { summary = mergePlayers(db, keepId, dropId); } catch (err) { throw new ValidationError(err.message); }
      logAction(db, actorId(req), 'player.merge', keepId, { from: dropId, ...summary });
      const moved = Object.values(summary.moved).reduce((a, b) => a + b, 0);
      flash(req, res, 'ok', `Карточка #${dropId} объединена с #${keepId}: перенесено записей ${moved}${summary.accountMoved ? ', кабинет переехал' : ''}${summary.consentsCopied ? `, согласий ${summary.consentsCopied}` : ''}. Нужен ли пересчёт рейтинга — видно в разделе «Рейтинг».`, '/admin/players');
    }),
  );

  app.post(
    '/admin/players/:id/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      // ПРАВО НА ЗАБВЕНИЕ (ст. 21): записи согласий стираются явно, не только
      // каскадом — удаление игрока в личном кабинете будет ОБЕЗЛИЧИВАНИЕМ
      // строки, а не DELETE, и каскад там не сработает.
      const wiped = eraseConsents(db, id);
      // Ворота журнала открываем на всё удаление: каскад от players уносит и
      // заявки, а вместе с ними — согласия, данные при подаче. Журнал закрыт на
      // удаление триггером СУБД, и это законное исключение, а не обход.
      withConsentErasure(db, () => db.prepare('DELETE FROM players WHERE id = ?').run(id));
      logAction(db, actorId(req), 'player.delete', id, { consents_erased: wiped });
      flash(req, res, 'ok', 'Игрок удалён.', '/admin/players');
    }),
  );

  /**
   * УДАЛЕНИЕ ФОТОГРАФИИ УЧАСТНИКА УПОЛНОМОЧЕННЫМ ЛИЦОМ (ТЗ ред. 6 §7) — на случай
   * неподобающего изображения. Та же механика, что в кабинете: файл с диска,
   * строка uploads, ссылка в players — одной транзакцией; профиль и рейтинг не
   * трогаются. Причина пишется в журнал действий.
   */
  app.post(
    '/admin/players/:id/photo/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const row = db.prepare('SELECT photo_upload_id FROM players WHERE id = ?').get(id);
      if (!row) throw new ValidationError('Игрок не найден');
      if (!row.photo_upload_id) throw new ValidationError('У игрока нет фотографии');
      db.transaction(() => {
        db.prepare('UPDATE players SET photo_upload_id = NULL WHERE id = ?').run(id);
        deleteUpload(db, row.photo_upload_id, config.upload.dir);
        // Фото = единственное данное под ст. 10.1: снятое секретарём фото — это
        // прекращение распространения, в журнал идёт отзыв с пометкой источника.
        setDistributionConsent(db, id, false, { source: 'offline' });
      })();
      logAction(db, actorId(req), 'player.photo.delete', id, {
        reason: String(req.body.reason || '').slice(0, 200) || null,
      });
      flash(req, res, 'ok', 'Фотография удалена.', '/admin/players');
    }),
  );

  /**
   * ЗАМЕНА ЗАКОННОГО ПРЕДСТАВИТЕЛЯ — развод, лишение родительских прав, смерть,
   * отзыв представителем согласия на обработку СВОИХ данных.
   *
   * Через админку, а не самообслуживанием, по существу дела: основание замены —
   * документ (решение суда, свидетельство, заявление), и проверяет его человек.
   * Поэтому здесь, как и у публикации ФИО вручную, ОБЯЗАТЕЛЬНЫ основание и дата
   * документа: «в админке нажали кнопку» правовым основанием не является.
   *
   * Запись ИГРОКА не пересоздаётся: меняется представитель, а не участник.
   * Второго действующего представителя не появится — частичный уникальный
   * индекс не даст.
   */
  app.post(
    '/admin/players/:id/guardian',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const player = db.prepare('SELECT * FROM players WHERE id = ?').get(id);
      if (!player) throw new ValidationError('Игрок не найден');
      if (player.anonymized_at) throw new ValidationError('Данные этого игрока удалены');
      if (!player.birth_date || !isMinor(player.birth_date)) {
        throw new ValidationError(
          'Законный представитель назначается только несовершеннолетнему участнику. ' +
            'Проверьте дату рождения в карточке.',
        );
      }
      const data = guardianInput(req.body);
      // Чем подтверждены полномочия и какой датой. Формулировки свои: «основание
      // публикации» здесь читалось бы не о том.
      const proof = {
        basis: str(String(req.body.guardian_basis || '').replace(/\s+/g, ' '), 'Документ, подтверждающий полномочия', { max: 200 }), // поле многострочное, хранится одной строкой
        documentDate: isoDate(req.body.guardian_document_date, 'Дата документа'),
      };
      const previous = activeGuardianFor(db, id);

      const out = db.transaction(() => {
        // Старая связь гасится ПЕРВОЙ: частичный уникальный индекс не допустит
        // второго действующего представителя, и порядок здесь не косметика.
        if (previous) revokeWard(db, id, { source: 'offline' });
        const { guardian } = attachGuardian(db, id, data);
        recordGuardianConsent(db, guardian, {
          source: 'offline',
          basis: proof.basis,
          documentDate: proof.documentDate,
        });
        // Основание аккаунта ставим явно: игрока могли завести руками, и без
        // этой отметки гейт (в том числе снятие в 18) не сработает. Взрослого
        // сюда не занесёт — выше проверен возраст по дате рождения.
        db.prepare("UPDATE player_accounts SET consent_basis = 'representative' WHERE player_id = ?").run(id);
        return guardian;
      })();

      // СЕССИИ СНЯТОГО представителя гасим сразу: доработать сеанс в кабинете
      // ребёнка он не должен — полномочий больше нет.
      let revoked = 0;
      if (previous) {
        revoked = revokeGuardianSessions(db, previous.id) + revokePlayerSessions(db, id, null);
      }

      if (!out.password_hash) {
        const token = issueGuardianResetToken(db, out.id);
        const letter = mailGuardianChanged({
          fullName: player.full_name,
          setUrl: `${req.protocol}://${req.get('host')}/cabinet/reset/g/${token}`,
        });
        queueMail(db, { to: out.email, kind: 'cabinet.guardian.changed', ...letter });
      } else {
        const note = mailGuardianWardAdded({ childName: player.full_name });
        queueMail(db, { to: out.email, kind: 'cabinet.guardian.ward', ...note });
      }
      flushOutbox(db).catch((err) => console.error('[почта] разбор очереди упал', err));

      logAction(db, actorId(req), 'guardian.replace', id, {
        previous_guardian_id: previous ? previous.id : null,
        guardian_id: out.id,
        sessions_revoked: revoked,
        ...proof,
      });
      flash(
        req,
        res,
        'ok',
        previous
          ? `Законный представитель заменён: ${out.full_name}. Доступ прежнего прекращён.`
          : `Законный представитель назначен: ${out.full_name}.`,
        '/admin/players',
      );
    }),
  );

  // --- заявки на регистрацию ----------------------------------------------
  const statusUrlFor = (req, token) => `${req.protocol}://${req.get('host')}/register/status/${token}`;

  app.get('/admin/registrations', requireRole(...DATA_ROLES), (req, res) => {
    res.render('admin/registrations', {
      title: 'Заявки на регистрацию — админка ФТСО',
      // ВОЗМОЖНОЕ СОВПАДЕНИЕ, а не автослияние: одинаковое ФИО показывается
      // модератору подсказкой, решение о привязке принимает человек.
      pending: pendingRegistrations(db).map((r) => {
        const matches = findNameMatches(db, r.full_name, r.birth_date, { sex: r.sex });
        const minor = Boolean(r.birth_date) && isMinor(r.birth_date);
        return {
          ...r,
          matches,
          minor,
          age: r.birth_date ? ageOn(r.birth_date) : null,
          // Представитель уже заведён — значит, это второй ребёнок: новый логин
          // не появится, участник добавится к существующему доступу.
          guardianKnown: minor && Boolean(guardianByEmail(db, r.guardian_email)),
        };
      }),
      decided: decidedRegistrations(db),
      // Подсказка для поля «привязать к другому игроку»: подсказка совпадений ловит не
      // всё (карточку могли завести с опечаткой), а решает всё равно человек.
      players: db.prepare('SELECT id, full_name, city FROM players WHERE anonymized_at IS NULL ORDER BY full_name').all(),
      mail: outboxSummary(db),
      mailLog: recentMail(db, 10),
      sexRu: { M: 'муж.', F: 'жен.' },
    });
  });

  app.post(
    '/admin/registrations/:id/approve',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      // Пусто -> заводим нового игрока; указан игрок -> привязываем заявку к
      // существующему (секретарь ввёл человека раньше). Игрок приходит из списка
      // совпадений (link_player_id) или из поля с поиском по всей базе (link_player:
      // «#12» или «Фамилия Имя Отчество (Город)») — 01.12.2026, когда подсказка не нашла
      // карточку и привязать заявку было нельзя.
      const fromList = String(req.body.link_player_id || '').trim();
      const typed = String(req.body.link_player || '').trim();
      let playerId = fromList ? intAtLeast(fromList, 'Игрок для привязки') : null;
      if (typed) {
        const found = resolvePlayer(db, typed, { ValidationError });
        if (!found) throw new ValidationError(`Игрок «${typed}» не найден: выберите его из подсказки или введите «#номер».`);
        if (playerId !== null && playerId !== found) {
          throw new ValidationError('Указаны два разных игрока для привязки — оставьте одного: в списке или в поле поиска.');
        }
        playerId = found;
      }
      let out;
      try {
        out = approveRegistration(db, id, { playerId, userId: actorId(req) });
      } catch (err) {
        throw new ValidationError(err.message);
      }
      const reg = out.registration;
      const letter = mailApproved({ fullName: reg.full_name, statusUrl: statusUrlFor(req, reg.status_token) });
      queueMail(db, { to: reg.email, kind: 'registration.approved', ...letter });

      // ЛИЧНЫЙ КАБИНЕТ открывается здесь же: аккаунт создаётся без пароля, а
      // пароль задаётся по одноразовой ссылке. Пароль за человека мы не
      // придумываем и по почте не отправляем.
      //
      // ДЛЯ НЕСОВЕРШЕННОЛЕТНЕГО кабинет заводится на РЕБЁНКА, но БЕЗ почты и
      // без пароля: входит представитель своим логином. Ссылка установки
      // пароля уходит ЕМУ и только если пароля у него ещё нет — второй ребёнок
      // той же матери не заводит второй логин и не сбрасывает ей пароль.
      const host = `${req.protocol}://${req.get('host')}`;
      let account;
      try {
        account = createAccount(db, {
          playerId: out.playerId,
          email: out.guardian ? null : reg.email,
          consentBasis: out.guardian ? 'representative' : 'self',
        });
      } catch (err) {
        if (err.code === 'ACCOUNT_EMAIL_TAKEN') throw new ValidationError(err.message);
        throw err;
      }

      if (out.guardian) {
        // Приглашение — только НОВОМУ представителю. Второй ребёнок той же
        // матери не должен перевыпускать ей токен: это убило бы ссылку из
        // первого письма, по которой она, может быть, как раз идёт.
        if (out.guardianCreated && !out.guardian.password_hash) {
          const token = issueGuardianResetToken(db, out.guardian.id);
          const invite = mailGuardianInvite({
            childName: reg.full_name,
            setUrl: `${host}/cabinet/reset/g/${token}`,
          });
          queueMail(db, { to: out.guardian.email, kind: 'cabinet.guardian.invite', ...invite });
        } else {
          const note = mailGuardianWardAdded({ childName: reg.full_name });
          queueMail(db, { to: out.guardian.email, kind: 'cabinet.guardian.ward', ...note });
        }
      } else if (!account.password_hash) {
        const token = issueResetToken(db, account.id);
        const invite = mailCabinetInvite({
          fullName: reg.full_name,
          setUrl: `${host}/cabinet/reset/${token}`,
        });
        queueMail(db, { to: account.email, kind: 'cabinet.invite', ...invite });
      } else {
        // Пароль у человека уже есть: он законный представитель и входит тем же
        // адресом. Второй пароль ему не нужен — нужен только факт.
        const note = mailCabinetLinked({ fullName: reg.full_name });
        queueMail(db, { to: account.email, kind: 'cabinet.linked', ...note });
      }
      flushOutbox(db).catch((err) => console.error('[почта] разбор очереди упал', err));
      logAction(db, actorId(req), 'registration.approve', id, {
        player_id: out.playerId,
        created_player: out.created,
        name_completed_from: out.nameBefore,
        minor: Boolean(out.guardian),
        guardian_created: out.guardianCreated,
      });
      flash(
        req,
        res,
        'ok',
        out.created
          ? `Заявка одобрена, игрок «${reg.full_name}» заведён.`
          : `Заявка одобрена и привязана к существующему игроку #${out.playerId}.` +
            (out.nameBefore
              ? ` ФИО в карточке дополнено: «${out.nameBefore}» → «${reg.full_name}». Пересчитайте рейтинг, чтобы оно обновилось в таблице.`
              : ''),
        '/admin/registrations',
      );
    }),
  );

  app.post(
    '/admin/registrations/:id/reject',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const reason = str(req.body.reason, 'Причина', { max: 300, required: false });
      let reg;
      try {
        reg = rejectRegistration(db, id, { reason, userId: actorId(req) });
      } catch (err) {
        throw new ValidationError(err.message);
      }
      const letter = mailRejected({
        fullName: reg.full_name,
        reason,
        statusUrl: statusUrlFor(req, reg.status_token),
      });
      queueMail(db, { to: reg.email, kind: 'registration.rejected', ...letter });
      flushOutbox(db).catch((err) => console.error('[почта] разбор очереди упал', err));
      logAction(db, actorId(req), 'registration.reject', id, { reason });
      flash(req, res, 'ok', 'Заявка отклонена, уведомление поставлено в очередь.', '/admin/registrations');
    }),
  );

  // Повторная отправка застрявших писем — ручная кнопка. Автоматической
  // бесконечной ретрай-петли нет намеренно: чинить обычно надо SMTP, а не долбить.
  app.post(
    '/admin/registrations/mail/retry',
    requireRole(...DATA_ROLES),
    limitWrites,
    (req, res, next) => {
      db.prepare("UPDATE mail_outbox SET status = 'queued', attempts = 0 WHERE status = 'failed'").run();
      flushOutbox(db)
        .then((stat) => {
          logAction(db, actorId(req), 'mail.retry', null, stat);
          flash(req, res, 'ok', `Отправлено: ${stat.sent}, осталось в очереди: ${stat.pending}.`, '/admin/registrations');
        })
        .catch(next);
    },
  );

  // Снять с очереди неотправленные. Досылать их обычно нельзя: одноразовые
  // ссылки прожили 24 часа, адреса бывают мёртвыми, а письма о статусе давно
  // устарели. Удаляются ТОЛЬКО failed — queued ещё в работе, sent — история.
  // Факт и число — в журнал действий, чтобы «куда делись письма» имело ответ.
  app.post(
    '/admin/registrations/mail/discard',
    requireRole(...DATA_ROLES),
    limitWrites,
    (req, res) => {
      const info = db.prepare("DELETE FROM mail_outbox WHERE status = 'failed'").run();
      logAction(db, actorId(req), 'mail.discard', null, { deleted: info.changes });
      flash(req, res, 'ok', `Снято с очереди неотправленных писем: ${info.changes}.`, '/admin/registrations');
    },
  );

  // --- заявки «провести турнир» -------------------------------------------
  const requestStatusUrl = (req, token) =>
    `${req.protocol}://${req.get('host')}/tournament-request/status/${token}`;

  // АНКЕТЫ ТРЕНЕРОВ (08.09.2026): согласие по ст. 10.1 собрано формой на сайте.
  // Одобрение создаёт карточку ТОЛЬКО из отмеченных полей и проставляет основание
  // публикации «согласие через сайт от <дата>» — вручную его вводить не нужно.
  // Два реестра — один экран и одни правила, различаются таблица и набор полей.
  for (const [key, cfg] of [
    ['coach-applications', { registry: REGISTRIES.coaches, title: 'Анкеты тренеров', who: 'Тренер' }],
    ['referee-applications', { registry: REGISTRIES.referees, title: 'Анкеты судей', who: 'Судья' }],
  ]) {
    app.get(`/admin/${key}`, requireRole(...DATA_ROLES), (req, res) => {
      res.render('admin/coach-applications', {
        title: `${cfg.title} — админка ФТСО`,
        heading: cfg.title,
        basePath: `/admin/${key}`,
        pending: listApplications(db, 'pending', cfg.registry),
        decided: [
          ...listApplications(db, 'approved', cfg.registry),
          ...listApplications(db, 'rejected', cfg.registry),
        ].slice(0, 30),
        fields: cfg.registry.fields,
      });
    });

    app.post(
      `/admin/${key}/:id/approve`,
      requireRole(...DATA_ROLES),
      limitWrites,
      guard((req, res) => {
        const id = intAtLeast(req.params.id, 'id');
        const { coachId, basis } = approveApplication(db, id, req.session.user.id, cfg.registry);
        logAction(db, req.session.user.id, `${key}.approve`, id, { id: coachId, basis });
        flash(req, res, 'ok', `${cfg.who} добавлен в реестр (#${coachId}), основание: ${basis}.`, `/admin/${key}`);
      }),
    );

    app.post(
      `/admin/${key}/:id/reject`,
      requireRole(...DATA_ROLES),
      limitWrites,
      guard((req, res) => {
        const id = intAtLeast(req.params.id, 'id');
        rejectApplication(db, id, req.session.user.id, req.body.reason, cfg.registry);
        logAction(db, req.session.user.id, `${key}.reject`, id, null);
        flash(req, res, 'ok', 'Анкета отклонена.', `/admin/${key}`);
      }),
    );
  }

  app.get('/admin/tournament-requests', requireRole(...DATA_ROLES), (req, res) => {
    res.render('admin/tournament-requests', {
      title: 'Заявки на турниры — админка ФТСО',
      pending: pendingRequests(db).map((r) => ({ ...r, files: requestFiles(db, r.id) })),
      decided: decidedRequests(db),
      ageRangeLabel,
    });
  });

  /**
   * ОТДАЧА приложенного документа. Только за логином и только через наш
   * маршрут: файлы лежат вне webroot, статикой не раздаются, и отдаются как
   * attachment — см. lib/uploads.mjs.
   */
  app.get('/admin/files/:id', requireRole(...DATA_ROLES), (req, res, next) => {
    const id = intAtLeast(req.params.id, 'id');
    const row = uploadById(db, id);
    if (!row) return next();
    if (!sendUpload(res, row, config.upload.dir)) return next();
  });

  app.post(
    '/admin/tournament-requests/:id/approve',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      let out;
      try {
        out = approveRequest(db, id, { userId: actorId(req) });
      } catch (err) {
        throw new ValidationError(err.message);
      }
      const r = out.request;
      // Документы переезжают с заявки на САМ турнир: заявку однажды вычистит
      // срок хранения, а положение турнира в календаре должно остаться.
      attachRequestFiles(db, id, out.tournamentId);
      const letter = mailTournamentApproved({
        organizer: r.organizer,
        name: r.name,
        statusUrl: requestStatusUrl(req, r.status_token),
        docsFrom: entryOpens(db.prepare('SELECT category, start_date, end_date FROM tournaments WHERE id = ?').get(out.tournamentId)),
      });
      queueMail(db, { to: r.email, kind: 'tournament.approved', ...letter });
      flushOutbox(db).catch((err) => console.error('[почта] разбор очереди упал', err));
      logAction(db, actorId(req), 'tournament_request.approve', id, {
        tournament_id: out.tournamentId,
      });
      flash(
        req,
        res,
        'ok',
        `Турнир «${r.name}» согласован и добавлен в календарь (#${out.tournamentId}). ` +
          'Это его страница результатов — сюда вносится протокол после игр.',
        // Ускорение ввода п. 5: одобрение сразу открывает форму результатов турнира.
        `/admin/tournaments/${out.tournamentId}/results`,
      );
    }),
  );

  app.post(
    '/admin/tournament-requests/:id/reject',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const reason = str(req.body.reason, 'Причина', { max: 300, required: false });
      let r;
      try {
        r = rejectRequest(db, id, { reason, userId: actorId(req) });
      } catch (err) {
        throw new ValidationError(err.message);
      }
      const letter = mailTournamentRejected({
        organizer: r.organizer,
        name: r.name,
        reason,
        statusUrl: requestStatusUrl(req, r.status_token),
      });
      queueMail(db, { to: r.email, kind: 'tournament.rejected', ...letter });
      flushOutbox(db).catch((err) => console.error('[почта] разбор очереди упал', err));
      logAction(db, actorId(req), 'tournament_request.reject', id, { reason });
      flash(req, res, 'ok', 'Заявка отклонена, уведомление поставлено в очередь.', '/admin/tournament-requests');
    }),
  );

  // --- турниры ------------------------------------------------------------
  app.get('/admin/tournaments', requireRole(...DATA_ROLES), (req, res) => {
    res.render('admin/tournaments', {
      title: 'Турниры — админка ФТСО',
      tournaments: db
        .prepare(
          `SELECT t.*, (SELECT COUNT(*) FROM results r WHERE r.tournament_id = t.id) AS entries
             FROM tournaments t ORDER BY t.end_date DESC`,
        )
        .all(),
      categories: CATEGORIES,
      categoryRu: CATEGORY_RU,
      kindRu: TOURNAMENT_KIND_RU,
      formatRu: TOURNAMENT_FORMAT_RU,
      ages: TOURNAMENT_AGES,
      agePresets: AGE_LIMIT_PRESETS,
      ratingGroupRu: RATING_GROUP_RU,
      sexRu: TOURNAMENT_SEX_RU,
      venues: db.prepare("SELECT name, city FROM courts ORDER BY name").all(),
    });
  });

  // ИМПОРТ ТУРНИРА ИЗ ТЕКСТА (06.09.2026): переписанный протокол → турнир черновиком целиком.
  // Список турниров для выбора «дописать в существующий» (17.09.2026).
  const importTargets = () => db.prepare('SELECT id, name, start_date, end_date FROM tournaments ORDER BY COALESCE(end_date, start_date) DESC, id DESC LIMIT 100').all();
  app.get('/admin/tournaments/import', requireRole(...DATA_ROLES), (req, res) => {
    res.render('admin/tournament-import', { title: 'Импорт турнира из текста — админка ФТСО', report: null, text: '', targets: importTargets(), into: '', overwrite: false });
  });
  app.post(
    '/admin/tournaments/import',
    requireRole(...DATA_ROLES),
    limitWrites,
    (req, res, next) => {
      const text = String(req.body.text || '').slice(0, 60000);
      const into = /^\d+$/.test(String(req.body.into || '')) ? Number(req.body.into) : null;
      const overwrite = req.body.overwrite === '1';
      try {
        const report = importTournament(db, text, { userId: actorId(req), tournamentId: into, overwrite });
        logAction(db, actorId(req), report.appended ? 'tournament.import.append' : 'tournament.import', report.tournamentId, { sections: report.sections.length, players: report.players_created_count, warnings: report.warnings.length, fixed: report.sections.reduce((n, x) => n + (x.fixed || 0), 0), overwrite });
        res.render('admin/tournament-import', { title: 'Импорт турнира — готово — админка ФТСО', report, text, targets: importTargets(), into: into || '', overwrite });
      } catch (err) {
        if (err instanceof ValidationError) return res.status(400).render('admin/tournament-import', { title: 'Импорт турнира — ошибка — админка ФТСО', report: { error: err.message }, text, targets: importTargets(), into: into || '', overwrite });
        return next(err);
      }
    },
  );

  // ПЛАШКА «САЙТ В РАЗРАБОТКЕ»: авто / всегда / выключить (решение владельца 06.09.2026).
  app.post(
    '/admin/dev-notice',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      // Только вручную: «висит» либо «снята». Автоматики нет — решение владельца 06.09.2026.
      const mode = req.body.mode === 'off' ? 'off' : 'on';
      db.prepare("INSERT INTO site_settings (key, value, updated_at) VALUES ('dev_notice', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(mode);
      logAction(db, actorId(req), 'site.dev_notice', null, { mode });
      flash(req, res, 'ok', mode === 'off' ? 'Плашка снята — на сайте её больше нет.' : 'Плашка показывается на всех публичных страницах.', '/admin');
    }),
  );

  // Опубликовать / снять с публикации — одной кнопкой в строке.
  app.post(
    '/admin/tournaments/:id/publish',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const on = req.body.value === '1' ? 1 : 0;
      const info = db.prepare('UPDATE tournaments SET is_published = ? WHERE id = ?').run(on, id);
      if (!info.changes) throw new ValidationError('Турнир не найден');
      logAction(db, actorId(req), on ? 'tournament.publish' : 'tournament.unpublish', id, null);
      if (on) postInBackground(db, config, actorId(req), 'tournament.publish', tournamentPost(db, req, id, '🎾 Турнир в календаре:'));
      flash(req, res, 'ok', on ? 'Турнир опубликован — виден в календаре и на сайте.' : 'Турнир снят с публикации — черновик, виден только здесь.', '/admin/tournaments');
    }),
  );

  // «НЕ СОСТОЯЛСЯ» ставит ежедневная проверка (lib/tournament-day.mjs); если турнир всё-таки
  // прошёл, секретарь снимает метку — 'confirmed', и проверка её больше не поставит.
  app.post(
    '/admin/tournaments/:id/held',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const info = db.prepare("UPDATE tournaments SET held_status = 'confirmed' WHERE id = ?").run(id);
      if (!info.changes) throw new ValidationError('Турнир не найден');
      logAction(db, actorId(req), 'tournament.held.confirm', id, null);
      flash(req, res, 'ok', 'Метка «не состоялся» снята.', '/admin/tournaments');
    }),
  );

  app.post(
    '/admin/tournaments',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const data = tournamentInput(req.body);
      // «Сохранить черновик» / «Опубликовать» — две кнопки одной формы (поле action);
      // без action (старые формы, тесты) — опубликован, как было до 06.09.2026.
      const published = req.body.action === 'draft' ? 0 : 1;
      const info = db
        .prepare('INSERT INTO tournaments (name, end_date, category, city, start_date, kind, format, age_group, age_min, age_max, sex, venue, organizer, organizer_contact, fee, entry_deadline, is_published, rating_group) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.name, data.end_date, data.category, data.city, data.start_date, data.kind, data.format, data.age_group, data.age_min, data.age_max, data.sex, data.venue, data.organizer, data.organizer_contact, data.fee, data.entry_deadline, published, data.rating_group);
      logAction(db, actorId(req), 'tournament.create', info.lastInsertRowid, data);
      if (published) postInBackground(db, config, actorId(req), 'tournament.publish', tournamentPost(db, req, Number(info.lastInsertRowid), '🎾 Турнир в календаре:'));
      flash(req, res, 'ok', published ? `Турнир «${data.name}» опубликован.` : `Черновик «${data.name}» сохранён — виден только в админке.`, '/admin/tournaments');
    }),
  );

  app.post(
    '/admin/tournaments/:id/update',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const data = tournamentInput(req.body);
      // action: draft — сохранить черновиком, publish — сохранить и опубликовать, иначе — не менять статус.
      const pub = req.body.action === 'publish' ? 1 : req.body.action === 'draft' ? 0 : null;
      const info = db
        .prepare('UPDATE tournaments SET name = ?, end_date = ?, category = ?, city = ?, start_date = ?, kind = ?, format = ?, age_group = ?, age_min = ?, age_max = ?, sex = ?, venue = ?, organizer = ?, organizer_contact = ?, fee = ?, entry_deadline = ?, is_published = COALESCE(?, is_published), rating_group = ? WHERE id = ?')
        .run(data.name, data.end_date, data.category, data.city, data.start_date, data.kind, data.format, data.age_group, data.age_min, data.age_max, data.sex, data.venue, data.organizer, data.organizer_contact, data.fee, data.entry_deadline, pub, data.rating_group, id);
      if (!info.changes) throw new ValidationError('Турнир не найден');
      logAction(db, actorId(req), 'tournament.update', id, data);
      flash(req, res, 'ok', 'Турнир обновлён.', '/admin/tournaments');
    }),
  );

  app.post(
    '/admin/tournaments/:id/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      db.prepare('DELETE FROM tournaments WHERE id = ?').run(id);
      logAction(db, actorId(req), 'tournament.delete', id, null);
      flash(req, res, 'ok', 'Турнир удалён.', '/admin/tournaments');
    }),
  );

  // --- результаты и матчи турнира ----------------------------------------
  const renderResults = (req, res, next, extra = {}) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    const id = Number(req.params.id);
    const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
    if (!tournament) return next();
    res.render('admin/results', {
      title: `Результаты: ${tournament.name} — админка ФТСО`,
      tournament,
      bulk: null,
      groups: listGroups(db, id),
      brackets: listBrackets(db, id),
      bracketSizes: BRACKET_SIZES,
      judges: db.prepare("SELECT id, label, expires_at, created_at, revoked_at FROM judge_tokens WHERE tournament_id = ? ORDER BY id DESC").all(id),
      judge: req.session && req.session.judge ? req.session.judge : null,
      ...extra,
      players: db.prepare('SELECT id, full_name, city FROM players ORDER BY full_name').all(),
      results: db
        .prepare(
          `SELECT r.id, r.place, p.full_name, p.city
             FROM results r JOIN players p ON p.id = r.player_id
            WHERE r.tournament_id = ? ORDER BY r.place`,
        )
        .all(id),
      matches: db
        .prepare(
          `SELECT m.id, m.score, m.played_on, m.kind, w.full_name AS winner, l.full_name AS loser
             FROM matches m
             JOIN players w ON w.id = m.winner_player_id
             JOIN players l ON l.id = m.loser_player_id
            WHERE m.tournament_id = ? ORDER BY m.id`,
        )
        .all(id),
      maxParticipants: config.rating.maxParticipants,
      drawSizes: drawSizeRows(id, tournament.rating_group, tournament.category),
      ratingGroupRu: RATING_GROUP_RU,
    });
  };

  /**
   * СЕТКИ ТУРНИРА ДЛЯ РЕЙТИНГА: по строке на каждую сетку, где есть места — разряд × пол
   * (микст — общий). Размер у всех один — по категории турнира (решение Алекса 18.10.2026),
   * поэтому таблица только показывает его и очки за 1 место — проверить себя.
   */
  const SEX_KEY_RU = { M: 'юноши / мужчины', F: 'девушки / женщины', X: 'микст', '*': 'все' };
  const DISC_RU_ADMIN = { single: 'одиночный', double: 'парный', mixed: 'микст' };
  function drawSizeRows(tournamentId, group, category) {
    const size = drawSizeFromCategory(category);
    return db
      .prepare(
        `SELECT r.discipline, CASE WHEN r.discipline = 'mixed' THEN 'X' ELSE COALESCE(p.sex, '*') END AS sex, COUNT(*) AS n
           FROM results r JOIN players p ON p.id = r.player_id
          WHERE r.tournament_id = ? GROUP BY 1, 2 ORDER BY 1, 2`,
      )
      .all(tournamentId)
      .map((r) => ({
        label: `${DISC_RU_ADMIN[r.discipline]} · ${SEX_KEY_RU[r.sex] || r.sex}`,
        results: r.n,
        size,
        category,
        winPoints: pointsFor({ group: group || 'adult', drawSize: size, place: 1, pair: r.discipline !== 'single' }),
      }));
  }

  app.get('/admin/tournaments/:id/results', requireRole(...DATA_ROLES), (req, res, next) => renderResults(req, res, next));

  // КРУГОВЫЕ ГРУППЫ (сетка, слой 1): группа → участники → счёт в клетках → места.
  const groupOf = (tournamentId, gid) => {
    const g = db.prepare('SELECT id, name, kind, discipline FROM tournament_groups WHERE id = ? AND tournament_id = ?').get(gid, tournamentId);
    if (!g) throw new ValidationError('Группа не найдена');
    return g;
  };
  const resultsBack = (id) => `/admin/tournaments/${id}/results#groups`;

  app.post(
    '/admin/tournaments/:id/groups',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      if (!db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tournamentId)) throw new ValidationError('Турнир не найден');
      const name = str(req.body.name, 'Название группы', { max: 40 });
      // Разряд в форме один список: одиночный / парный / микст. Микст ИГРАЕТСЯ парами
      // (kind='double'), а зачёт у него свой (discipline='mixed').
      const disc = ['single', 'double', 'mixed'].includes(req.body.kind) ? req.body.kind : 'single';
      const kind = disc === 'single' ? 'single' : 'double';
      try {
        const info = db.prepare('INSERT INTO tournament_groups (tournament_id, name, kind, discipline) VALUES (?, ?, ?, ?)').run(tournamentId, name, kind, disc);
        logAction(db, actorId(req), 'group.create', tournamentId, { group: Number(info.lastInsertRowid), name, kind, discipline: disc });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) throw new ValidationError(`Группа «${name}» уже есть`);
        throw err;
      }
      flash(req, res, 'ok', `Группа «${name}» создана — добавьте участников.`, resultsBack(tournamentId));
    }),
  );

  app.post(
    '/admin/tournaments/:id/groups/:gid/members',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const g = groupOf(tournamentId, intAtLeast(req.params.gid, 'Группа'));
      const playerId = resolvePlayer(db, req.body.player, { ValidationError });
      if (!playerId) throw new ValidationError(`Игрок «${String(req.body.player || '').trim()}» не найден — заведите его в «Игроках» или через форму результата`);
      const n = db.prepare('SELECT COUNT(*) AS n FROM tournament_group_members WHERE group_id = ?').get(g.id).n;
      if (n >= 16) throw new ValidationError('В группе не больше 16 участников');
      assertAgeAllowed(db, tournamentId, [playerId], { ValidationError });
      const dup = db.prepare('INSERT OR IGNORE INTO tournament_group_members (group_id, player_id, seed) VALUES (?, ?, ?)').run(g.id, playerId, n + 1);
      if (!dup.changes) throw new ValidationError('Этот игрок уже в группе');
      logAction(db, actorId(req), 'group.member.add', tournamentId, { group: g.id, playerId });
      flash(req, res, 'ok', 'Участник добавлен.', resultsBack(tournamentId));
    }),
  );

  app.post(
    '/admin/tournaments/:id/groups/:gid/members/:pid/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const g = groupOf(tournamentId, intAtLeast(req.params.gid, 'Группа'));
      const pid = intAtLeast(req.params.pid, 'Игрок');
      // Его матчи в группе остаются в базе (это сыгранные матчи), убираем только из состава.
      db.prepare('DELETE FROM tournament_group_members WHERE group_id = ? AND player_id = ?').run(g.id, pid);
      logAction(db, actorId(req), 'group.member.delete', tournamentId, { group: g.id, playerId: pid });
      flash(req, res, 'ok', 'Участник убран из группы.', resultsBack(tournamentId));
    }),
  );

  app.post(
    '/admin/tournaments/:id/groups/:gid/cell',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const g = groupOf(tournamentId, intAtLeast(req.params.gid, 'Группа'));
      const a = intAtLeast(req.body.a, 'Игрок строки'); const b = intAtLeast(req.body.b, 'Игрок столбца');
      const inGroup = db.prepare('SELECT COUNT(*) AS n FROM tournament_group_members WHERE group_id = ? AND player_id IN (?, ?)').get(g.id, a, b).n;
      if (inGroup !== 2) throw new ValidationError('Оба игрока должны быть в группе');
      const out = setCell(db, tournamentId, g, a, b, req.body.score);
      logAction(db, actorId(req), out.cleared ? 'group.cell.clear' : 'group.cell.set', tournamentId, { group: g.id, a, b, ...out });
      flash(req, res, 'ok', out.cleared ? 'Клетка очищена.' : 'Счёт записан.', resultsBack(tournamentId));
    }),
  );

  app.post(
    '/admin/tournaments/:id/groups/:gid/places',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const g = groupOf(tournamentId, intAtLeast(req.params.gid, 'Группа'));
      const n = writeGroupPlaces(db, tournamentId, g);
      logAction(db, actorId(req), 'group.places', tournamentId, { group: g.id, count: n });
      flash(req, res, 'ok', `Места группы «${g.name}» записаны в результаты: ${n}. Внесли всё — пересчитайте рейтинг.`, `/admin/tournaments/${tournamentId}/results`);
    }),
  );

  app.post(
    '/admin/tournaments/:id/groups/:gid/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const g = groupOf(tournamentId, intAtLeast(req.params.gid, 'Группа'));
      db.prepare('DELETE FROM tournament_groups WHERE id = ?').run(g.id);
      logAction(db, actorId(req), 'group.delete', tournamentId, { group: g.id });
      flash(req, res, 'ok', `Группа «${g.name}» удалена (сыгранные матчи остались).`, resultsBack(tournamentId));
    }),
  );

  // ОЛИМПИЙКА (сетка, слой 2).
  const bracketBack = (id) => `/admin/tournaments/${id}/results#brackets`;
  const bracketRoute = (path, fn) => app.post(path, requireRole(...DATA_ROLES), limitWrites, guard((req, res) => {
    const tournamentId = intAtLeast(req.params.id, 'Турнир');
    if (!db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tournamentId)) throw new ValidationError('Турнир не найден');
    const msg = fn(req, tournamentId);
    flash(req, res, 'ok', msg, bracketBack(tournamentId));
  }));
  bracketRoute('/admin/tournaments/:id/brackets', (req, tid) => {
    const name = str(req.body.name, 'Название сетки', { max: 40 });
    // Тот же список, что у групп: микст играется парами, а место пишется в разряд «микст».
    const disc = ['single', 'double', 'mixed'].includes(req.body.kind) ? req.body.kind : 'single';
    const kind = disc === 'single' ? 'single' : 'double';
    const size = Number(req.body.size);
    if (!BRACKET_SIZES.includes(size)) throw new ValidationError('Размер сетки: 4, 8, 16 или 32');
    try {
      const info = db.prepare('INSERT INTO tournament_brackets (tournament_id, name, kind, discipline, size) VALUES (?, ?, ?, ?, ?)').run(tid, name, kind, disc, size);
      logAction(db, actorId(req), 'bracket.create', tid, { bracket: Number(info.lastInsertRowid), name, kind, size });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) throw new ValidationError(`Сетка «${name}» уже есть`);
      throw err;
    }
    return `Сетка «${name}» на ${size} создана — посейте участников.`;
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/seed', (req, tid) => {
    const bid = intAtLeast(req.params.bid, 'Сетка');
    const kind = db.prepare('SELECT kind FROM tournament_brackets WHERE id = ? AND tournament_id = ?').get(bid, tid)?.kind || 'single';
    const { playerId, partnerId } = resolveEntrant(db, req.body.player, kind);
    const b = seed(db, tid, bid, intAtLeast(req.body.position, 'Позиция'), playerId, partnerId);
    logAction(db, actorId(req), 'bracket.seed', tid, { bracket: b.id, playerId, partnerId, position: Number(req.body.position) });
    return partnerId ? 'Пара посеяна.' : 'Посеян.';
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/unseed', (req, tid) => {
    const b = unseed(db, tid, intAtLeast(req.params.bid, 'Сетка'), intAtLeast(req.body.position, 'Позиция'));
    logAction(db, actorId(req), 'bracket.unseed', tid, { bracket: b.id, position: Number(req.body.position) });
    return 'Слот освобождён.';
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/decide', (req, tid) => {
    const out = decide(db, tid, intAtLeast(req.params.bid, 'Сетка'), Number(req.body.r), Number(req.body.k), req.body.score);
    logAction(db, actorId(req), 'bracket.decide', tid, { bracket: Number(req.params.bid), r: Number(req.body.r), k: Number(req.body.k), ...out });
    return out.bye ? 'Проход без игры записан.' : 'Итог пары записан.';
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/undo', (req, tid) => {
    undo(db, tid, intAtLeast(req.params.bid, 'Сетка'), Number(req.body.r), Number(req.body.k));
    logAction(db, actorId(req), 'bracket.undo', tid, { bracket: Number(req.params.bid), r: Number(req.body.r), k: Number(req.body.k) });
    return 'Итог пары отменён.';
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/places', (req, tid) => {
    const n = bracketPlaces(db, tid, intAtLeast(req.params.bid, 'Сетка'));
    logAction(db, actorId(req), 'bracket.places', tid, { bracket: Number(req.params.bid), count: n });
    if (db.prepare('SELECT is_published FROM tournaments WHERE id = ?').get(tid)?.is_published) {
      const top = db.prepare('SELECT r.place, p.full_name FROM results r JOIN players p ON p.id = r.player_id WHERE r.tournament_id = ? AND r.place <= 3 ORDER BY r.place, p.full_name').all(tid);
      const post = tournamentPost(db, req, tid, '🏆 Итоги:');
      if (post && top.length) postInBackground(db, config, actorId(req), 'results', { ...post, text: `${post.text}\n${top.map((r) => `${r.place}. ${r.full_name}`).join('\n')}`, button: 'Сетка и результаты' });
    }
    return `Места по сетке записаны в результаты: ${n}. Внесли всё — пересчитайте рейтинг.`;
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/seed-from-groups', (req, tid) => {
    const out = seedFromGroups(db, tid, intAtLeast(req.params.bid, 'Сетка'), Number(req.body.per_group || 2));
    logAction(db, actorId(req), 'bracket.seed_from_groups', tid, { bracket: Number(req.params.bid), ...out });
    return `Посеяно из ${out.groups} групп: ${out.seeded} игроков.`;
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/places-with-groups', (req, tid) => {
    const out = placesWithGroups(db, tid, intAtLeast(req.params.bid, 'Сетка'));
    logAction(db, actorId(req), 'bracket.places_with_groups', tid, { bracket: Number(req.params.bid), ...out });
    return `Места записаны: по сетке ${out.bracket}, не вышедшие из групп ${out.rest}. Внесли всё — пересчитайте рейтинг.`;
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/seed-by-rating', (req, tid) => {
    const out = seedByRating(db, tid, intAtLeast(req.params.bid, 'Сетка'), req.body.players);
    logAction(db, actorId(req), 'bracket.seed_by_rating', tid, { bracket: Number(req.params.bid), ...out });
    return `Посеяно по рейтингу: ${out.seeded} (с рейтингом ${out.rated}, без — ${out.unrated}, они в конце). Проверьте и поправьте при необходимости.`;
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/swap', (req, tid) => {
    swapSeeds(db, tid, intAtLeast(req.params.bid, 'Сетка'), Number(req.body.p1), Number(req.body.p2));
    logAction(db, actorId(req), 'bracket.swap', tid, { bracket: Number(req.params.bid), p1: Number(req.body.p1), p2: Number(req.body.p2) });
    return 'Позиции поменяны местами.';
  });
  bracketRoute('/admin/tournaments/:id/brackets/:bid/delete', (req, tid) => {
    const bid = intAtLeast(req.params.bid, 'Сетка');
    const info = db.prepare('DELETE FROM tournament_brackets WHERE id = ? AND tournament_id = ?').run(bid, tid);
    if (!info.changes) throw new ValidationError('Сетка не найдена');
    logAction(db, actorId(req), 'bracket.delete', tid, { bracket: bid });
    return 'Сетка удалена (сыгранные матчи остались).';
  });

  // СЕТКА/ПРОТОКОЛ/ПЕЧАТЬ ДЛЯ АДМИНКИ — любые турниры, включая черновики (замер агента 06.09:
  // секретарь ведёт турнир черновиком до публикации, витринные адреса отдавали 404).
  mountTournamentSheets(app, { db, prefix: '/admin/tournaments', publishedOnly: false, erasedLabel: ERASED_LABEL, middlewares: [requireRole(...DATA_ROLES)] });

  // СУДЬЯ ТУРНИРА: временная ссылка (72 часа после завершения турнира, не меньше 3 дней от выдачи),
  // показывается один раз; отзыв — кнопкой. Судья входит по /judge/<token>.
  app.post(
    '/admin/tournaments/:id/judges',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      if (res.locals.judgeMode) throw new ValidationError('Судья не может выдавать ссылки');
      const tid = intAtLeast(req.params.id, 'Турнир');
      const t = db.prepare('SELECT id, name, end_date FROM tournaments WHERE id = ?').get(tid);
      if (!t) throw new ValidationError('Турнир не найден');
      const label = str(req.body.label, 'Подпись', { max: 80, required: false }) || 'судья';
      const token = randomBytes(24).toString('base64url');
      const byEnd = new Date(`${t.end_date}T23:59:59Z`).getTime() + 3 * 864e5;
      const min = Date.now() + 3 * 864e5;
      const expires = new Date(Math.max(byEnd, min)).toISOString();
      db.prepare('INSERT INTO judge_tokens (tournament_id, token, label, expires_at, created_by) VALUES (?, ?, ?, ?, ?)').run(tid, token, label, expires, actorId(req));
      logAction(db, actorId(req), 'judge.link.create', tid, { label, expires });
      flash(req, res, 'ok', `Ссылка для «${label}» — действует до ${expires.slice(0, 10)}, сообщите лично; больше не покажется.`, `/admin/tournaments/${tid}/results#judges`, `${req.protocol}://${req.get('host')}/judge/${token}`);
    }),
  );
  app.post(
    '/admin/tournaments/:id/judges/:jid/revoke',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      if (res.locals.judgeMode) throw new ValidationError('Судья не может отзывать ссылки');
      const tid = intAtLeast(req.params.id, 'Турнир'); const jid = intAtLeast(req.params.jid, 'Ссылка');
      const info = db.prepare("UPDATE judge_tokens SET revoked_at = datetime('now') WHERE id = ? AND tournament_id = ? AND revoked_at IS NULL").run(jid, tid);
      if (!info.changes) throw new ValidationError('Ссылка не найдена или уже отозвана');
      logAction(db, actorId(req), 'judge.link.revoke', tid, { judge: jid });
      flash(req, res, 'ok', 'Ссылка судьи отозвана.', `/admin/tournaments/${tid}/results#judges`);
    }),
  );
  app.get('/judge/:token', (req, res, next) => {
    const row = db.prepare("SELECT j.id, j.tournament_id, j.expires_at, j.label FROM judge_tokens j WHERE j.token = ? AND j.revoked_at IS NULL").get(String(req.params.token || ''));
    if (!row || row.expires_at < new Date().toISOString()) return next(); // 404 — ссылка не годится
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.judge = { tournamentId: row.tournament_id, tokenId: row.id, expiresAt: row.expires_at, label: row.label };
      logAction(db, null, 'judge.enter', row.tournament_id, { judge: row.id });
      req.session.save(() => res.redirect(`/admin/tournaments/${row.tournament_id}/results`));
    });
  });
  app.post('/judge/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/'));
  });

  // ОБРАТНАЯ ЗАЛИВКА ПРОТОКОЛА (решение владельца 06.09.2026): секретарь скачал
  // protocol.xlsx, вписал счёт, загрузил — счёт разносится по группам (setCell) и
  // сеткам (decide) по техническому ключу строки. Пустой счёт — пропуск; уже
  // записанный итог пары сетки не перезаписывается (сначала «отменить»).
  app.post(
    '/admin/tournaments/:id/protocol/import',
    requireRole(...DATA_ROLES),
    limitWrites,
    async (req, res, next) => {
      const tournamentId = Number(req.params.id);
      const back = `/admin/tournaments/${tournamentId}/results`;
      try {
        if (!/^\d+$/.test(req.params.id) || !db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tournamentId)) throw new ValidationError('Турнир не найден');
        const { files } = await parseMultipart(req, { maxFiles: 1, maxFileBytes: 5 * 1024 * 1024 });
        const file = files.find((f) => f.field === 'file');
        if (!file) throw new ValidationError('Файл не выбран.');
        let rows;
        try { rows = file.buffer[0] === 0x50 && file.buffer[1] === 0x4b ? protoRowsFromXlsx(file.buffer) : rowsFromCsv(file.buffer); }
        catch (e) { throw new ValidationError(`Не удалось прочитать файл: ${e.message}`); }
        // Шапка таблицы — строка с колонкой «Код пары» (протокол ред. 06.09) или «Ключ» (старый).
        const hi = rows.findIndex((r) => r.some((c) => /^код пары|^ключ$/i.test(String(c || '').trim())));
        if (hi < 0) throw new ValidationError('Это не протокол сайта: нет колонки «Код пары». Скачайте протокол заново.');
        const head = rows[hi].map((c) => String(c || '').trim().toLowerCase());
        const iKey = head.findIndex((c) => /^код пары|^ключ$/.test(c));
        const iScore = head.findIndex((c) => /^счёт|^счет/.test(c));
        const iSets = [1, 2, 3].map((n) => head.findIndex((c) => c.startsWith(`${n}-й сет`)));
        const done = []; const errors = []; let skipped = 0;
        for (const r of rows.slice(hi + 1)) {
          const key = protocolKeyFromLabel(r[iKey]);
          // Счёт: «Счёт (итог)» либо сборка из колонок сетов.
          let score = iScore >= 0 ? String(r[iScore] || '').trim() : '';
          if (!score && iSets[0] >= 0) score = iSets.map((i) => (i >= 0 ? String(r[i] || '').trim() : '')).filter(Boolean).join(' ');
          if (!key) continue;
          if (!score) { skipped++; continue; }
          const m = /^([gb]):(\d+):(\d+):(\d+)$/.exec(key);
          if (!m) { errors.push(`${key}: ключ не разобран`); continue; }
          try {
            if (m[1] === 'g') {
              const g = db.prepare('SELECT id, name, kind, discipline FROM tournament_groups WHERE id = ? AND tournament_id = ?').get(Number(m[2]), tournamentId);
              if (!g) throw new ValidationError('группа не найдена');
              setCell(db, tournamentId, g, Number(m[3]), Number(m[4]), score);
            } else {
              const bid = Number(m[2]); const rr = Number(m[3]); const k = Number(m[4]);
              if (db.prepare('SELECT 1 FROM bracket_slots WHERE bracket_id = ? AND round = ? AND position = ?').get(bid, rr + 1, k)) { skipped++; continue; }
              decide(db, tournamentId, bid, rr, k, score);
            }
            done.push(key);
          } catch (e) { errors.push(`${(r[1] || key).replace(/\s*\(#\d+\)$/, '')} — ${(r[2] || '').replace(/\s*\(#\d+\)$/, '')}: ${e.message}`); }
        }
        logAction(db, actorId(req), 'protocol.import', tournamentId, { applied: done.length, skipped, errors: errors.length });
        const msg = `Протокол разобран: записано ${done.length}, пропущено (пусто или уже есть) ${skipped}${errors.length ? `; ошибки (${errors.length}): ${errors.slice(0, 5).join('; ')}${errors.length > 5 ? '…' : ''}` : ''}. Если сетка продвинулась — скачайте протокол заново для следующего круга.`;
        return flash(req, res, errors.length ? 'error' : 'ok', msg, back);
      } catch (err) {
        if (err instanceof ValidationError) return flash(req, res, 'error', err.message, back);
        return next(err);
      }
    },
  );

  // ИМПОРТ ИЗ ТАБЛИЦЫ (ускорение ввода, п. 2): xlsx/csv → строки «место игрок» →
  // тот же предпросмотр, что у массового ввода. Файл не сохраняется: он нужен
  // только чтобы заполнить текстовое поле; дальше секретарь жмёт «Сохранить всё».
  app.post(
    '/admin/tournaments/:id/results/import',
    requireRole(...DATA_ROLES),
    limitWrites,
    async (req, res, next) => {
      const tournamentId = Number(req.params.id);
      const back = `/admin/tournaments/${tournamentId}/results`;
      try {
        if (!/^\d+$/.test(req.params.id) || !db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tournamentId)) throw new ValidationError('Турнир не найден');
        const { files } = await parseMultipart(req, { maxFiles: 1, maxFileBytes: 5 * 1024 * 1024 });
        const file = files.find((f) => f.field === 'file');
        if (!file) throw new ValidationError('Файл не выбран.');
        const isZip = file.buffer.length > 4 && file.buffer[0] === 0x50 && file.buffer[1] === 0x4b;
        let rows;
        try {
          rows = isZip ? rowsFromXlsx(file.buffer) : rowsFromCsv(file.buffer);
        } catch (e) {
          throw new ValidationError(`Не удалось прочитать таблицу: ${e.message}. Нужен .xlsx или .csv с колонками «Место» и «Игрок».`);
        }
        const text = protocolTextFromRows(rows);
        if (!text) throw new ValidationError('В таблице не нашлось строк с местом и игроком.');
        const bulkRows = checkBulkResults(db, tournamentId, text, { ValidationError });
        return renderResults(req, res, next, { bulk: { text, rows: bulkRows, ok: bulkRows.length > 0 && bulkRows.every((r) => r.status === 'ok'), saved: false, fromFile: file.filename } });
      } catch (err) {
        if (err instanceof ValidationError) return flash(req, res, 'error', err.message, back);
        return next(err);
      }
    },
  );

  // МАССОВЫЙ ВВОД (ускорение ввода, п. 1): текст протокола → предпросмотр со сверкой →
  // «Сохранить всё» одной транзакцией. Пока в предпросмотре есть хоть одна не-ok строка,
  // сохранение не проходит: половинный протокол хуже отсутствующего.
  app.post(
    '/admin/tournaments/:id/results/bulk',
    requireRole(...DATA_ROLES),
    limitWrites,
    (req, res, next) => {
      try {
        const tournamentId = intAtLeast(req.params.id, 'Турнир');
        if (!db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tournamentId)) throw new ValidationError('Турнир не найден');
        const text = String(req.body.text || '').slice(0, 20000);
        const rows = checkBulkResults(db, tournamentId, text, { ValidationError });
        const ok = rows.length > 0 && rows.every((r) => r.status === 'ok');
        if (req.body.mode !== 'save' || !ok) {
          return renderResults(req, res, next, { bulk: { text, rows, ok, saved: false } });
        }
        const have = db.prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?').get(tournamentId).n;
        if (have + rows.length > config.rating.maxParticipants) throw new ValidationError(`Превышен потолок участников турнира (${config.rating.maxParticipants})`);
        assertAgeAllowed(db, tournamentId, rows.map((r) => r.playerId), { ValidationError });
        const ins = db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, ?)');
        db.transaction(() => { for (const r of rows) ins.run(tournamentId, r.playerId, r.place); })();
        logAction(db, actorId(req), 'result.bulk', tournamentId, { count: rows.length });
        return flash(req, res, 'ok', `Сохранено результатов: ${rows.length}. Внесли всё — пересчитайте рейтинг.`, `/admin/tournaments/${tournamentId}/results`);
      } catch (err) {
        if (err instanceof ValidationError) return flash(req, res, 'error', err.message, `/admin/tournaments/${req.params.id}/results`);
        return next(err);
      }
    },
  );

  app.post(
    '/admin/tournaments/:id/results',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const place = intAtLeast(req.body.place, 'Место', 1);
      const back = `/admin/tournaments/${tournamentId}/results`;

      if (!db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tournamentId)) {
        throw new ValidationError('Турнир не найден');
      }
      // Игрок — из поля с подсказкой (текст) либо по старому player_id. Если по
      // тексту никого нет, а заполнены город/пол/дата — заводим нового здесь же
      // (с той же проверкой дублей, что и в «Игроках»), без ухода со страницы.
      let playerId = req.body.player_id ? intAtLeast(req.body.player_id, 'Игрок') : resolvePlayer(db, req.body.player, { ValidationError });
      let created = false;
      if (!playerId) {
        const typed = String(req.body.player || '').replace(/\s*\([^()]*\)\s*$/, '').trim();
        if (!typed) throw new ValidationError('Игрок: обязательное поле');
        if (!req.body.new_city && !req.body.new_sex && !req.body.new_birth_date) {
          throw new ValidationError(`Игрок «${typed}» не найден. Проверьте написание или заполните город, пол и дату рождения — он будет заведён сразу`);
        }
        const fresh = playerInput({
          full_name: typed, city: req.body.new_city, sex: req.body.new_sex, birth_date: req.body.new_birth_date, rni: '',
        });
        const dup = findDuplicate(db, { full_name: fresh.full_name, birth_date: fresh.birth_date });
        if (dup) throw new ValidationError(dup.replace(/ Если у вас.*$/, ''));
        playerId = Number(db
          .prepare('INSERT INTO players (full_name, city, sex, birth_date, rni) VALUES (?, ?, ?, ?, ?)')
          .run(fresh.full_name, fresh.city, fresh.sex, fresh.birth_date, fresh.rni).lastInsertRowid);
        logAction(db, actorId(req), 'player.create', playerId, { ...fresh, via: 'results' });
        created = true;
      }
      if (!db.prepare('SELECT 1 FROM players WHERE id = ?').get(playerId)) {
        throw new ValidationError('Игрок не найден');
      }
      // Лимит участников на турнир — разумный потолок, сверх отклоняем.
      const entries = db
        .prepare('SELECT COUNT(*) AS n FROM results WHERE tournament_id = ?')
        .get(tournamentId).n;
      if (entries >= config.rating.maxParticipants) {
        throw new ValidationError(
          `Достигнут потолок участников турнира (${config.rating.maxParticipants})`,
        );
      }
      try {
        assertAgeAllowed(db, tournamentId, [playerId], { ValidationError });
        db.prepare('INSERT INTO results (tournament_id, player_id, place) VALUES (?, ?, ?)').run(
          tournamentId,
          playerId,
          place,
        );
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          throw new ValidationError('У этого игрока уже есть результат в этом турнире');
        }
        throw err;
      }
      logAction(db, actorId(req), 'result.create', tournamentId, { playerId, place });
      flash(req, res, 'ok', created ? `Игрок заведён (#${playerId}) и результат добавлен.` : 'Результат добавлен.', back);
    }),
  );

  app.post(
    '/admin/results/:id/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const row = db.prepare('SELECT tournament_id FROM results WHERE id = ?').get(id);
      db.prepare('DELETE FROM results WHERE id = ?').run(id);
      logAction(db, actorId(req), 'result.delete', id, null);
      flash(
        req,
        res,
        'ok',
        'Результат удалён.',
        row ? `/admin/tournaments/${row.tournament_id}/results` : '/admin/tournaments',
      );
    }),
  );

  app.post(
    '/admin/tournaments/:id/matches',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const tournamentId = intAtLeast(req.params.id, 'Турнир');
      const pick = (idField, textField, label) => {
        if (req.body[idField]) return intAtLeast(req.body[idField], label);
        const id = resolvePlayer(db, req.body[textField], { ValidationError });
        if (!id) throw new ValidationError(`${label}: игрок «${String(req.body[textField] || '').trim()}» не найден`);
        return id;
      };
      const winner = pick('winner_player_id', 'winner', 'Победитель');
      const loser = pick('loser_player_id', 'loser', 'Проигравший');
      // Счёт и дата — для публичного профиля (ТЗ ред. 6 §5). Оба необязательны:
      // пустая дата на витрине подменяется датой окончания турнира.
      const score = str(req.body.score, 'Счёт', { max: 60, required: false }) || null;
      const playedOn = String(req.body.played_on || '').trim() ? isoDate(req.body.played_on, 'Дата матча') : null;
      const back = `/admin/tournaments/${tournamentId}/results`;
      if (winner === loser) throw new ValidationError('Победитель и проигравший совпадают');
      try {
        db.prepare(
          'INSERT INTO matches (tournament_id, winner_player_id, loser_player_id, score, played_on) VALUES (?, ?, ?, ?, ?)',
        ).run(tournamentId, winner, loser, score, playedOn);
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          throw new ValidationError('Такой матч уже внесён (обратный матч вносится отдельно)');
        }
        if (String(err.message).includes('FOREIGN KEY')) {
          throw new ValidationError('Турнир или игрок не найден');
        }
        throw err;
      }
      logAction(db, actorId(req), 'match.create', tournamentId, { winner, loser });
      flash(req, res, 'ok', 'Матч добавлен.', back);
    }),
  );

  app.post(
    '/admin/matches/:id/delete',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const row = db.prepare('SELECT tournament_id FROM matches WHERE id = ?').get(id);
      db.prepare('DELETE FROM matches WHERE id = ?').run(id);
      logAction(db, actorId(req), 'match.delete', id, null);
      flash(
        req,
        res,
        'ok',
        'Матч удалён.',
        row ? `/admin/tournaments/${row.tournament_id}/results` : '/admin/tournaments',
      );
    }),
  );

  // --- раздел «Рейтинг» (02.12.2026) ----------------------------------------
  // Всё про рейтинг в одном месте: состояние, что изменит пересчёт, кнопка, турниры в
  // зачёте, снимки, ссылки на разряды и методику. ФИО в таблицах — из карточек.
  app.get('/admin/rating', requireRole(...DATA_ROLES), (req, res) => {
    const standings = currentStandings(db);
    let pending = null;
    let pendingError = null;
    try {
      pending = pendingChanges(db);
    } catch (err) {
      pendingError = err.message;
    }
    const named = pending
      ? withPlayerCards(db, pending.changes).map((c) => ({
          ...c,
          listLabel: `${RATING_GROUP_RU[c.key.split('.')[0]]} · ${LIST_DISCIPLINE_RU[c.key.split('.')[1]].toLowerCase()}`,
        }))
      : [];
    res.render('admin/rating', {
      title: 'Рейтинг — админка ФТСО',
      standings,
      statusText: standings ? statusLabel(standings.status) : null,
      rowsTotal: standings ? LIST_KEYS.reduce((n, k) => n + standings.lists[k].length, 0) : 0,
      pending,
      pendingError,
      changes: named,
      changedPlayers: new Set(named.map((c) => c.playerId)).size,
      tournaments: ratingTournaments(db, (pending && pending.asOf) || new Date().toISOString().slice(0, 10)),
      lock: lockState(db),
      snapshots: lastSnapshots(db, 24).map((s) => ({
        id: s.id,
        computedAt: s.computedAt,
        asOf: s.data.asOf,
        players: snapshotSize(s.data),
      })),
    });
  });

  // --- пересчёт рейтинга --------------------------------------------------
  // Пересчёт ПО КНОПКЕ, не cron. Лок от двойного нажатия/параллельных вызовов.
  app.post(
    '/admin/rating/recompute',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      let result;
      try {
        result = recompute(db, {
          staleLockMinutes: config.rating.staleLockMinutes,
          keepSnapshots: config.rating.keepSnapshots,
          minIntervalSeconds: config.rating.minIntervalSeconds,
        });
      } catch (err) {
        // Движок падает на битых данных, а не молчит — показываем сообщением,
        // сервер жив, лок уже снят в finally.
        logAction(db, actorId(req), 'rating.recompute.failed', null, { error: err.message });
        throw new ValidationError(`Пересчёт не выполнен: ${err.message}`);
      }
      if (!result.ok) {
        const text =
          result.reason === 'too-soon'
            ? `Рейтинг только что пересчитан. Повторный пересчёт возможен через ${result.retryAfter} с — так два почти одинаковых снимка не обнулят колонку «Изменение».`
            : 'Пересчёт уже идёт — подождите.';
        return flash(req, res, 'error', text, safeRefererPath(req, '/admin/rating'));
      }
      logAction(db, actorId(req), 'rating.recompute', result.snapshotId, {
        players: result.players,
      });
      const warn = result.warnings.length ? ` Предупреждения: ${result.warnings.join('; ')}` : '';
      flash(req, res, 'ok', `Рейтинг пересчитан: ${result.players} строк в шести списках.${warn}`, safeRefererPath(req, '/admin/rating'));
    }),
  );

  // --- свой пароль --------------------------------------------------------
  // ИНСТРУКЦИЯ ПО АДМИНИСТРИРОВАНИЮ (ТЗ п. 11) — всем ролям, разделы по правам.
  app.get('/admin/guide', requireRole(...ANY_ROLE), (req, res) => {
    res.render('admin/guide', { title: 'Инструкция — админка ФТСО' });
  });

  // ТА ЖЕ ИНСТРУКЦИЯ ФАЙЛОМ (приложение к акту сдачи-приёмки). Документ собирается
  // на лету из того же шаблона, что и страница выше, — отдельной копии, которая
  // может отстать, не существует. Разделы в файле идут ВСЕ, независимо от роли:
  // это документ о системе, а не о правах конкретного сотрудника.
  app.get('/admin/guide.docx', requireRole(...ANY_ROLE), async (req, res, next) => {
    try {
      const { buf } = await buildGuideDocx();
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="ftso-instrukciya-${stamp}.docx"`);
      res.send(buf);
    } catch (e) {
      next(e);
    }
  });

  app.get('/admin/account', requireRole(...ANY_ROLE), (req, res) => {
    res.render('admin/account', { title: 'Мой аккаунт — админка ФТСО' });
  });

  app.post(
    '/admin/account/password',
    requireRole(...ANY_ROLE),
    limitWrites,
    guard((req, res) => {
      // Смена СВОЕГО пароля требует ТЕКУЩИЙ пароль — иначе угон сессии = постоянный
      // захват аккаунта.
      const current = String(req.body.current_password || '');
      const next = str(req.body.new_password, 'Новый пароль', { min: 10, max: 200 });
      const row = db
        .prepare('SELECT password_hash FROM users WHERE id = ?')
        .get(actorId(req));
      if (!row || !verifyPassword(current, row.password_hash)) {
        throw new ValidationError('Текущий пароль неверен');
      }
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(
        hashPassword(next),
        actorId(req),
      );
      logAction(db, actorId(req), 'user.password.self', actorId(req), null);
      req.session.user.mustChangePassword = false;
      flash(req, res, 'ok', 'Пароль изменён.', '/admin');
    }),
  );

  // --- пользователи: ТОЛЬКО super-admin (tournament-admin -> 403) ----------
  app.get('/admin/users', requireRole(...OWNER_ROLE), (req, res) => {
    res.render('admin/users', {
      title: 'Пользователи — админка ФТСО',
      users: db.prepare('SELECT id, username, role, created_at FROM users ORDER BY id').all(),
      roles: ROLES,
      activeRoles: ACTIVE_ROLES,
      log: recentActions(db, 30),
    });
  });

  app.post(
    '/admin/users',
    requireRole(...OWNER_ROLE),
    limitWrites,
    guard((req, res) => {
      // ПУБЛИЧНОЙ формы регистрации НЕТ: пользователей заводит super-admin отсюда.
      const username = str(req.body.username, 'Логин', { min: 3, max: 60 });
      const password = str(req.body.password, 'Пароль', { min: 10, max: 200 });
      const role = oneOf(req.body.role, 'Роль', ROLES);
      try {
        const info = db
          .prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
          .run(username, hashPassword(password), role);
        logAction(db, actorId(req), 'user.create', info.lastInsertRowid, { username, role });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          throw new ValidationError('Такой логин уже занят');
        }
        throw err;
      }
      flash(req, res, 'ok', `Пользователь «${username}» создан.`, '/admin/users');
    }),
  );

  /**
   * Ссылка для входа в кабинет — на экран секретарю. Нужна, когда письмо не
   * доходит (почта закрыта или адрес неверный): ссылку передают лично.
   * Тот же механизм, что в письме: одноразовый токен, 72 часа.
   */
  app.post(
    '/admin/players/:id/cabinet-link',
    requireRole(...DATA_ROLES),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      const account = accountByPlayer(db, id);
      if (!account) throw new ValidationError('У игрока нет кабинета — он появляется при одобрении заявки');
      const token = issueResetToken(db, account.id, { hours: 72 });
      const url = `${req.protocol}://${req.get('host')}/cabinet/reset/${token}`;
      logAction(db, actorId(req), 'player.cabinet.link', id, null);
      // Логин рядом со ссылкой (21.09.2026): по ссылке игрок входит сразу, но на будущее ему нужна почта.
      flash(req, res, 'ok', `Ссылка для входа в кабинет — действует 72 часа, один раз; передайте игроку лично. Его логин${account.email ? `: ${account.email}` : ' пока не задан'} — по ссылке он попадёт в кабинет сразу и задаст пароль.`, '/admin/players', url);
    }),
  );

  app.post(
    '/admin/users/:id/password',
    requireRole(...OWNER_ROLE),
    limitWrites,
    guard((req, res) => {
      // super-admin сбрасывает пароль ДРУГОГО пользователя БЕЗ его текущего:
      // выдаётся ВРЕМЕННЫЙ пароль, показывается один раз, при входе обязательна смена.
      const id = intAtLeast(req.params.id, 'id');
      const target = db.prepare('SELECT username FROM users WHERE id = ?').get(id);
      if (!target) throw new ValidationError('Пользователь не найден');
      const password = temporaryPassword();
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(hashPassword(password), id);
      logAction(db, actorId(req), 'user.password.reset', id, null);
      // СЕБЕ (решение владельца 05.09.2026): временный выдаётся так же, сессия остаётся,
      // но тут же ведёт на смену — временный вводится как «текущий», новый — свой.
      if (id === actorId(req)) {
        req.session.user.mustChangePassword = true;
        return flash(req, res, 'ok', 'Ваш временный пароль — введите его ниже как текущий и задайте новый. Больше он не покажется.', '/admin/account?change=1', password);
      }
      flash(req, res, 'ok', `Временный пароль для «${target.username}» — сообщите лично; при входе сайт потребует его сменить. Больше он не покажется.`, '/admin/users', password);
    }),
  );

  app.post(
    '/admin/users/:id/delete',
    requireRole(...OWNER_ROLE),
    limitWrites,
    guard((req, res) => {
      const id = intAtLeast(req.params.id, 'id');
      if (id === actorId(req)) throw new ValidationError('Нельзя удалить самого себя');
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logAction(db, actorId(req), 'user.delete', id, null);
      flash(req, res, 'ok', 'Пользователь удалён.', '/admin/users');
    }),
  );
}
