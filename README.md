# YouTube Downloader — Telegram Bot v2

A Telegram bot with Russian-language user messages that immediately displays a quality menu when a supported YouTube link is sent.

## Features

- Instant quality menu after a YouTube link: 144p, 240p, 360p, 480p, 720p HD and 1080p Full HD.
- MP3 audio extraction.
- Video preview information (title, channel, duration and source resolution).
- **Cancel selection** button and `/cancel` command.
- **Stop active download** button and `/cancel` command while a download is running.
- Best available video/audio streams are selected up to the requested maximum resolution, then merged with FFmpeg.
- Separate temporary folder per job; temporary files are removed after completion or failure.
- Render Background Worker configuration for an always-on deployment.

## Requirements

- Node.js 20 or newer
- `yt-dlp`
- `ffmpeg`
- Telegram bot token from [@BotFather](https://t.me/BotFather)

The included Dockerfile installs `yt-dlp` and `ffmpeg` automatically. You do not need to install them manually when deploying with Docker on Render.
The Docker image also installs Deno, which is used by current yt-dlp YouTube extraction.

## Run locally (Windows)

1. Install Node.js 20+.
2. Install FFmpeg and yt-dlp, and make sure both commands work in PowerShell or Git Bash.
3. Open this project folder in VS Code.
4. Copy `.env.example` and rename the copy to `.env`.
5. Put your Telegram token in `.env` as `BOT_TOKEN=...`.
6. In the terminal, run:

   ```bash
   npm install
   npm run check
   npm start
   ```

Keep the terminal open while testing. Stop the local bot before starting the Render copy, otherwise Telegram may report a polling conflict if both use the same token.

## Deploy 24/7 on Render

1. Push the complete project folder to a GitHub repository.
2. In Render, choose **New + → Blueprint** and connect that repository. Render will read `render.yaml` and create a Background Worker.
3. Open the worker's **Environment** page and add `BOT_TOKEN` with the token from @BotFather. Never commit `.env` or the real token to GitHub.
4. Use an always-on paid worker plan. Render free instances may sleep or be unavailable, so they are not suitable for reliable 24/7 polling.
5. Deploy and check **Logs**. A successful start prints `✅ Бот YouTube Downloader запущен.`
6. Test `/start`, send a YouTube link, select a quality, and test the cancellation button.

A Background Worker is the correct Render service type for a long-polling Telegram bot. A free service that sleeps cannot guarantee uninterrupted 24/7 operation. Render or Telegram outages can still interrupt service temporarily; the platform may restart a failed worker.

## Video quality and upload limits

The bot selects the best stream available up to the chosen resolution. It cannot create detail that is absent from the original video: choosing 1080p does not guarantee a true 1080p source. The source may have a lower resolution, or its format may be unavailable.

The project caps downloads at about 49 MiB to stay below the usual Telegram-hosted Bot API upload limit. High-resolution or long videos may exceed that size; choose a lower quality or a shorter video. The bot does not bypass DRM, private-video restrictions or other access controls.

## Important use note

Only download content you own or have permission to download. Respect copyright rules and YouTube's Terms of Service. This project does not provide a way to bypass paid access or access controls.
