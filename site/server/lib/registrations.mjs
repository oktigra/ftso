// ЗАЯВКИ НА РЕГИСТРАЦИЮ: подача, поиск возможных совпадений, решение модератора.
//
// Публичная форма НИКОГДА не пишет в players напрямую — только сюда. Игрок
// появляется решением модератора, потому что попадание в players означает
// публикацию ФИО в открытом рейтинге.
import { randomBytes } from 'node:crypto';
import {
  recordRegistrationConsents,
  syncPlayerPublicFlag,
  withConsentErasure,
  GUARDIAN_KIND,
} from './consent-journal.mjs';
import { attachGuardian, guardianSubjectRef } from './guardians.mjs';
import { isMinor } from './validate.mjs';

// Правовое основание обработки данных ребёнка. Пишется в САМУ запись согласия:
// через год «кто это разрешил» должно читаться из журнала, а не выводиться из
// того, что у игрока когда-то был представитель.
export const REPRESENTATIVE_BASIS = 'согласие законного представителя (ч. 1 ст. 9 152-ФЗ)';

/**
 * Нормализация ФИО для поиска ДУБЛИКАТОВ. Не для хранения — в БД имя лежит
 * как его написал человек. «Ёлкин» и «Елкин», двойные пробелы и разный регистр
 * должны считаться одним человеком, иначе секретарь заведёт второго.
 */
export function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^а-яa-z0-9\s-]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * НЕПОЛНАЯ ЗАПИСЬ ТОГО ЖЕ ФИО (01.12.2026). Карточки из протоколов заводятся так, как
 * человек записан в протоколе: одной фамилией («Петрова») или с инициалами
 * («Петрова А.С.» -> «петрова а с»). Такая запись — начало полного ФИО: первая
 * часть совпадает целиком, следующие — целиком или первой буквой (инициал), частей
 * не больше, чем в полном. Одинаковые записи сюда не относятся — это полное совпадение.
 */
export function isShortenedName(short, full) {
  const s = normalizeName(short).split(' ').filter(Boolean);
  const f = normalizeName(full).split(' ').filter(Boolean);
  if (!s.length || s.length > f.length || s[0] !== f[0]) return false;
  const rest = s.slice(1);
  const fits = rest.every((p, i) => p === f[i + 1] || (p.length === 1 && f[i + 1].startsWith(p)));
  const shorter = s.length < f.length || rest.some((p, i) => p !== f[i + 1]);
  return fits && shorter;
}

/**
 * ВОЗМОЖНЫЕ СОВПАДЕНИЯ, а не автослияние: одинаковое ФИО — это подсказка
 * модератору, а не факт. Полных тёзок в областном теннисе достаточно, и
 * склеивать двух людей в одного нельзя — это исказит рейтинг обоим.
 *
 * С 05.09.2026 (решение владельца): тёзка с ДРУГОЙ датой рождения — не
 * совпадение, подсказка не показывается. Совпадением остаётся тёзка с той
 * же датой либо без даты у одной из сторон.
 *
 * Три вида совпадения, по убыванию уверенности:
 *   exact   — ФИО целиком;
 *   (stem)  — фамилия + имя (19.09.2026: «коротков олег» без отчества не находил
 *             «Коротков Олег Александрович» и заводился новой карточкой);
 *   partial — в карточке НЕПОЛНОЕ ФИО: одна фамилия или фамилия с инициалами
 *             (01.12.2026: заявка с полным ФИО не видела карточку игрока
 *             с одной фамилией из протокола, и привязать заявку было не к чему).
 *             Фамилия одна на многих, поэтому здесь проверяется ещё и пол: при
 *             известном поле с обеих сторон он должен совпасть.
 */
export function findNameMatches(db, fullName, birthDate = null, { sex = null } = {}) {
  const target = normalizeName(fullName);
  if (!target) return [];
  const stem = (n) => n.split(' ').slice(0, 2).join(' ');
  const targetStem = stem(target);
  const rank = (p) => (p.exact ? 0 : p.partial ? 2 : 1);
  return db
    .prepare('SELECT id, full_name, city, sex, age_group, birth_date FROM players WHERE anonymized_at IS NULL')
    .all()
    .map((p) => {
      const name = normalizeName(p.full_name);
      const exact = name === target;
      const byStem = !exact && targetStem.includes(' ') && stem(name) === targetStem;
      const partial = !exact && !byStem && isShortenedName(name, target) && (!sex || !p.sex || p.sex === sex);
      return { ...p, exact, partial, matched: exact || byStem || partial };
    })
    .filter((p) => p.matched)
    .filter((p) => !birthDate || !p.birth_date || p.birth_date === birthDate)
    .map(({ matched, ...p }) => p)
    .sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

/**
 * ИГРОК ПО ТЕКСТУ ИЗ ПОЛЯ С ПОДСКАЗКОЙ (ускорение ввода, 05.09.2026). Принимает
 * «Фамилия Имя Отчество (Город)» из datalist, просто ФИО, «#12» или «12».
 * Один найден — его id; ни одного — null; несколько тёзок — ошибка с их
 * id и городами, чтобы секретарь выбрал «#id». Ничего не создаёт.
 */
export function resolvePlayer(db, value, { ValidationError }) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const byId = /^#?(\d+)$/.exec(raw);
  if (byId) {
    const p = db.prepare('SELECT id FROM players WHERE id = ?').get(Number(byId[1]));
    return p ? p.id : null;
  }
  const cityMatch = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(raw);
  const name = normalizeName(cityMatch ? cityMatch[1] : raw);
  const city = cityMatch ? cityMatch[2].trim().toLowerCase() : '';
  if (!name) return null;
  let found = db
    .prepare('SELECT id, full_name, city FROM players WHERE anonymized_at IS NULL')
    .all()
    .filter((p) => normalizeName(p.full_name) === name);
  if (found.length > 1 && city) found = found.filter((p) => String(p.city || '').trim().toLowerCase() === city);
  if (found.length === 1) return found[0].id;
  if (found.length === 0) return null;
  throw new ValidationError(
    `Несколько игроков с таким ФИО: ${found.map((p) => `#${p.id} (${p.city})`).join(', ')} — введите «#номер»`,
  );
}

/**
 * МАССОВЫЙ ВВОД РЕЗУЛЬТАТОВ ТЕКСТОМ (ускорение ввода, п. 1). Формат — как в
 * протоколе: строки или «;», в каждой «место игрок[, игрок…]»:
 *   1 Иванов Иван Иванович
 *   2 Петров Пётр
 *   3-4 Сидоров Сидор, Козлов Козьма (Вязьма)
 *   5–8 …
 * Диапазон «3-4» даёт место 3 обоим (шкала очков по корзинам). Разбор ничего не
 * пишет — возвращает строки с итогом сверки: ok / missing / ambiguous / dup.
 */
export function parseBulkResults(text) {
  const items = String(text || '').split(/[\n;]+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const item of items) {
    const m = /^(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?[.)]?\s+(.+)$/.exec(item);
    if (!m) { out.push({ raw: item, place: null, name: item, status: 'unparsed' }); continue; }
    const place = Number(m[1]);
    for (const name of m[3].split(',').map((s) => s.trim()).filter(Boolean)) out.push({ raw: item, place, name, status: 'pending' });
  }
  return out;
}

export function checkBulkResults(db, tournamentId, text, { ValidationError }) {
  const rows = parseBulkResults(text);
  const seen = new Set();
  const already = new Set(db.prepare('SELECT player_id FROM results WHERE tournament_id = ?').all(tournamentId).map((r) => r.player_id));
  for (const r of rows) {
    if (r.status === 'unparsed') { r.hint = 'нет места в начале строки'; continue; }
    if (r.place < 1) { r.status = 'unparsed'; r.hint = 'место должно быть от 1'; continue; }
    let id = null;
    try { id = resolvePlayer(db, r.name, { ValidationError }); } catch (e) { r.status = 'ambiguous'; r.hint = e.message; continue; }
    if (!id) { r.status = 'missing'; r.hint = 'нет в базе — заведите в «Игроках» или через форму выше'; continue; }
    if (seen.has(id) || already.has(id)) { r.status = 'dup'; r.hint = 'у этого игрока уже есть результат в турнире'; r.playerId = id; continue; }
    seen.add(id);
    const p = db.prepare('SELECT full_name, city FROM players WHERE id = ?').get(id);
    r.playerId = id; r.label = `${p.full_name} (${p.city})`; r.status = 'ok';
  }
  return rows;
}

/**
 * ДУБЛИ ИГРОКОВ — правила владельца 05.09.2026, стоп до секретаря:
 *  · e-mail взрослого заявителя уже у кабинета игрока или у ждущей заявки —
 *    дубль (адрес представителя не считается: родитель сам может играть, а
 *    у двух детей один родитель);
 *  · ФИО + дата рождения совпали с игроком или ждущей заявкой — дубль;
 *  · полный тёзка с другой датой — НЕ дубль, регистрируется без предупреждений.
 * Возвращает текст причины либо null. Чужих данных в тексте нет.
 */
export function findDuplicate(db, { full_name, birth_date = null, email = null, guardian = null, exceptRegistrationId = null }) {
  const support = 'Если у вас есть вопросы — напишите обращение в поддержку через страницу «Контакты».';
  if (email && !guardian) {
    const e = String(email).trim().toLowerCase();
    const acc = db.prepare('SELECT 1 AS ok FROM player_accounts WHERE lower(email) = ?').get(e);
    const pend = db.prepare(
      "SELECT 1 AS ok FROM registrations WHERE status = 'pending' AND guardian_email IS NULL AND lower(email) = ? AND id IS NOT ?",
    ).get(e, exceptRegistrationId);
    if (acc || pend) return `Такой адрес электронной почты уже зарегистрирован. ${support}`;
  }
  if (full_name && birth_date) {
    const target = normalizeName(full_name);
    const samePlayer = db
      .prepare('SELECT id, full_name FROM players WHERE birth_date = ? AND anonymized_at IS NULL')
      .all(birth_date)
      .find((p) => normalizeName(p.full_name) === target);
    const sameReg = db
      .prepare("SELECT id, full_name FROM registrations WHERE status = 'pending' AND birth_date = ? AND id IS NOT ?")
      .all(birth_date, exceptRegistrationId)
      .find((r) => normalizeName(r.full_name) === target);
    if (samePlayer || sameReg) return `Участник с такими ФИО и датой рождения уже зарегистрирован. ${support}`;
  }
  return null;
}

export function createRegistration(db, {
  full_name, city, sex, age_group, email, birth_date, guardian = null, ip,
}) {
  const token = randomBytes(24).toString('base64url');
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO registrations
           (full_name, city, sex, age_group, email, birth_date, status_token, ip,
            guardian_full_name, guardian_relation, guardian_email)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full_name, city, sex, age_group, email, birth_date, token, ip || null,
        guardian ? guardian.full_name : null,
        guardian ? guardian.relation : null,
        guardian ? guardian.email : null,
      );
    const id = Number(info.lastInsertRowid);
    // Согласия пишутся В ТОТ ЖЕ МОМЕНТ и той же транзакцией: заявка без
    // зафиксированного согласия — это обработка ПДн без основания.
    //
    // Для несовершеннолетнего записей ДВЕ, и это не формальность:
    //  · обработка данных РЕБЁНКА — субъект ребёнок, основание названо в basis;
    //  · обработка данных ПРЕДСТАВИТЕЛЯ — субъект ОН САМ, отдельной отметкой.
    // Согласия на распространение здесь нет: результаты публикуются по факту
    // участия (п. 5 ч. 1 ст. 6), а фото — отдельным действием в кабинете.
    // ФИО и почта представителя в записи ребёнка НЕ дублируются: у данных
    // представителя свой срок хранения, и размазав их по чужим записям, удалить
    // их в срок было бы невозможно (журнал неизменяем).
    recordRegistrationConsents(db, {
      registrationId: id,
      // СУБЪЕКТ записи — сам участник. У минора почта в заявке принадлежит
      // ПРЕДСТАВИТЕЛЮ, и вписать её сюда значило бы размазать его данные по
      // чужим записям: журнал неизменяем, и удалить их в свой срок стало бы
      // невозможно. Представитель опознаётся своей записью и basis.
      subjectRef: guardian ? `${full_name} (несовершеннолетний участник)` : `${full_name} <${email}>`,
      source: 'web',
      ip,
      basis: guardian ? REPRESENTATIVE_BASIS : null,
      guardianSubjectRef: guardian ? guardianSubjectRef(guardian) : null,
    });
    return { id, token };
  });
  return tx();
}

export function byToken(db, token) {
  return db.prepare('SELECT * FROM registrations WHERE status_token = ?').get(String(token || ''));
}

export function byId(db, id) {
  return db.prepare('SELECT * FROM registrations WHERE id = ?').get(id);
}

export function pendingRegistrations(db) {
  return db.prepare("SELECT * FROM registrations WHERE status = 'pending' ORDER BY id").all();
}

export function decidedRegistrations(db, limit = 20) {
  return db
    .prepare("SELECT * FROM registrations WHERE status <> 'pending' ORDER BY decided_at DESC, id DESC LIMIT ?")
    .all(limit);
}

/**
 * ОДОБРЕНИЕ. Два пути:
 *  - playerId не задан -> заводим нового игрока;
 *  - playerId задан    -> привязываем заявку к УЖЕ существующему (секретарь
 *    ввёл человека раньше). Второй записи о том же человеке не появляется.
 *
 * Согласия заявки доливаются player_id и только после этого решают судьбу
 * флага публикуемости: до одобрения публиковать некого.
 */
export function approveRegistration(db, registrationId, { playerId = null, userId = null } = {}) {
  const tx = db.transaction(() => {
    const reg = byId(db, registrationId);
    if (!reg) throw new Error('Заявка не найдена');
    if (reg.status !== 'pending') throw new Error('Заявка уже рассмотрена');

    let id = playerId;
    // Неполное ФИО карточки, которое дописала заявка (для журнала и сообщения).
    let nameBefore = null;
    // «Новым игроком» при живом двойнике (ФИО + дата) заводить нельзя — только привязка.
    if (id === null) {
      const twin = findNameMatches(db, reg.full_name, reg.birth_date).find((p) => p.exact && p.birth_date && p.birth_date === reg.birth_date);
      if (twin) throw new Error(`Игрок с такими ФИО и датой рождения уже есть (#${twin.id}) — одобрите с привязкой к нему`);
    }
    if (id === null) {
      id = Number(
        db
          .prepare('INSERT INTO players (full_name, city, sex, age_group, birth_date) VALUES (?, ?, ?, ?, ?)')
          .run(reg.full_name, reg.city, reg.sex, reg.age_group, reg.birth_date).lastInsertRowid,
      );
    } else {
      const card = db.prepare('SELECT id, full_name, anonymized_at FROM players WHERE id = ?').get(id);
      if (!card) throw new Error('Игрок для привязки не найден');
      // Обезличенная карточка — это удалённый по ст. 21 человек: привязать к ней
      // новую заявку значит вернуть его данные в оборот задним числом.
      if (card.anonymized_at) throw new Error(`Карточка #${id} обезличена — привязать к ней заявку нельзя`);
      // ПРИВЯЗКА К СУЩЕСТВУЮЩЕМУ. Дату рождения переносим ЯВНО и только в
      // пустое поле: без переноса фоновая проверка совершеннолетия молча
      // пропустит игрока (ей не по чему считать возраст), а затирать уже
      // выверенную секретарём дату данными из формы нельзя.
      db.prepare('UPDATE players SET birth_date = COALESCE(birth_date, ?) WHERE id = ?')
        .run(reg.birth_date, id);
      // ФИО — по тому же правилу «дописать, но не затереть» (01.12.2026): карточка из
      // протокола («Петрова», «Петрова А.С.») получает полное ФИО из заявки, только
      // если её запись — начало этого ФИО. Другое имя в карточке не трогается: его
      // выверял секретарь, и решать, чьё вернее, должен он, а не форма.
      if (isShortenedName(card.full_name, reg.full_name)) {
        nameBefore = card.full_name;
        db.prepare('UPDATE players SET full_name = ? WHERE id = ?').run(reg.full_name, id);
      }
    }

    // Доливка player_id к согласиям, данным в момент подачи. Единственная
    // правка, которую журнал допускает (NULL -> значение, см. триггеры схемы);
    // записи ПРЕДСТАВИТЕЛЯ она не касается — у неё другой субъект.
    db.prepare(
      `UPDATE consents SET player_id = ? WHERE registration_id = ? AND player_id IS NULL AND kind <> ?`,
    ).run(id, registrationId, GUARDIAN_KIND);
    syncPlayerPublicFlag(db, id);

    // ПРЕДСТАВИТЕЛЬ переезжает с заявки на игрока ТОЙ ЖЕ транзакцией: аккаунт
    // несовершеннолетнего без действующего представителя — обработка данных
    // ребёнка без основания.
    let guardian = null;
    let guardianCreated = false;
    if (reg.guardian_email && reg.birth_date && isMinor(reg.birth_date)) {
      const attached = attachGuardian(db, id, {
        full_name: reg.guardian_full_name,
        relation: reg.guardian_relation,
        email: reg.guardian_email,
      });
      guardian = attached.guardian;
      guardianCreated = attached.created;
      db.prepare(
        'UPDATE consents SET guardian_id = ? WHERE registration_id = ? AND kind = ? AND guardian_id IS NULL',
      ).run(guardian.id, registrationId, GUARDIAN_KIND);
    }

    db.prepare(
      "UPDATE registrations SET status = 'approved', player_id = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?",
    ).run(id, userId, registrationId);
    return {
      registration: byId(db, registrationId),
      playerId: id,
      created: playerId === null,
      nameBefore,
      guardian,
      guardianCreated,
    };
  });
  return tx();
}

/**
 * ОТКЛОНЕНИЕ. Данные заявки остаются до истечения срока хранения: отказ тоже
 * нужно уметь объяснить, если человек с ним не согласен. Согласия при этом
 * теряют смысл — обработка прекращается, и записи гасятся отзывом.
 */
export function rejectRegistration(db, registrationId, { reason = null, userId = null } = {}) {
  const tx = db.transaction(() => {
    const reg = byId(db, registrationId);
    if (!reg) throw new Error('Заявка не найдена');
    if (reg.status !== 'pending') throw new Error('Заявка уже рассмотрена');
    db.prepare(
      "UPDATE registrations SET status = 'rejected', reject_reason = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?",
    ).run(reason, userId, registrationId);
    return byId(db, registrationId);
  });
  return tx();
}

/**
 * RETENTION заявок. Одобренная заявка живёт вместе с игроком (каскад по
 * player_id) — она объясняет, на каком основании человек в рейтинге.
 * Отклонённые и брошенные на модерации чистятся: держать ФИО и почту того,
 * кого не приняли, дольше нужного — избыточная обработка.
 */
export function purgeRegistrations(db, retentionDays) {
  const cutoff = `-${Number(retentionDays)} days`;
  // Каскад унесёт и согласия, данные при подаче, а журнал согласий закрыт на
  // удаление триггером СУБД. Срок хранения — законное основание удалить, и
  // проходит оно через те же ворота, что и право на забвение.
  return withConsentErasure(db, () =>
    db
      .prepare(
        `DELETE FROM registrations
          WHERE status IN ('rejected','pending')
            AND COALESCE(decided_at, created_at) <= datetime('now', ?)`,
      )
      .run(cutoff).changes);
}
