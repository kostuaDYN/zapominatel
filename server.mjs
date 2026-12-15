import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const host = '127.0.0.1';
const port = Number(process.env.PORT || 4173);
const apiKey = process.env.DASHSCOPE_API_KEY;
const model = process.env.QWEN_MODEL || 'qwen3-vl-plus';
const apiUrl = process.env.QWEN_BASE_URL || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions';
const maxBody = 16 * 1024 * 1024;

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new Error('Файл слишком большой. Максимум 10 МБ.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function askQwen(messages, schema = null) {
  if (!apiKey) throw new Error('Qwen не настроен: добавь DASHSCOPE_API_KEY перед запуском сервера.');
  const body = { model, temperature: 0.1, max_tokens: 7000, messages };
  if (schema) body.response_format = { type: 'json_object' };
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.message || `Qwen ответил с кодом ${response.status}.`);
  const content = result.choices?.[0]?.message?.content;
  const output = Array.isArray(content) ? content.map(part => part.text || '').join('\\n') : String(content || '');
  if (!output) throw new Error('Qwen вернул пустой ответ.');
  return output;
}
function imagePart(dataUrl) {
  const match = /^data:(image\/(?:png|jpe?g|webp));base64,([\s\S]+)$/i.exec(dataUrl || '');
  if (!match) throw new Error('Поддерживаются изображения PNG, JPG и WEBP.');
  return { type: 'image', mime_type: match[1].toLowerCase(), data: match[2] };
}

function parseJsonText(text) {
  const cleaned = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('Qwen вернул ответ не в формате JSON.');
  return JSON.parse(cleaned.slice(start, end + 1));
}

const quizSchema = {
  type: 'object', properties: { questions: { type: 'array', items: { type: 'object', properties: {
    prompt: { type: 'string' }, answer: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, explanation: { type: 'string' }
  }, required: ['prompt', 'answer', 'options', 'explanation'] } } }, required: ['questions']
};
const vocabularySchema = {
  type: 'object', properties: {
    region: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } }, required: ['x', 'y', 'width', 'height'] },
    entries: { type: 'array', items: { type: 'object', properties: {
      word: { type: 'string' }, translation: { type: 'string' }, partOfSpeech: { type: 'string' }, example: { type: 'string' }, exampleTranslation: { type: 'string' }
    }, required: ['word', 'translation', 'partOfSpeech', 'example', 'exampleTranslation'] } }
  }, required: ['region', 'entries']
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`);
  if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, { enabled: Boolean(apiKey), provider: 'Qwen', model });

  if (req.method === 'POST' && url.pathname === '/api/read-study-image') {
    try {
      const body = await readJson(req);
      const tool = ['summary', 'formulas', 'definitions', 'memory'].includes(body.tool) ? body.tool : 'summary';
      const purpose = tool === 'formulas' ? 'Перепиши ВСЕ формулы и текст рядом с ними.' : tool === 'definitions' ? 'Перепиши ВСЕ определения и текст рядом с ними.' : 'Перепиши весь учебный материал, сохраняя заголовки и порядок.';
      const prompt = `Ты OCR-помощник для учебного материала по предмету ${String(body.subject || 'не указан').slice(0, 80)}. ${purpose} Верни полный точный текст изображения, сохрани порядок, символы, индексы, степени, дроби, знаки равенства и пунктуацию. Не решай задачи, не исправляй и не упрощай формулы, не превращай их в примеры и не выбирай только одну. Каждую формулу сохрани отдельной строкой. Если знак невозможно уверенно разобрать, пометь его [неразборчиво]. Игнорируй элементы интерфейса и декор. Верни только распознанный текст без вступления.`;
      const image = imagePart(body.image);
      const text = await askQwen([{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${image.mime_type};base64,${image.data}`, detail: 'high' } }] }]);
      return send(res, 200, { text, provider: model });
    } catch (error) { return send(res, apiKey ? 502 : 503, { error: error.message || 'Не получилось прочитать изображение.' }); }
  }

  if (req.method === 'POST' && url.pathname === '/api/study-tools') {
    try {
      const body = await readJson(req);
      const instructions = {
        summary: 'Составь короткий конспект по всему материалу: главные идеи, определения и связи. Не добавляй сведения, которых нет в источнике.',
        formulas: 'Составь тренировку из 6–12 вопросов по ВСЕМ формулам источника. Проверь восстановление формулы, смысл символов и выбор формулы для описанного правила. Не меняй знаки и числа и не добавляй формулы извне. Для каждого ответа дай пояснение, сверенное с источником.',
        definitions: 'Составь тренировку из 6–12 вопросов по определениям из источника: угадай термин по описанию, дополни пропуск, вспомни формулировку. Не подменяй и не выдумывай определения.',
        memory: 'Предложи разные конкретные способы запомнить именно этот материал: смысловые блоки, активное вспоминание, интервальное повторение, мнемонику или примеры. Покажи, как применить их к исходному тексту.'
      };
      const tool = instructions[body.tool];
      const text = typeof body.text === 'string' ? body.text.trim().slice(0, 40000) : '';
      const subject = typeof body.subject === 'string' ? body.subject.slice(0, 80) : 'Общий предмет';
      if (!tool || !text) return send(res, 400, { error: 'Укажи материал и помощника.' });
      const prompt = `Ты помощник для учёбы. Предмет: ${subject}. Работай только с исходным материалом. Если в нём не хватает данных, не додумывай. ${tool}\n\nИСХОДНЫЙ МАТЕРИАЛ:\n${text}`;
      if (body.tool === 'formulas' || body.tool === 'definitions') {
        const answer = await askQwen([{ role: 'system', content: 'Ты помощник для учебы. Используй только источник. Верни только валидный JSON объект нужной формы, без Markdown.' }, { role: 'user', content: prompt }], quizSchema);
        const parsed = parseJsonText(answer);
        const questions = Array.isArray(parsed.questions) ? parsed.questions.filter(q => q && typeof q.prompt === 'string' && typeof q.answer === 'string').slice(0, 30).map(q => ({
          prompt: q.prompt.slice(0, 600), answer: q.answer.slice(0, 400), options: Array.isArray(q.options) ? q.options.filter(x => typeof x === 'string').slice(0, 6).map(x => x.slice(0, 300)) : [], explanation: typeof q.explanation === 'string' ? q.explanation.slice(0, 600) : ''
        })) : [];
        return send(res, 200, { questions, provider: model });
      }
      const result = await askQwen([{ role: 'system', content: 'Ты помощник для учебы. Используй только источник, не выдумывай факты. Отвечай по-русски кратко и понятно.' }, { role: 'user', content: prompt }]);
      return send(res, 200, { result, provider: model });
    } catch (error) { return send(res, apiKey ? 502 : 503, { error: error.message || 'Не получилось обработать материал.' }); }
  }

  if (req.method === 'POST' && url.pathname === '/api/scan') {
    try {
      const body = await readJson(req);
      const prompt = `Ты аккуратный распознаватель словаря. Извлеки ТОЛЬКО пары слов и переводов из основного учебного списка на изображении. Игнорируй интерфейс, имена чатов, кнопки, время и другой посторонний текст. Сохрани все пары, выражения, порядок и написание; не исправляй сомнительные места догадками. Язык ученика — русский, изучаемый язык — ${String(body.language || 'English').slice(0, 40)}. Добавь короткий пример употребления и перевод примера только если слово прочитано уверенно. Найди прямоугольную область списка и задай координаты x, y, width, height в шкале 0–1000. Если список или перевод неразборчив, пропусти эту запись.`;
      const image = imagePart(body.image);
      const answer = await askQwen([{ role: 'system', content: 'Верни только валидный JSON объект. Не добавляй Markdown.' }, { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${image.mime_type};base64,${image.data}`, detail: 'high' } }] }], vocabularySchema);
      const parsed = parseJsonText(answer);
      const entries = (Array.isArray(parsed.entries) ? parsed.entries : []).filter(x => x && typeof x.word === 'string' && typeof x.translation === 'string').map(x => ({
        word: x.word.trim(), translation: x.translation.trim(), partOfSpeech: String(x.partOfSpeech || '').trim(), example: String(x.example || '').trim(), exampleTranslation: String(x.exampleTranslation || '').trim()
      })).filter(x => x.word && x.translation).slice(0, 120);
      const sourceRegion = parsed.region || {};
      const region = ['x', 'y', 'width', 'height'].every(k => Number.isFinite(Number(sourceRegion[k]))) ? Object.fromEntries(['x', 'y', 'width', 'height'].map(k => [k, Math.max(0, Math.min(1000, Number(sourceRegion[k])))])) : null;
      return send(res, 200, { entries, region, provider: model });
    } catch (error) { return send(res, apiKey ? 502 : 503, { error: error.message || 'Не получилось обработать изображение.' }); }
  }

  if (req.method === 'GET' && url.pathname === '/config.js') {
    try { return send(res, 200, await readFile(join(root, 'config.js'), 'utf8'), 'text/javascript; charset=utf-8'); }
    catch { return send(res, 500, 'Не удалось открыть config.js', 'text/plain; charset=utf-8'); }
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try { return send(res, 200, await readFile(join(root, 'index.html'), 'utf8'), 'text/html; charset=utf-8'); }
    catch { return send(res, 500, 'Не удалось открыть index.html', 'text/plain; charset=utf-8'); }
  }
  if (req.method === 'GET' && url.pathname === '/favicon.ico') return send(res, 204, '', 'text/plain');
  return send(res, 404, { error: 'Not found' });
});

server.listen(port, host, () => {
  console.log(`Запоминатель: http://${host}:${port}`);
  console.log(apiKey ? `Qwen включён (${model}).` : 'Qwen выключен: задайте DASHSCOPE_API_KEY.');
});
