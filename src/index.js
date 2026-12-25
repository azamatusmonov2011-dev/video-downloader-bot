import 'dotenv/config';
import { Telegraf, Markup } from 'telegraf';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  throw new Error('Не найден BOT_TOKEN. Добавьте токен в файл .env или в раздел Environment на Render.');
}
if (!/^\d{6,12}:[A-Za-z0-9_-]{20,}$/.test(BOT_TOKEN)) {
  throw new Error('Некорректный BOT_TOKEN. Получите новый токен у @BotFather и замените BOT_TOKEN в файле .env.');
}

const bot = new Telegraf(BOT_TOKEN);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) || 49;
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const SELECTION_TTL_MS = 15 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS) || 12 * 60 * 1000;
const CONCURRENT_FRAGMENTS = Number(process.env.CONCURRENT_FRAGMENTS) || 4;
const pending = new Map();
const jobs = new Map();

function resolveLocalExecutable(name, candidates) {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

const localAppData = process.env.LOCALAPPDATA || '';
const YT_DLP_PATH = process.env.YT_DLP_PATH || resolveLocalExecutable('yt-dlp', [
  path.join(localAppData, 'Microsoft', 'WinGet', 'Packages', 'yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'yt-dlp.exe'),
  path.join(localAppData, 'Programs', 'Python', 'Python314', 'Scripts', 'yt-dlp.exe'),
]);
const FFMPEG_PATH = process.env.FFMPEG_PATH || resolveLocalExecutable('ffmpeg', [
  path.join(localAppData, 'Microsoft', 'WinGet', 'Packages', 'Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe', 'ffmpeg-9.1-full_build', 'bin', 'ffmpeg.exe'),
]);
const FFMPEG_DIR = path.dirname(FFMPEG_PATH);

const ytDlpVersion = spawnSync(YT_DLP_PATH, ['--version'], { encoding: 'utf8' });
if (ytDlpVersion.error) {
  throw new Error(`yt-dlp не найден или не запускается: ${ytDlpVersion.error.message}`);
}
const ffmpegVersion = spawnSync(FFMPEG_PATH, ['-version'], { encoding: 'utf8' });
if (ffmpegVersion.error) {
  throw new Error(`FFmpeg не найден или не запускается: ${ffmpegVersion.error.message}`);
}
console.log(`✅ yt-dlp ${ytDlpVersion.stdout.trim()}; FFmpeg доступен`);

const QUALITY_LABELS = {
  '144': '144p',
  '240': '240p',
  '360': '360p',
  '480': '480p',
  '720': '720p HD',
  '1080': '1080p Full HD',
  mp3: 'Аудио MP3',
};

function userKey(ctx) {
  return `${ctx.chat.id}:${ctx.from.id}`;
}

function extractYouTubeUrl(messageText = '') {
  const candidate = messageText.match(/https?:\/\/[^\s<>]+/i)?.[0];
  if (!candidate) return null;

  const cleaned = candidate.replace(/[),.!?]+$/g, '');
  try {
    const parsed = new URL(cleaned);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const validHost = host === 'youtu.be'
      || host === 'youtube.com'
      || host === 'm.youtube.com'
      || host === 'music.youtube.com'
      || host === 'youtube-nocookie.com';
    if (!validHost || parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (host === 'youtu.be' && parsed.pathname.length < 2) return null;
    if (host.endsWith('youtube.com') && !parsed.searchParams.has('v')
      && !/^\/(shorts|live|embed)\//.test(parsed.pathname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function qualityKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('⚡ 144p', 'quality:144'),
      Markup.button.callback('⚡ 240p', 'quality:240'),
      Markup.button.callback('🎞 360p', 'quality:360'),
    ],
    [
      Markup.button.callback('🎞 480p', 'quality:480'),
      Markup.button.callback('🔥 720p HD', 'quality:720'),
    ],
    [Markup.button.callback('💎 1080p Full HD', 'quality:1080')],
    [Markup.button.callback('🎵 Аудио MP3', 'quality:mp3')],
    [
      Markup.button.callback('👁 Превью', 'preview'),
      Markup.button.callback('❌ Отмена', 'cancel'),
    ],
  ]);
}

function downloadKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('✖️ Остановить загрузку', 'cancel:download')],
  ]);
}

function clearPending(key) {
  const current = pending.get(key);
  if (current?.timer) clearTimeout(current.timer);
  pending.delete(key);
}

function runYtDlp(args, { key, capture = false, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const cookiesFile = process.env.YTDLP_COOKIES_FILE;
    const finalArgs = cookiesFile && existsSync(cookiesFile)
      ? ['--cookies', cookiesFile, ...args]
      : args;
    const child = spawn(YT_DLP_PATH, finalArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: FFMPEG_DIR === '.' ? process.env.PATH : `${FFMPEG_DIR};${process.env.PATH || ''}`,
      },
    });
    const job = key ? jobs.get(key) : null;
    if (job) job.child = child;

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error('Время загрузки истекло. Выберите более короткое видео или более низкое качество.'));
    }, timeoutMs);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
    }

    child.stdout.on('data', (chunk) => {
      if (capture && stdout.length < 3_000_000) stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 20_000) stderr += chunk.toString();
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code, signal) => {
      const activeJob = key ? jobs.get(key) : null;
      if (activeJob?.cancelled || signal === 'SIGTERM' && activeJob?.cancelled) {
        return finish(new Error('DOWNLOAD_CANCELLED'));
      }
      if (code === 0) return finish(null, capture ? stdout : undefined);
      finish(new Error(stderr.trim() || `Процесс yt-dlp завершился с кодом ${code ?? signal}.`));
    });
  });
}

async function editStatus(ctx, messageId, text) {
  try {
    await ctx.telegram.editMessageText(ctx.chat.id, messageId, undefined, text, { parse_mode: 'Markdown' });
  } catch {
    // Telegramda xabar allaqachon o‘zgargan bo‘lishi mumkin.
  }
}

bot.start(async (ctx) => {
  await ctx.reply(
    '👋 Добро пожаловать в **YouTube Downloader**!\n\n' +
    '🔗 Отправьте ссылку на YouTube — меню выбора качества появится автоматически.\n' +
    '💎 1080p Full HD • 🎵 MP3 • 👁 Превью\n\n' +
    'Примечание: скачивайте только свои видео или материалы, на загрузку которых у вас есть разрешение.',
    { parse_mode: 'Markdown' },
  );
});

bot.help(async (ctx) => {
  await ctx.reply('Отправьте ссылку на YouTube. Чтобы отменить выбор или остановить загрузку, нажмите ❌ Отмена или отправьте команду /cancel.');
});

bot.command('cancel', async (ctx) => {
  const key = userKey(ctx);
  const job = jobs.get(key);
  if (job) {
    job.cancelled = true;
    job.child?.kill('SIGTERM');
    await ctx.reply('✖️ Останавливаю загрузку…');
    return;
  }

  const item = pending.get(key);
  if (item) {
    clearPending(key);
    await editStatus(ctx, item.messageId, '❌ Выбор отменён. Можете отправить новую ссылку на YouTube.');
    return;
  }
  await ctx.reply('Сейчас нет активного действия для отмены.');
});

bot.on('text', async (ctx) => {
  const url = extractYouTubeUrl(ctx.message.text);
  if (!url) return;

  const key = userKey(ctx);
  if (jobs.has(key)) {
    await ctx.reply('⏳ Предыдущее видео ещё обрабатывается. Чтобы остановить загрузку, отправьте /cancel.');
    return;
  }

  const previous = pending.get(key);
  if (previous) {
    clearPending(key);
    await editStatus(ctx, previous.messageId, '↪️ Получена новая ссылка. Предыдущий выбор отменён.');
  }

  const prompt = await ctx.reply(
    '🎬 **Ссылка на видео получена!**\n\n' +
    'В каком качестве скачать видео?\n' +
    '💎 1080p — максимальное доступное качество.\n' +
    'Если такого качества нет в оригинале, будет выбрано ближайшее доступное.',
    { ...qualityKeyboard(), parse_mode: 'Markdown' },
  );

  const timer = setTimeout(async () => {
    const current = pending.get(key);
    if (current?.messageId !== prompt.message_id) return;
    clearPending(key);
    await editStatus(ctx, prompt.message_id, '⌛ Время выбора истекло. Отправьте ссылку ещё раз.');
  }, SELECTION_TTL_MS);

  pending.set(key, {
    url,
    messageId: prompt.message_id,
    createdAt: Date.now(),
    timer,
  });
});

bot.action('cancel', async (ctx) => {
  const key = userKey(ctx);
  const item = pending.get(key);
  if (!item) {
    await ctx.answerCbQuery('Время выбора истекло.');
    return;
  }
  clearPending(key);
  await ctx.answerCbQuery('Выбор отменён.');
  await ctx.editMessageText('❌ Отменено. Можете отправить новую ссылку на YouTube.');
});

bot.action('cancel:download', async (ctx) => {
  const key = userKey(ctx);
  const job = jobs.get(key);
  if (!job) {
    await ctx.answerCbQuery('Активная загрузка не найдена.');
    return;
  }
  job.cancelled = true;
  job.child?.kill('SIGTERM');
  await ctx.answerCbQuery('Останавливаю загрузку…');
  await ctx.editMessageText('✖️ Загрузка отменена. Можете отправить новую ссылку.');
});

bot.action('preview', async (ctx) => {
  const key = userKey(ctx);
  const item = pending.get(key);
  if (!item) {
    await ctx.answerCbQuery('Срок действия ссылки истёк. Отправьте её ещё раз.');
    return;
  }
  if (item.previewLoading) {
    await ctx.answerCbQuery('Получаю информацию о видео…');
    return;
  }
  item.previewLoading = true;
  await ctx.answerCbQuery('Получаю информацию о видео…');
  try {
    const raw = await runYtDlp([
      '--no-warnings', '--no-playlist', '--extractor-retries', '3',
      '--extractor-args', 'youtube:player_client=android,web_embedded,web',
      '--skip-download', '--dump-single-json', item.url,
    ], { capture: true, timeoutMs: 60_000 });
    const info = JSON.parse(raw);
    const duration = Number.isFinite(info.duration)
      ? `${Math.floor(info.duration / 60)}:${String(Math.floor(info.duration % 60)).padStart(2, '0')}`
      : 'Неизвестно';
    const title = String(info.title || 'Видео').slice(0, 180);
    const channel = String(info.channel || info.uploader || 'Неизвестно').slice(0, 100);
    const height = info.height ? `${info.height}p` : 'Неизвестно';
    await ctx.reply(
      `👁 **Информация о видео**\n\n🎬 ${escapeMarkdown(title)}\n👤 ${escapeMarkdown(channel)}\n⏱ ${duration}\n📺 ${height}\n\nВыберите качество с помощью кнопок ниже.`,
      { parse_mode: 'Markdown' },
    );
  } catch (error) {
    console.error('Preview error:', error.message);
    await ctx.reply('⚠️ Не удалось получить информацию о видео. Попробуйте выбрать качество.');
  } finally {
    const current = pending.get(key);
    if (current) current.previewLoading = false;
  }
});

function escapeMarkdown(value) {
  return value.replace(/([_*`[\]])/g, '\\$1');
}

bot.action(/^quality:(144|240|360|480|720|1080|mp3)$/, async (ctx) => {
  const key = userKey(ctx);
  const item = pending.get(key);
  if (!item || Date.now() - item.createdAt > SELECTION_TTL_MS) {
    clearPending(key);
    await ctx.answerCbQuery('Срок действия ссылки истёк. Отправьте её ещё раз.');
    return;
  }
  if (jobs.has(key)) {
    await ctx.answerCbQuery('Одно видео уже загружается.');
    return;
  }

  clearPending(key);
  const choice = ctx.match[1];
  const job = { cancelled: false, child: null, messageId: item.messageId };
  jobs.set(key, job);
  await ctx.answerCbQuery('Начинаю загрузку!');
  await editStatus(ctx, item.messageId, `⏳ Подготавливаю **${QUALITY_LABELS[choice]}**…\n\nЧтобы остановить загрузку, нажмите кнопку ниже.`);
  try {
    await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, item.messageId, undefined, downloadKeyboard().reply_markup);
  } catch {
    // Status xabari saqlanadi; /cancel buyrug‘i ham ishlaydi.
  }

  let dir;
  try {
    dir = await mkdtemp(path.join(tmpdir(), 'youtube-telegram-'));
    const output = path.join(dir, 'video.%(ext)s');
    const common = [
      '--no-warnings', '--no-playlist', '--newline',
      '--socket-timeout', '30', '--retries', '3', '--fragment-retries', '3',
      '--extractor-retries', '3', '--geo-bypass',
      '--extractor-args', 'youtube:player_client=android,web_embedded,web',
      '--concurrent-fragments', String(CONCURRENT_FRAGMENTS),
      '--max-filesize', `${MAX_UPLOAD_MB}M`,
      '-o', output,
    ];

    if (choice === 'mp3') {
      await runYtDlp([
        ...common, '-x', '--audio-format', 'mp3', '--audio-quality', '0', item.url,
      ], { key });
    } else {
      const height = Number(choice);
      const format = `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`;
      await runYtDlp([
        ...common, '-f', format, '--merge-output-format', 'mp4', item.url,
      ], { key });
    }

    if (job.cancelled) throw new Error('DOWNLOAD_CANCELLED');
    const fileNames = await readdir(dir);
    const mediaName = fileNames.find((name) => name.startsWith('video.'));
    if (!mediaName) throw new Error('Готовый медиафайл не найден.');
    const filePath = path.join(dir, mediaName);
    const fileInfo = await stat(filePath);
    if (fileInfo.size > MAX_UPLOAD_BYTES) {
      throw new Error('Файл превышает лимит Telegram. Выберите более низкое качество или более короткое видео.');
    }

    if (choice === 'mp3') {
      await ctx.replyWithAudio(
        { source: filePath },
        { title: 'Аудио из YouTube', caption: '✅ MP3 готов!' },
      );
    } else {
      await ctx.replyWithVideo(
        { source: filePath },
        {
          caption: `✅ Готово — ${choice}p. Выбрано лучшее доступное качество исходного видео.`,
          supports_streaming: true,
        },
      );
    }
    await editStatus(ctx, item.messageId, '✅ Готово! Можете отправить ссылку на следующее видео.');
  } catch (error) {
    if (job.cancelled || error.message === 'DOWNLOAD_CANCELLED') {
      await editStatus(ctx, item.messageId, '❌ Загрузка отменена. Можете отправить новую ссылку на YouTube.');
    } else {
      console.error('Download error:', error.message);
      let message = 'Не удалось скачать это видео. Проверьте ссылку и попробуйте выбрать другое качество.';
      if (/Sign in|format is not available|DRM|private video/i.test(error.message || '')) {
        message = 'Это видео сейчас недоступно для скачивания. Проверьте ссылку на другое общедоступное видео.';
      }
      await ctx.reply(`❌ ${message}`);
      await editStatus(ctx, item.messageId, '⚠️ Не удалось загрузить видео. Отправьте ссылку ещё раз и выберите другое качество.');
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    jobs.delete(key);
  }
});

bot.catch((error, ctx) => {
  console.error(`Telegram update error${ctx?.update?.update_id ? ` (${ctx.update.update_id})` : ''}:`, error);
});

await bot.launch();
console.log('✅ Бот YouTube Downloader запущен.');

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal}: останавливаю бота…`);
  for (const job of jobs.values()) {
    job.cancelled = true;
    job.child?.kill('SIGTERM');
  }
  for (const key of pending.keys()) clearPending(key);
  bot.stop(signal);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
