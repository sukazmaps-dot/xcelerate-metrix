// Обновить в Supabase ТОЛЬКО отчёт модели (model_report) из ml/export_web.json.
// План, точки, отметки и пользователи не трогаются. Нужен, чтобы в «Анализе модели» появилось
// базовое решение (baseline) после переобучения ML без полной заливки (npm run seed).
//   cd backend && npm run seed:report            — записать
//   cd backend && npm run seed:report -- --check — только показать, что изменится
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, supabase } from './supabase.js';

const check = process.argv.includes('--check');
const file = path.join(ROOT, 'ml', 'export_web.json');

async function main() {
  if (!supabase) throw new Error('Нет SUPABASE_URL и серверного ключа в backend/.env.');
  const web = JSON.parse(fs.readFileSync(file, 'utf8'));
  const payload = {
    ...(web.model_report ?? {}),
    clean_stats: web.clean_stats ?? {},
    winter_seasonality: web.winter_seasonality ?? {},
    generated_at_utc: web.generated_at_utc ?? new Date().toISOString(),
  };
  const { data: cur, error: readErr } = await supabase.from('model_report').select('payload, updated_at').eq('id', 'latest').maybeSingle();
  if (readErr) throw new Error(`model_report: ${readErr.message}`);
  const before = new Set(Object.keys((cur?.payload as Record<string, unknown>) ?? {}));
  const after = Object.keys(payload);
  console.log(`Сейчас в базе: ${cur ? `отчёт от ${cur.updated_at}` : 'отчёта нет'}.`);
  console.log(`Новые разделы: ${after.filter((k) => !before.has(k)).join(', ') || '—'}`);
  console.log(`Базовое решение (baseline): ${payload.baseline ? `${payload.baseline.overall?.fold_error}× — есть` : 'нет в export_web.json'}`);
  if (check) return console.log('\nПроверка без записи (--check). Запустите без флага, чтобы обновить.');
  const { error } = await supabase.from('model_report').upsert({ id: 'latest', payload, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Ошибка записи model_report: ${error.message}`);
  console.log('\nmodel_report обновлён. Остальные таблицы не изменялись.');
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
