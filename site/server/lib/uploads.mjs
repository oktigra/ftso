// ЕДИНЫЕ ТРЕБОВАНИЯ К ЗАГРУЗКЕ ФАЙЛОВ — ОДИН слой на все аплоады проекта.
//
// Сюда сядут документы турниров, галерея и /documents. Именно поэтому это
// модуль, а не проверка внутри маршрута: три копии правил разойдутся, и
// разойдутся они молча — в той копии, куда забыли внести исправление.
//
// Правила (шапка бэклога):
//  1) тип по MAGIC BYTES, а не по расширению и не по Content-Type — и то и
//     другое присылает клиент, то есть верить им нельзя;
//  2) исполняемые файлы отбиваются ЯВНО, до всякого разбора;
//  3) лимит размера;
//  4) хранение ВНЕ webroot — файл не должен быть доступен по прямой ссылке
//     как статика, иначе его отдаст веб-сервер мимо всех наших проверок;
//  5) отдача ТОЛЬКО как attachment;
//  6) ресайз изображений.
import sharp from 'sharp';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync, unlinkSync, statSync, renameSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { ValidationError } from './validate.mjs';

// --- распознавание типа ----------------------------------------------------

const startsWith = (buf, bytes, offset = 0) =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

/**
 * ИСПОЛНЯЕМОЕ отбиваем первым и отдельным списком — раньше, чем начинаем
 * гадать о полезных типах. Так безопаснее: неизвестный формат просто не
 * пройдёт белый список, но вот exe/elf/скрипт мы обязаны узнать в лицо.
 */
const EXECUTABLE_SIGNATURES = [
  { name: 'PE/EXE (Windows)', bytes: ascii('MZ') },
  { name: 'ELF (Linux)', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: 'Mach-O', bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { name: 'Mach-O', bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { name: 'Mach-O', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { name: 'Mach-O', bytes: [0xce, 0xfa, 0xed, 0xfe] },
  // CA FE BA BE — и Java class, и «толстый» Mach-O. Оба исполняемые.
  { name: 'Java class / Mach-O fat', bytes: [0xca, 0xfe, 0xba, 0xbe] },
  { name: 'скрипт с shebang', bytes: ascii('#!') },
  { name: 'Windows-скрипт', bytes: ascii('@echo') },
];

export function looksExecutable(buf) {
  for (const sig of EXECUTABLE_SIGNATURES) {
    if (startsWith(buf, sig.bytes)) return sig.name;
  }
  return null;
}

/**
 * Имена записей ZIP по оглавлению архива (central directory) — без распаковки. null — это не
 * целый ZIP (нет конца оглавления или оно битое).
 */
export function zipEntryNames(buf) {
  if (buf.length < 22) return null;
  // Конец оглавления — в последних 22 байтах плюс комментарий архива (до 64 КБ).
  const from = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) return null;
    const nameLength = buf.readUInt16LE(off + 28);
    const extraLength = buf.readUInt16LE(off + 30);
    const commentLength = buf.readUInt16LE(off + 32);
    if (off + 46 + nameLength > buf.length) return null;
    names.push(buf.toString('utf8', off + 46, off + 46 + nameLength));
    off += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

// Главная часть каждого вида документа Office: по ней docx, xlsx и pptx различаются по СОДЕРЖИМОМУ.
const OOXML_MAIN_PARTS = [
  { part: 'word/document.xml', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  { part: 'xl/workbook.xml', ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  { part: 'ppt/presentation.xml', ext: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
];

/**
 * OOXML (docx/xlsx/pptx) — это ZIP, но и .jar, и .apk, и просто архив — тоже ZIP. Поэтому
 * мало увидеть «PK\x03\x04»: в оглавлении архива должны быть «[Content_Types].xml» и главная
 * часть документа (word/document.xml и т. п.). Голый zip внутрь не пролезет.
 *
 * Раньше смотрели только ИМЯ ПЕРВОЙ ЗАПИСИ, а порядок записей у программ разный: Word кладёт
 * первым [Content_Types].xml, а LibreOffice — _rels/.rels, и docx из LibreOffice не принимался
 * нигде на сайте (02.12.2026).
 */
function ooxmlKind(buf) {
  if (!startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return null;
  const names = zipEntryNames(buf);
  if (!names || !names.includes('[Content_Types].xml')) return null;
  return OOXML_MAIN_PARTS.find((p) => names.includes(p.part)) || null;
}

/** Тип по содержимому. null — формат не опознан (значит, не пропускаем). */
export function sniffType(buf) {
  if (startsWith(buf, ascii('%PDF-'))) return { kind: 'pdf', mime: 'application/pdf', ext: 'pdf' };
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg', ext: 'jpg' };
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: 'image', mime: 'image/png', ext: 'png' };
  }
  if (startsWith(buf, ascii('GIF87a')) || startsWith(buf, ascii('GIF89a'))) {
    return { kind: 'image', mime: 'image/gif', ext: 'gif' };
  }
  if (startsWith(buf, ascii('RIFF')) && startsWith(buf, ascii('WEBP'), 8)) {
    return { kind: 'image', mime: 'image/webp', ext: 'webp' };
  }
  const ooxml = ooxmlKind(buf);
  if (ooxml) return { kind: 'document', mime: ooxml.mime, ext: ooxml.ext };
  // Старые .doc/.xls/.ppt — контейнер OLE2.
  if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return { kind: 'document', mime: 'application/msword', ext: 'doc' };
  }
  return null;
}

// Потолок стороны скана документа: лист A4 при 300 dpi.
export const SCAN_MAX_SIDE = 3508;

// Наборы разрешённого — по НАЗНАЧЕНИЮ загрузки, а не по маршруту.
export const UPLOAD_PROFILES = {
  // Документы турнира: положение, сетка, протокол.
  'tournament-doc': { kinds: ['pdf', 'document', 'image'], maxBytes: 10 * 1024 * 1024 },
  // Галерея и любые картинки витрины (и фото к новости).
  gallery: { kinds: ['image'], maxBytes: 8 * 1024 * 1024 },
  // Фото к новости (02.12.2026): галерея миниатюр с просмотром на весь экран. 50 МБ на снимок
  // (решение Алекса, как у «Документов»): снимок с телефона или фотоаппарата берётся как есть,
  // а на диск ложится пересобранным — без EXIF и не больше 2400 px по стороне (хватает на весь
  // экран компьютера). Сколько снимков за раз — упирается в потолок прокси (64 МБ на запрос).
  'news-photo': { kinds: ['image'], maxBytes: 50 * 1024 * 1024, imageMaxSide: 2400 },
  // Документы к новости (02.12.2026): PDF и Office, до 50 МБ (решение Алекса). Картинку сюда
  // не берём, чтобы она не легла «файлом»: для неё «Прикрепить фото».
  'news-doc': {
    kinds: ['pdf', 'document'],
    maxBytes: 50 * 1024 * 1024,
    wrongKind: { image: 'Это изображение. Фото прикрепляются кнопкой «Прикрепить фото» и показываются на сайте галереей.' },
  },
  // Раздел «Документы» федерации. Сканы (устав, свидетельства) часто сняты картинкой —
  // принимаем и их (01.12.2026: бухгалтер не мог загрузить учредительные документы).
  // imageMaxSide — потолок стороны картинки: скан листа A4 при 300 dpi — 3508 px; ужать
  // его до витринных 1600 значит сделать мелкий шрифт нечитаемым.
  // 50 МБ (решение Алекса 01.12.2026): цветной скан устава на 20–30 листов весит 30–40 МБ.
  // Потолок прокси — 64 МБ на запрос (deploy/set-upload-limit.sh), 50 оставляет запас.
  documents: { kinds: ['pdf', 'document', 'image'], maxBytes: 50 * 1024 * 1024, imageMaxSide: SCAN_MAX_SIDE },
  // Закрытые документы федерации (только super-admin): сканы могут быть картинками.
  'internal-doc': { kinds: ['pdf', 'document', 'image'], maxBytes: 50 * 1024 * 1024, imageMaxSide: SCAN_MAX_SIDE },
};

/**
 * Предел одного файла в МБ — тот, что реально пройдёт: меньшее из предела профиля и
 * потолка тела запроса на прокси (config.upload.maxMb). Его печатают формы и по нему
 * браузер не даёт отправить перевес; сервер проверяет то же число (maxBytes профиля).
 */
export function uploadLimitMb(profile, proxyMb) {
  const rules = UPLOAD_PROFILES[profile];
  if (!rules) throw new Error(`неизвестный профиль загрузки: ${profile}`);
  const own = rules.maxBytes / 1024 / 1024;
  return proxyMb > 0 ? Math.min(own, proxyMb) : own;
}

// OLE2 (.doc, .xls, .ppt) по первым байтам не различить — уточняем расширением, но ТОЛЬКО в
// пределах уже доказанного «это старый документ Office». Раньше .xls сохранялся как «….xls.doc».
const OLE_EXTS = {
  doc: { ext: 'doc', mime: 'application/msword' },
  xls: { ext: 'xls', mime: 'application/vnd.ms-excel' },
  ppt: { ext: 'ppt', mime: 'application/vnd.ms-powerpoint' },
};

/**
 * ПРОВЕРКА одного файла. Бросает ValidationError с человеческим текстом —
 * загрузивший должен понимать, что не так, а не видеть «ошибка 400».
 */
export function validateUpload({ buffer, filename = '', profile = 'tournament-doc' }) {
  const rules = UPLOAD_PROFILES[profile];
  if (!rules) throw new Error(`неизвестный профиль загрузки: ${profile}`);

  if (!buffer || buffer.length === 0) throw new ValidationError('Файл пустой.');
  if (buffer.length > rules.maxBytes) {
    throw new ValidationError(
      `Файл больше ${Math.round(rules.maxBytes / 1024 / 1024)} МБ — уменьшите размер.`,
    );
  }

  const exe = looksExecutable(buffer);
  if (exe) throw new ValidationError(`Исполняемые файлы загружать нельзя (распознано: ${exe}).`);

  const sniffed = sniffType(buffer);
  if (!sniffed) {
    throw new ValidationError(
      'Формат файла не распознан. Допустимы PDF, документы Office и изображения (JPEG, PNG, GIF, WebP).',
    );
  }
  if (!rules.kinds.includes(sniffed.kind)) {
    throw new ValidationError(
      (rules.wrongKind && rules.wrongKind[sniffed.kind]) || `Такой тип файла в этот раздел загружать нельзя (${sniffed.mime}).`,
    );
  }

  // Расширение НЕ решает, что это за файл, но помогает отличить .xls от .doc внутри уже
  // доказанного OLE2. docx/xlsx/pptx различаются по содержимому (ooxmlKind).
  const claimed = String(filename).toLowerCase().split('.').pop();
  const ole = sniffed.mime === 'application/msword' && OLE_EXTS[claimed];
  return { ...sniffed, ...(ole || {}), size: buffer.length };
}

// --- изображения -----------------------------------------------------------

// Потолок стороны. Фото с телефона — это 4000+ px и несколько мегабайт;
// в галерее и в документах турнира такой размер не нужен никому.
export const IMAGE_MAX_SIDE = 1600;

/**
 * ПЕРЕЗАПИСЬ ИЗОБРАЖЕНИЯ. Ресайз здесь — не про вес картинки, а про ПДн:
 * снимок с телефона несёт EXIF, а в EXIF лежат geolocation и модель камеры.
 * Опубликовать такое фото в открытой галерее значит опубликовать координаты.
 * Полная перекодировка срезает метаданные целиком — sharp по умолчанию их не
 * переносит, а .rotate() до ресайза применяет ориентацию из EXIF, чтобы
 * снимок не лёг на бок вместе с удалением тега.
 *
 * GIF не трогаем: EXIF в нём не бывает, а перекодировка убила бы анимацию.
 */
export async function normalizeImage(buffer, mime, { maxSide = IMAGE_MAX_SIDE } = {}) {
  if (mime === 'image/gif') return { buffer, mime, ext: 'gif', resized: false };

  const pipeline = sharp(buffer, { failOn: 'error' })
    .rotate()
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true });

  let out;
  let ext;
  if (mime === 'image/png') {
    out = await pipeline.png({ compressionLevel: 9 }).toBuffer();
    ext = 'png';
  } else if (mime === 'image/webp') {
    out = await pipeline.webp({ quality: 82 }).toBuffer();
    ext = 'webp';
  } else {
    out = await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    ext = 'jpg';
    mime = 'image/jpeg';
  }
  return { buffer: out, mime, ext, resized: true };
}

// --- хранение --------------------------------------------------------------

/**
 * Имя на диске задаём САМИ — случайное. Присланное имя не участвует в пути
 * вообще: ни «../», ни «файл.pdf.php», ни юникодные трюки просто некуда
 * применить. Исходное имя хранится в БД и используется только при отдаче.
 */
export function storagePath(dir, storedName) {
  return resolve(dir, storedName);
}

export function ensureStorage(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Безопасное имя для заголовка Content-Disposition. */
export function safeDownloadName(original, ext) {
  const base = String(original || 'file')
    .replace(/[\\/\r\n"]+/g, ' ')
    .replace(/\.+$/, '')
    .trim()
    .slice(0, 100);
  const name = base || 'file';
  return name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`;
}

/**
 * Кладёт файл на диск ВНЕ webroot и заводит запись в БД. Возвращает строку
 * uploads. Дубликаты по sha256 не склеиваются намеренно: у файлов разные
 * владельцы и разные сроки хранения, склейка усложнила бы удаление.
 */
export async function storeUpload(db, { buffer, filename, profile, meta, uploadedBy = null, dir }) {
  const checked = validateUpload({ buffer, filename, profile });

  // Изображение кладём НЕ ТЕМ ЖЕ файлом, что прислали: перезапись срезает EXIF
  // (геолокация, модель камеры) и приводит размер к разумному. Проверка типа
  // уже прошла — перекодируем то, что доказано картинкой.
  let data = buffer;
  let mime = checked.mime;
  let ext = checked.ext;
  if (checked.kind === 'image') {
    const normalized = await normalizeImage(buffer, checked.mime, {
      maxSide: UPLOAD_PROFILES[profile].imageMaxSide || IMAGE_MAX_SIDE,
    });
    data = normalized.buffer;
    mime = normalized.mime;
    ext = normalized.ext;
  }

  ensureStorage(dir);
  const storedName = `${randomBytes(16).toString('hex')}.${ext}`;
  const sha256 = createHash('sha256').update(data).digest('hex');
  writeFileSync(storagePath(dir, storedName), data, { mode: 0o640 });

  const info = db
    .prepare(
      `INSERT INTO uploads (stored_name, original_name, mime, kind, profile, size_bytes, sha256, uploaded_by, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      storedName,
      safeDownloadName(filename, ext),
      mime,
      checked.kind,
      profile,
      data.length,
      sha256,
      uploadedBy,
      meta ? JSON.stringify(meta) : null,
    );
  return db.prepare('SELECT * FROM uploads WHERE id = ?').get(Number(info.lastInsertRowid));
}

export function uploadById(db, id) {
  return db.prepare('SELECT * FROM uploads WHERE id = ?').get(id);
}

/**
 * Используется ли загрузка хоть где-то: проверяются ВСЕ столбцы базы, ссылающиеся внешним
 * ключом на uploads (документы, новости, галерея, партнёры, баннер, фото игроков…), — новая
 * таблица со ссылкой на файл учтётся сама.
 */
export function uploadInUse(db, id) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  for (const t of tables) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${t}")`).all()) {
      if (fk.table === 'uploads' && db.prepare(`SELECT 1 FROM "${t}" WHERE "${fk.from}" = ? LIMIT 1`).get(id)) return true;
    }
  }
  return false;
}

/** Удаление файла вместе с записью: осиротевший файл на диске — тоже утечка. */
export function deleteUpload(db, id, dir) {
  const row = uploadById(db, id);
  if (!row) return false;
  const path = storagePath(dir, row.stored_name);
  if (existsSync(path)) unlinkSync(path);
  const thumb = thumbnailPath(dir, row);
  if (existsSync(thumb)) unlinkSync(thumb);
  db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
  return true;
}

/**
 * ОТДАЧА — всегда attachment и всегда с nosniff. Даже картинка не отдаётся
 * инлайново: браузер, открывающий загруженный посетителем файл в контексте
 * нашего домена, — это готовый XSS через SVG или хитрый HTML.
 */
export function sendUpload(res, row, dir) {
  const path = storagePath(dir, row.stored_name);
  if (!existsSync(path)) return false;
  res.setHeader('Content-Type', row.mime === 'image/svg+xml' ? 'application/octet-stream' : row.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', statSync(path).size);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${row.original_name.replace(/[^\x20-\x7e]/g, '_')}"; ` +
      `filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
  );
  res.sendFile(path);
  return true;
}

/**
 * ОТДАЧА ИЗОБРАЖЕНИЯ ВСТРОЕННО — для фотографии на публичном профиле. Отличия от
 * sendUpload: Content-Disposition inline (браузер показывает, а не скачивает),
 * Cache-Control no-cache + ETag по sha256 — прокси и браузер обязаны
 * перепроверять: удалённая в кабинете фотография пропадает с профиля сразу,
 * а не после истечения чужого кэша. Только для картинок; всё прочее — attachment.
 */
export function sendUploadInline(req, res, row, dir) {
  if (row.kind !== 'image' || row.mime === 'image/svg+xml') return sendUpload(res, row, dir);
  const path = storagePath(dir, row.stored_name);
  if (!existsSync(path)) return false;
  const etag = `"${row.sha256.slice(0, 32)}"`;
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', etag);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return true;
  }
  res.setHeader('Content-Type', row.mime);
  res.setHeader('Content-Length', statSync(path).size);
  res.setHeader('Content-Disposition', 'inline');
  res.sendFile(path);
  return true;
}

// --- миниатюры и просмотр на экране ----------------------------------------

// Сторона миниатюры: плитка галереи новости ~240 px, на экранах с плотностью 2 — 480.
export const THUMB_SIDE = 480;

/** Миниатюра лежит рядом с файлами, в thumbs/; имя — от имени файла, удаляется вместе с ним. */
export function thumbnailPath(dir, row) {
  return resolve(dir, 'thumbs', `${row.stored_name}.${THUMB_SIDE}.jpg`);
}

/**
 * МИНИАТЮРА ИЗОБРАЖЕНИЯ (фото к новости, 02.12.2026): вместо полного снимка в плитку уходит
 * уменьшенная копия ~30–60 КБ — страница с двадцатью фото не тянет двадцать полноразмерных.
 * Делается при первом запросе и кладётся на диск; исходник уже без EXIF (normalizeImage).
 * Прозрачность PNG — на белом: JPEG её не держит.
 */
export async function sendThumbnail(req, res, row, dir) {
  if (row.kind !== 'image' || row.mime === 'image/svg+xml') return false;
  const src = storagePath(dir, row.stored_name);
  if (!existsSync(src)) return false;
  const path = thumbnailPath(dir, row);
  if (!existsSync(path)) {
    const out = await sharp(src, { failOn: 'error' })
      .rotate()
      .resize({ width: THUMB_SIDE, height: THUMB_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
    mkdirSync(dirname(path), { recursive: true });
    // Через временный файл: параллельный запрос не должен прочитать недописанную миниатюру.
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, out, { mode: 0o640 });
    renameSync(tmp, path);
  }
  const etag = `"t${THUMB_SIDE}-${row.sha256.slice(0, 28)}"`;
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', etag);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return true;
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', statSync(path).size);
  res.setHeader('Content-Disposition', 'inline');
  res.sendFile(path);
  return true;
}

/**
 * Можно ли показать файл на экране, не скачивая: PDF — встроенным просмотрщиком браузера,
 * Word (.docx) — страницей сайта с текстом документа (lib/doc-view.mjs). Excel, PowerPoint и
 * старые .doc/.xls браузер сам не показывает — у них только «Скачать».
 */
export function viewableAs(row) {
  if (!row) return null;
  if (row.kind === 'pdf') return 'pdf';
  if (row.kind === 'document' && String(row.stored_name).endsWith('.docx')) return 'docx';
  return null;
}

/**
 * PDF НА ЭКРАНЕ: отдаётся inline, браузер открывает его своим просмотрщиком (кнопка «Открыть»).
 * Просмотрщик PDF работает отдельно от страниц сайта и к cookie домена доступа не имеет;
 * nosniff и тип из базы — как у всех отдач. Остальное — как раньше, вложением.
 */
export function sendPdfInline(res, row, dir) {
  if (row.kind !== 'pdf') return sendUpload(res, row, dir);
  const path = storagePath(dir, row.stored_name);
  if (!existsSync(path)) return false;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', statSync(path).size);
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${row.original_name.replace(/[^\x20-\x7e]/g, '_')}"; ` +
      `filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
  );
  res.sendFile(path);
  return true;
}

export { join as joinPath };
