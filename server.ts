import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const YOUTUBE_HANDLE = 'ofbar01';
const CACHE_TTL_MS = 15 * 60 * 1000;

interface YouTubeVideo {
  id: string;
  title: string;
  url: string;
  thumbnail: string;
  publishedAt: string;
}

interface CacheEntry {
  fetchedAt: number;
  channelId: string | null;
  videos: YouTubeVideo[];
  source: 'rss' | 'api' | 'unavailable';
}

let ytCache: CacheEntry | null = null;

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&apos;/g, "'");
}

function extractTag(xml: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'i'));
  return match ? decodeXmlEntities(match[1].trim()) : '';
}

async function resolveChannelId(handle: string): Promise<string | null> {
  const url = `https://www.youtube.com/@${handle}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!res.ok) return null;
    const html = await res.text();

    const patterns = [
      /"channelId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
      /"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
      /youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,})/,
      /channel_id=(UC[a-zA-Z0-9_-]{20,})/,
    ];
    for (const pattern of patterns) {
      const m = html.match(pattern);
      if (m?.[1]) return m[1];
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromRss(channelId: string): Promise<YouTubeVideo[]> {
  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const res = await fetch(rssUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return [];
    const xml = await res.text();

    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
    const videos: YouTubeVideo[] = [];

    for (const entry of entries.slice(0, 12)) {
      const videoId = extractTag(entry, 'yt:videoId');
      const title = extractTag(entry, 'title');
      const publishedAt = extractTag(entry, 'published');
      if (!videoId || !title) continue;

      videos.push({
        id: videoId,
        title,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`,
        publishedAt,
      });
    }
    return videos;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromDataApi(apiKey: string, channelId: string): Promise<YouTubeVideo[]> {
  const apiUrl =
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=12` +
    `&channelId=${encodeURIComponent(channelId)}&key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const res = await fetch(apiUrl, { signal: controller.signal });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      items?: Array<{
        id?: { videoId?: string };
        snippet?: {
          title?: string;
          publishedAt?: string;
          thumbnails?: {
            maxres?: { url?: string };
            high?: { url?: string };
            medium?: { url?: string };
          };
        };
      }>;
    };

    const videos: YouTubeVideo[] = [];
    for (const item of data.items || []) {
      const videoId = item.id?.videoId;
      const title = item.snippet?.title ? decodeXmlEntities(item.snippet.title) : '';
      if (!videoId || !title) continue;

      videos.push({
        id: videoId,
        title,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        thumbnail:
          item.snippet?.thumbnails?.high?.url ||
          item.snippet?.thumbnails?.medium?.url ||
          `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`,
        publishedAt: item.snippet?.publishedAt || '',
      });
    }
    return videos;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

app.get('/api/youtube', async (_req, res) => {
  const now = Date.now();
  if (ytCache && now - ytCache.fetchedAt < CACHE_TTL_MS) {
    res.json(ytCache);
    return;
  }

  const configuredChannelId = process.env.YOUTUBE_CHANNEL_ID?.trim() || null;
  const apiKey = process.env.YOUTUBE_API_KEY?.trim() || null;
  const channelId = configuredChannelId || (await resolveChannelId(YOUTUBE_HANDLE));

  if (!channelId) {
    const fallback: CacheEntry = {
      fetchedAt: now,
      channelId: null,
      videos: [],
      source: 'unavailable',
    };
    ytCache = fallback;
    res.json(fallback);
    return;
  }

  let videos: YouTubeVideo[] = [];
  let source: CacheEntry['source'] = 'unavailable';

  if (apiKey) {
    videos = await fetchFromDataApi(apiKey, channelId);
    if (videos.length > 0) source = 'api';
  }

  if (videos.length === 0) {
    videos = await fetchFromRss(channelId);
    if (videos.length > 0) source = 'rss';
  }

  ytCache = {
    fetchedAt: now,
    channelId,
    videos,
    source,
  };
  res.json(ytCache);
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`OFBAR server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Server failed to start:', err);
  process.exit(1);
});
