// ДОКУМЕНТ WORD НА ЭКРАНЕ (02.12.2026, кнопка «Открыть» у документа новости).
//
// Браузер .docx показать не умеет — только скачать. Чтобы документ можно было прочитать, не
// скачивая, текст документа переводится в HTML (mammoth: абзацы, заголовки, списки, таблицы,
// жирный и курсив, картинки внутри документа) и показывается страницей сайта. Шрифты,
// выравнивание и поля листа при этом не сохраняются — точный вид остаётся в «Скачать».
//
// Безопасность. mammoth экранирует текст сам, но ссылки из документа переносит как есть, а
// в документе может оказаться ссылка «javascript:…». Поэтому из ссылок оставляем только
// http(s), mailto и якоря, из картинок — только встроенные data:image. Поверх этого страница
// идёт под общей CSP сайта (скрипты — только свои, с nonce).
import mammoth from 'mammoth';
import { readFileSync, existsSync } from 'node:fs';
import { storagePath } from './uploads.mjs';

const SAFE_HREF = /^(?:https?:|mailto:|#)/i;
const SAFE_SRC = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i;

/** Чистка готового HTML от mammoth: атрибуты он пишет только в двойных кавычках. */
export function sanitizeDocHtml(html) {
  return String(html)
    .replace(/\shref="([^"]*)"/g, (m, href) => (SAFE_HREF.test(href.replace(/&amp;/g, '&').trim()) ? m : ''))
    .replace(/<img\b[^>]*>/g, (tag) => {
      const src = (/\ssrc="([^"]*)"/.exec(tag) || [])[1] || '';
      return SAFE_SRC.test(src) ? tag : '';
    });
}

// Перевод занимает десятки миллисекунд на документ, но страницу могут открыть много раз
// подряд (ссылку разослали) — держим несколько последних результатов. Ключ — sha256 файла:
// замена файла даёт новый ключ.
const CACHE_MAX = 12;
const cache = new Map();

/** HTML документа или null, если файла нет или это не .docx. */
export async function docxHtml(row, dir) {
  if (!row || row.kind !== 'document' || !String(row.stored_name).endsWith('.docx')) return null;
  const hit = cache.get(row.sha256);
  if (hit) return hit;
  const path = storagePath(dir, row.stored_name);
  if (!existsSync(path)) return null;
  let html;
  try {
    ({ value: html } = await mammoth.convertToHtml({ buffer: readFileSync(path) }));
  } catch {
    // Повреждённый или нестандартный .docx: страницы просмотра не будет, останется «Скачать».
    return null;
  }
  const out = sanitizeDocHtml(html);
  cache.set(row.sha256, out);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return out;
}
